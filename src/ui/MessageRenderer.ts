/**
 * 消息渲染：user / assistant / tool 三种样式。
 * assistant 内容用 Obsidian 的 MarkdownRenderer 渲染 Markdown，
 * 工具调用与结果渲染为可折叠卡片。
 */
import { App, Component, MarkdownRenderer } from "obsidian";
import { ChatMessage, ToolCall } from "../providers/types";

/** 工具调用摘要：优先展示 path / query / command 参数 */
export function summarizeCall(call: { name: string; arguments: string }): string {
	try {
		const a = JSON.parse(call.arguments || "{}");
		const key = a.path ?? a.query ?? a.command ?? "";
		return key ? ` · ${String(key).slice(0, 60)}` : "";
	} catch {
		return "";
	}
}

/**
 * 创建一张"执行中"的工具卡片（实时模式），返回状态容器，
 * 执行完成后由调用方往里面填结果。
 */
export function createToolCard(container: HTMLElement, call: ToolCall): HTMLElement {
	const details = container.createEl("details", { cls: "alldian-tool-card" });
	details.createEl("summary", { text: `工具调用：${call.name}${summarizeCall(call)}` });
	const body = details.createDiv({ cls: "alldian-tool-body" });
	body.createEl("pre", { text: call.arguments.slice(0, 800), cls: "alldian-tool-args" });
	return body.createDiv({ cls: "alldian-tool-status", text: "等待执行…" });
}

/** 往工具卡片状态区填入执行结果 */
export function fillToolResult(statusEl: HTMLElement, result: string, approved: boolean): void {
	statusEl.empty();
	statusEl.createDiv({
		cls: "alldian-tool-state " + (approved ? "is-approved" : "is-rejected"),
		text: approved ? "已执行" : "已被用户拒绝",
	});
	statusEl.createEl("pre", { text: result.slice(0, 2000) });
}

/** 渲染历史消息中的工具调用卡片 */
function renderHistoryToolCall(container: HTMLElement, call: ToolCall): void {
	const details = container.createEl("details", { cls: "alldian-tool-card" });
	details.createEl("summary", { text: `工具调用：${call.name}${summarizeCall(call)}` });
	const body = details.createDiv({ cls: "alldian-tool-body" });
	body.createEl("pre", { text: call.arguments.slice(0, 800) });
}

/** 渲染历史消息中的工具结果卡片 */
function renderHistoryToolResult(container: HTMLElement, name: string, result: string): void {
	const details = container.createEl("details", { cls: "alldian-tool-card" });
	details.createEl("summary", { text: `工具结果：${name}` });
	const body = details.createDiv({ cls: "alldian-tool-body" });
	body.createEl("pre", { text: result.slice(0, 2000) });
}

/** 渲染一条历史消息到容器 */
export function renderMessage(
	app: App,
	container: HTMLElement,
	msg: ChatMessage,
	component: Component
): void {
	if (msg.role === "tool") {
		renderHistoryToolResult(container, msg.name ?? "tool", msg.content);
		return;
	}

	if (msg.role === "user") {
		const wrap = container.createDiv({ cls: "alldian-msg alldian-msg-user" });
		if (msg.attachments && msg.attachments.length > 0) {
			const chips = wrap.createDiv({ cls: "alldian-msg-attachments" });
			for (const a of msg.attachments) {
				chips.createSpan({ text: a.path, cls: "alldian-chip" });
			}
		}
		if (msg.content) {
			wrap.createDiv({ cls: "alldian-msg-content", text: msg.content });
		}
		return;
	}

	// assistant：文本气泡 + 附带的工具调用卡片
	if (msg.content.trim()) {
		const wrap = container.createDiv({ cls: "alldian-msg alldian-msg-assistant" });
		// hover 操作条：复制 Markdown 原文
		const actions = wrap.createDiv({ cls: "alldian-msg-actions" });
		const copyBtn = actions.createEl("button", { cls: "alldian-msg-copy", text: "复制", attr: { title: "复制这条回复（Markdown 原文）" } });
		copyBtn.onclick = async () => {
			try {
				await navigator.clipboard.writeText(msg.content);
				copyBtn.textContent = "已复制";
			} catch {
				copyBtn.textContent = "复制失败";
			}
			window.setTimeout(() => (copyBtn.textContent = "复制"), 1500);
		};
		const contentEl = wrap.createDiv({ cls: "alldian-msg-content markdown-rendered" });
		void MarkdownRenderer.render(app, msg.content, contentEl, "", component);
		if (msg.interrupted) {
			wrap.createDiv({ cls: "alldian-msg-interrupted", text: "（已停止）" });
		}
	}
	if (msg.toolCalls) {
		for (const tc of msg.toolCalls) renderHistoryToolCall(container, tc);
	}
}
