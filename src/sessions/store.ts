/**
 * 会话存储：会话 CRUD + 持久化到插件 data.json（由插件统一落盘）。
 */
import type AlldianPlugin from "../main";
import { ChatMessage } from "../providers/types";

export interface ChatSession {
	id: string;
	title: string;
	messages: ChatMessage[];
	createdAt: number;
	updatedAt: number;
	/** CLI 后端的会话续聊 id：provider.id → CLI 侧 session/thread id */
	cliSessions?: Record<string, string>;
	/** 会话级指令（/instruction 设置）：发送时拼进 system prompt / 提示词 */
	instruction?: string;
}

export class SessionStore {
	sessions: ChatSession[] = [];
	activeId = "";

	constructor(private plugin: AlldianPlugin) {}

	/** 从插件 data 中恢复；保证至少存在一个会话。对损坏数据容错：过滤无效会话、修补缺失字段 */
	loadFromData(data: any): void {
		this.sessions = (Array.isArray(data?.sessions) ? data.sessions : [])
			.filter((s: any) => s && typeof s.id === "string" && s.id.length > 0)
			.map((s: any) => ({
				id: s.id,
				title: typeof s.title === "string" && s.title ? s.title : "新会话",
				messages: Array.isArray(s.messages) ? s.messages : [],
				createdAt: typeof s.createdAt === "number" ? s.createdAt : Date.now(),
				updatedAt: typeof s.updatedAt === "number" ? s.updatedAt : Date.now(),
				cliSessions: s.cliSessions && typeof s.cliSessions === "object" ? s.cliSessions : undefined,
				instruction: typeof s.instruction === "string" && s.instruction ? s.instruction : undefined,
			}));
		this.activeId = typeof data?.activeSessionId === "string" ? data.activeSessionId : "";
		if (!this.sessions.find((s) => s.id === this.activeId)) {
			this.activeId = this.sessions[0]?.id ?? "";
		}
		if (this.sessions.length === 0) this.createSession(false);
	}

	getActive(): ChatSession {
		return this.sessions.find((s) => s.id === this.activeId) ?? this.sessions[0];
	}

	setActive(id: string): void {
		this.activeId = id;
		void this.save();
	}

	createSession(save = true): ChatSession {
		const s: ChatSession = {
			id: `s-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
			title: "新会话",
			messages: [],
			createdAt: Date.now(),
			updatedAt: Date.now(),
		};
		this.sessions.unshift(s);
		this.activeId = s.id;
		if (save) void this.save();
		return s;
	}

	deleteSession(id: string): void {
		this.sessions = this.sessions.filter((s) => s.id !== id);
		if (this.activeId === id) this.activeId = this.sessions[0]?.id ?? "";
		if (this.sessions.length === 0) this.createSession(false);
		void this.save();
	}

	/** 用首条用户消息生成标题（只生成一次） */
	private updateTitle(session: ChatSession): void {
		if (session.title !== "新会话") return;
		const first = session.messages.find((m) => m.role === "user");
		if (first) {
			session.title = first.content.replace(/\s+/g, " ").trim().slice(0, 18) || "新会话";
		}
	}

	async save(): Promise<void> {
		for (const s of this.sessions) this.updateTitle(s);
		await this.plugin.persistData();
	}
}
