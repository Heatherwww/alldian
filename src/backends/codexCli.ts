/**
 * Codex CLI 后端：headless 模式驱动本机已登录的 codex。
 * 命令：codex exec - --json --skip-git-repo-check（提示词走 stdin，"-" 表示从 stdin 读）
 * - 会话连续性：首轮从 thread.started 事件拿 thread_id 存入 session.cliSessions[provider.id]，
 *   后续轮用 codex exec resume <thread_id> - --json；resume 失败时清掉旧 id 自动以全新会话重试一次
 *   （resume 子命令不支持 --sandbox/--cd，继承首轮会话的工作目录与沙箱设置）
 * - YOLO 开 = --sandbox workspace-write；关 = --sandbox read-only（写操作会因沙箱失败，
 *   在 command_execution/file_change 的 status 里体现）
 * - 事件：item.completed/agent_message → 文本；command_execution / file_change → 工具卡片；
 *   turn.failed → 致命错误；error 事件不一律致命，仅在没有内容产出时作为兜底错误信息
 */
import { ApiError, isAbortError, ProviderConfig, ToolCall } from "../providers/types";
import { composeUserContent } from "../agent/context";
import { detectCli, runCliJsonl, splitExtraArgs, validateCliPath } from "./cliCommon";
import type { CliBackendOptions } from "./types";

/** 取当前会话最后一条用户消息并拼好附件上下文 */
function lastUserPrompt(opts: CliBackendOptions): string {
	const lastUser = [...opts.session.messages].reverse().find((m) => m.role === "user");
	if (!lastUser) throw new ApiError("没有可发送的用户消息");
	return composeUserContent(lastUser.content, lastUser.attachments);
}

function codexItemToCall(item: any): ToolCall {
	if (item?.type === "command_execution") {
		return {
			id: String(item.id ?? ""),
			name: "run_command",
			arguments: JSON.stringify({ command: item.command ?? "" }),
		};
	}
	// file_change 及其它类型统一按 file_change 展示
	return {
		id: String(item?.id ?? ""),
		name: "file_change",
		arguments: JSON.stringify({ changes: item?.changes ?? [] }),
	};
}

function codexItemResult(item: any): string {
	if (item?.type === "command_execution") {
		const out = typeof item.aggregated_output === "string" ? item.aggregated_output : "";
		const exit = item.exit_code === null || item.exit_code === undefined ? "" : `（exit ${item.exit_code}）`;
		return `$ ${item.command ?? ""}\n\n${out}${exit}`.trim() || "（无输出）";
	}
	if (item?.type === "file_change") {
		const changes = Array.isArray(item.changes) ? item.changes : [];
		return changes.map((c: any) => `${c?.kind ?? "change"}: ${c?.path ?? "?"}`).join("\n") || "（无变更详情）";
	}
	return "";
}

interface AttemptOutcome {
	ok: boolean;
	/** ok=false 时的中文错误信息 */
	errorMsg: string;
}

/** 运行一轮 Codex CLI 对话（含可能的多个工具回合），返回 "done" */
export async function runCodexCli(opts: CliBackendOptions): Promise<"done"> {
	const { provider, session, settings, callbacks } = opts;
	const resolved = detectCli("codex-cli", provider.cliPath);
	if (!resolved) {
		const reason = provider.cliPath?.trim() ? validateCliPath(provider.cliPath.trim()) : null;
		throw new ApiError(
			reason ??
				"未找到 Codex CLI（codex）。请先安装并登录（codex login），或在设置页手动填写 CLI 路径。"
		);
	}
	const basePrompt = lastUserPrompt(opts);
	const yolo = settings.approvalMode === "auto";

	const buildArgs = (threadId?: string): { args: string[]; prompt: string } => {
		let prompt = basePrompt;
		let args: string[];
		if (threadId) {
			// resume 继承首轮的 cwd 与 sandbox（resume 子命令没有 --sandbox/--cd 参数）
			args = ["exec", "resume", threadId, "-", "--json", "--skip-git-repo-check"];
		} else {
			args = ["exec", "-", "--json", "--skip-git-repo-check", "--sandbox", yolo ? "workspace-write" : "read-only"];
			if (opts.vaultRoot) args.push("--cd", opts.vaultRoot);
			// codex exec 没有系统提示词参数，首轮并入提示词
			if (opts.systemPrompt.trim()) prompt = `${opts.systemPrompt.trim()}\n\n${prompt}`;
		}
		if (provider.model.trim()) args.push("--model", provider.model.trim());
		args.push(...splitExtraArgs(provider.extraArgs));
		return { args, prompt };
	};

	/** 单次尝试；threadId 非空则为续聊 */
	const attempt = async (threadId?: string): Promise<AttemptOutcome> => {
		callbacks.onRoundStart();

		// 本地累积，成功后写入 session.messages 用于持久化/重渲染
		const textParts: string[] = [];
		const calls: ToolCall[] = [];
		const toolResults: { call: ToolCall; result: string; approved: boolean }[] = [];
		const pendingCalls = new Map<string, ToolCall>();
		let turnFailedMsg = "";
		let lastErrorMsg = "";

		const { args, prompt } = buildArgs(threadId);
		const run = runCliJsonl(resolved, args, {
			cwd: opts.vaultRoot || process.cwd(),
			stdinText: prompt,
			signal: opts.signal,
			onLine: (ev) => {
				if (!ev || typeof ev !== "object") return;
				if (ev.type === "thread.started" && typeof ev.thread_id === "string") {
					session.cliSessions = { ...(session.cliSessions ?? {}), [provider.id]: ev.thread_id };
					return;
				}
				if (ev.type === "item.started") {
					const item = ev.item;
					if (item?.type === "command_execution" || item?.type === "file_change") {
						const call = codexItemToCall(item);
						pendingCalls.set(call.id, call);
						calls.push(call);
						callbacks.onToolStart(call);
					}
					return;
				}
				if (ev.type === "item.completed") {
					const item = ev.item;
					if (item?.type === "agent_message" && typeof item.text === "string" && item.text) {
						// 同一轮可能有多条 agent_message，之间补空行
						const delta = textParts.length > 0 ? "\n\n" + item.text : item.text;
						textParts.push(item.text);
						callbacks.onTextDelta(delta);
						return;
					}
					if (item?.type === "command_execution" || item?.type === "file_change") {
						let call = pendingCalls.get(String(item.id ?? ""));
						if (!call) {
							// 没收到 item.started 的情况兜底
							call = codexItemToCall(item);
							calls.push(call);
							callbacks.onToolStart(call);
						}
						pendingCalls.delete(call.id);
						const result = codexItemResult(item);
						toolResults.push({ call, result, approved: true });
						callbacks.onToolResult(call, result, true);
					}
					return;
				}
				if (ev.type === "turn.failed") {
					turnFailedMsg = ev?.error?.message ?? "Codex 执行失败";
					return;
				}
				if (ev.type === "error") {
					// 不一律致命：只在最终没有任何内容产出时作为兜底错误信息
					lastErrorMsg = ev?.message ?? "Codex 执行出错";
				}
			},
		});

		let code: number | null;
		let stderr: string;
		try {
			({ code, stderr } = await run);
		} catch (e) {
			// 用户停止：未决工具卡片收尾，已生成内容存进会话
			for (const call of pendingCalls.values()) {
				callbacks.onToolResult(call, "（已停止）", false);
			}
			if (isAbortError(e) && textParts.length > 0) {
				session.messages.push({
					role: "assistant",
					content: textParts.join("\n\n"),
					interrupted: true,
					timestamp: Date.now(),
				});
			}
			throw e;
		}

		for (const call of pendingCalls.values()) {
			const msg = "（未收到工具执行结果）";
			toolResults.push({ call, result: msg, approved: false });
			callbacks.onToolResult(call, msg, false);
		}

		const content = textParts.join("\n\n");
		if (turnFailedMsg) return { ok: false, errorMsg: turnFailedMsg };
		if (code !== 0 && !content) {
			return {
				ok: false,
				errorMsg: `Codex CLI 异常退出（code ${code}）${stderr ? `：${stderr.trim().slice(0, 300)}` : ""}`,
			};
		}
		if (!content) {
			return { ok: false, errorMsg: lastErrorMsg || "Codex 没有返回内容" };
		}

		session.messages.push({
			role: "assistant",
			content,
			toolCalls: calls.length > 0 ? calls : undefined,
			timestamp: Date.now(),
		});
		for (const r of toolResults) {
			session.messages.push({
				role: "tool",
				toolCallId: r.call.id,
				name: r.call.name,
				content: r.result,
				timestamp: Date.now(),
			});
		}
		return { ok: true, errorMsg: "" };
	};

	// 有续聊 id 先试 resume；失败（CLI 侧 thread 已丢失/损坏）则清掉并以全新会话重试一次
	const savedId = session.cliSessions?.[provider.id];
	if (savedId) {
		const first = await attempt(savedId);
		if (first.ok) return "done";
		if (session.cliSessions) delete session.cliSessions[provider.id];
	}
	const retry = await attempt(undefined);
	if (!retry.ok) throw new ApiError(retry.errorMsg);
	return "done";
}

/** Inline Edit 用：一次性纯文本生成（只读沙箱、不持久化会话），取最后一条 agent_message */
export async function codexGenerateOnce(
	provider: ProviderConfig,
	prompt: string,
	vaultRoot: string,
	signal?: AbortSignal
): Promise<string> {
	const resolved = detectCli("codex-cli", provider.cliPath);
	if (!resolved) {
		const reason = provider.cliPath?.trim() ? validateCliPath(provider.cliPath.trim()) : null;
		throw new ApiError(reason ?? "未找到 Codex CLI（codex），请在设置页填写 CLI 路径");
	}
	const args = ["exec", "-", "--json", "--skip-git-repo-check", "--sandbox", "read-only", "--ephemeral"];
	if (provider.model.trim()) args.push("--model", provider.model.trim());
	if (vaultRoot) args.push("--cd", vaultRoot);
	args.push(...splitExtraArgs(provider.extraArgs));

	let lastMessage = "";
	let turnFailedMsg = "";
	let lastErrorMsg = "";
	const { code, stderr } = await runCliJsonl(resolved, args, {
		cwd: vaultRoot || process.cwd(),
		stdinText: prompt,
		signal,
		onLine: (ev) => {
			if (ev?.type === "item.completed" && ev.item?.type === "agent_message" && typeof ev.item.text === "string") {
				lastMessage = ev.item.text;
			} else if (ev?.type === "turn.failed") {
				turnFailedMsg = ev?.error?.message ?? "Codex 执行失败";
			} else if (ev?.type === "error") {
				lastErrorMsg = ev?.message ?? "Codex 执行出错";
			}
		},
	});
	if (turnFailedMsg) throw new ApiError(turnFailedMsg);
	if (!lastMessage.trim()) {
		throw new ApiError(
			lastErrorMsg ||
				(code !== 0
					? `Codex CLI 异常退出（code ${code}）${stderr ? `：${stderr.trim().slice(0, 300)}` : ""}`
					: "Codex 没有返回内容")
		);
	}
	return lastMessage.trim();
}
