/**
 * 上下文拼装：@ 附件读取、用户消息与附件合并、会话消息 → OpenAI 接口消息。
 */
import { App, TFile } from "obsidian";
import { ApiMessage, AttachedFile, ChatMessage } from "../providers/types";

/** 读取 @ 引用的附件文件内容（读取失败的文件跳过） */
export async function readAttachments(app: App, files: TFile[]): Promise<AttachedFile[]> {
	const out: AttachedFile[] = [];
	for (const f of files) {
		try {
			out.push({ path: f.path, content: await app.vault.read(f) });
		} catch {
			// 单个文件读取失败不阻塞发送
		}
	}
	return out;
}

/** 把用户输入与 @ 附件拼成完整上下文文本 */
export function composeUserContent(text: string, attachments?: AttachedFile[]): string {
	if (!attachments || attachments.length === 0) return text;
	const blocks = attachments
		.map((a) => `<笔记 path="${a.path}">\n${a.content}\n</笔记>`)
		.join("\n\n");
	return `用户引用了以下笔记内容：\n\n${blocks}\n\n用户的消息：${text}`;
}

/** 会话消息 → OpenAI 接口消息（前置系统提示词，附件合并进 user 消息） */
export function toApiMessages(messages: ChatMessage[], systemPrompt: string): ApiMessage[] {
	const api: ApiMessage[] = [];
	if (systemPrompt.trim()) {
		api.push({ role: "system", content: systemPrompt });
	}
	for (const m of messages) {
		if (m.role === "user") {
			api.push({ role: "user", content: composeUserContent(m.content, m.attachments) });
		} else if (m.role === "assistant") {
			const msg: ApiMessage = { role: "assistant", content: m.content || null };
			if (m.toolCalls && m.toolCalls.length > 0) {
				msg.tool_calls = m.toolCalls.map((t) => ({
					id: t.id,
					type: "function" as const,
					function: { name: t.name, arguments: t.arguments },
				}));
			}
			api.push(msg);
		} else if (m.role === "tool") {
			api.push({ role: "tool", content: m.content, tool_call_id: m.toolCallId ?? "" });
		}
	}
	return api;
}
