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
}

export class SessionStore {
	sessions: ChatSession[] = [];
	activeId = "";

	constructor(private plugin: AlldianPlugin) {}

	/** 从插件 data 中恢复；保证至少存在一个会话 */
	loadFromData(data: any): void {
		this.sessions = Array.isArray(data?.sessions) ? data.sessions : [];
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
