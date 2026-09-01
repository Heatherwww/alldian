/**
 * 后端分发：按 provider.type 路由到 OpenAI 兼容 HTTP 后端（agent loop）或本机 Codex CLI 后端。
 * ChatView 只调用这里的 runBackend。
 */
import { runAgentLoop } from "../agent/loop";
import { codexGenerateOnce, runCodexCli } from "./codexCli";
import type { BackendRunOptions, BackendRunResult, CliBackendOptions } from "./types";

export async function runBackend(opts: BackendRunOptions): Promise<BackendRunResult> {
	const type = opts.provider.type ?? "openai";
	if (type === "codex-cli") {
		const cliOpts: CliBackendOptions = {
			settings: opts.settings,
			provider: opts.provider,
			session: opts.session,
			systemPrompt: opts.systemPrompt,
			signal: opts.signal,
			callbacks: opts.callbacks,
			vaultRoot: opts.vaultRoot,
		};
		return runCodexCli(cliOpts);
	}
	return runAgentLoop({
		app: opts.app,
		settings: opts.settings,
		provider: opts.provider,
		messages: opts.session.messages,
		systemPrompt: opts.systemPrompt,
		signal: opts.signal,
		requestApproval: opts.requestApproval,
		callbacks: opts.callbacks,
	});
}

/** Inline Edit 用的一次性纯文本生成（按 provider 类型分发，openai 类型不走这里） */
export async function generateTextOnce(
	provider: BackendRunOptions["provider"],
	prompt: string,
	vaultRoot: string,
	signal?: AbortSignal
): Promise<string> {
	if ((provider.type ?? "openai") === "codex-cli") {
		return codexGenerateOnce(provider, prompt, vaultRoot, signal);
	}
	throw new Error("generateTextOnce 仅用于 CLI 后端");
}
