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

/** 把用户输入与 @ 附件拼成完整上下文文本（附件含 vault 笔记与外部文件） */
export function composeUserContent(text: string, attachments?: AttachedFile[]): string {
	if (!attachments || attachments.length === 0) return text;
	const blocks = attachments
		.map((a) => `<文件 path="${a.path}">\n${a.content}\n</文件>`)
		.join("\n\n");
	return `用户引用了以下文件内容：\n\n${blocks}\n\n用户的消息：${text}`;
}

/** 会话消息 → OpenAI 接口消息（前置系统提示词，附件合并进 user 消息）。
 *  maxMessages 限制发送的历史条数：超出从最早的开始裁剪，system 提示词不计入；
 *  裁剪后开头若挂着孤儿 tool 消息（其 assistant 调用已被裁掉）则一并去掉，
 *  否则接口会因 tool 消息找不到对应 tool_calls 而报错。 */
export function toApiMessages(messages: ChatMessage[], systemPrompt: string, maxMessages?: number): ApiMessage[] {
	let msgs = messages;
	if (maxMessages !== undefined && maxMessages > 0 && msgs.length > maxMessages) {
		msgs = msgs.slice(msgs.length - maxMessages);
		while (msgs.length > 0 && msgs[0].role === "tool") msgs = msgs.slice(1);
	}
	const api: ApiMessage[] = [];
	if (systemPrompt.trim()) {
		api.push({ role: "system", content: systemPrompt });
	}
	for (const m of msgs) {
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
			// 无对应调用 id 的 tool 消息会让接口 400（如 CLI 后端产出的消息切到 openai 后），转成普通文本说明
			if (!m.toolCallId) {
				api.push({ role: "user", content: `（此前工具 ${m.name ?? "tool"} 的执行结果：${m.content.slice(0, 2000)}）` });
			} else {
				api.push({ role: "tool", content: m.content, tool_call_id: m.toolCallId });
			}
		}
	}
	return api;
}
