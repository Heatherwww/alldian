/**
 * 侧边栏聊天主视图（ItemView）：
 * 多会话标签页、消息流（user/assistant/tool）、输入框（Enter 发送、Shift+Enter 换行）、
 * @ 触发笔记模糊补全、/ 触发提示词模板、发送中显示停止按钮（AbortController）。
 */
import {
	ItemView,
	MarkdownRenderer,
	Notice,
	TFile,
	TFolder,
	WorkspaceLeaf,
	prepareFuzzySearch,
} from "obsidian";
import type AlldianPlugin from "../main";
import { AttachedFile, ChatMessage, ToolCall } from "../providers/types";
import { ApiError } from "../providers/openaiCompat";
import { MAX_AGENT_ROUNDS, runAgentLoop } from "../agent/loop";
import { readAttachments } from "../agent/context";
import { ConfirmModal } from "./ConfirmModal";
import { SuggestItem, SuggestPopup } from "./SuggestPopup";
import { createToolCard, fillToolResult, renderMessage } from "./MessageRenderer";

export const VIEW_TYPE_ALLDIAN_CHAT = "alldian-chat-view";

/** 提示词模板目录（vault 根目录下） */
const PROMPT_FOLDER = "AI 提示词";

/** 内置提示词模板 */
const BUILTIN_PROMPTS: { name: string; text: string }[] = [
	{ name: "总结", text: "请总结以下内容，提炼要点：\n\n" },
	{ name: "翻译", text: "请将以下内容翻译成中文（如果已经是中文，则翻译成英文）：\n\n" },
	{ name: "润色", text: "请润色以下文字，使其更流畅、专业，保持原意：\n\n" },
];

/** 流式渲染 Markdown 的节流间隔（毫秒） */
const STREAM_RENDER_INTERVAL = 120;

interface TriggerInfo {
	type: "@" | "/";
	query: string;
	/** 触发字符（@ 或 /）在输入框中的下标 */
	start: number;
}

export class ChatView extends ItemView {
	private tabsEl!: HTMLElement;
	private messagesEl!: HTMLElement;
	private chipsEl!: HTMLElement;
	private inputEl!: HTMLTextAreaElement;
	private sendBtn!: HTMLButtonElement;
	private suggest!: SuggestPopup;

	/** 待发送的 @ 附件 */
	private pendingFiles: TFile[] = [];
	/** 进行中的请求 */
	private abortController: AbortController | null = null;

	/** 当前流式气泡的状态 */
	private streamingWrap: HTMLElement | null = null;
	private streamingEl: HTMLElement | null = null;
	private streamingText = "";
	private renderTimer: number | null = null;
	/** 工具调用 id → 卡片状态元素 */
	private toolStatusEls = new Map<string, HTMLElement>();

	constructor(leaf: WorkspaceLeaf, private plugin: AlldianPlugin) {
		super(leaf);
	}

	getViewType(): string {
		return VIEW_TYPE_ALLDIAN_CHAT;
	}

	getDisplayText(): string {
		return "Alldian 聊天";
	}

	getIcon(): string {
		return "bot";
	}

	async onOpen(): Promise<void> {
		const root = this.contentEl;
		root.empty();
		root.addClass("alldian-view");

		// 顶部：会话标签页 + 新建/删除按钮
		const tabBar = root.createDiv({ cls: "alldian-tabbar" });
		this.tabsEl = tabBar.createDiv({ cls: "alldian-tabs" });
		const newBtn = tabBar.createEl("button", { text: "+", cls: "alldian-tab-btn", title: "新建会话" });
		newBtn.onclick = () => this.newSession();
		const delBtn = tabBar.createEl("button", { text: "×", cls: "alldian-tab-btn", title: "删除当前会话" });
		delBtn.onclick = () => this.deleteActiveSession();

		// 消息区
		this.messagesEl = root.createDiv({ cls: "alldian-messages" });

		// 输入区：附件 chips + 多行输入 + 发送/停止按钮
		const inputWrap = root.createDiv({ cls: "alldian-input-wrap" });
		this.chipsEl = inputWrap.createDiv({ cls: "alldian-chips" });
		const row = inputWrap.createDiv({ cls: "alldian-input-row" });
		this.inputEl = row.createEl("textarea", {
			cls: "alldian-input",
			attr: { rows: "3", placeholder: "输入消息，@ 引用笔记，/ 使用提示词模板" },
		});
		this.sendBtn = row.createEl("button", { text: "发送", cls: "alldian-send mod-cta" });
		this.suggest = new SuggestPopup(inputWrap);

		this.sendBtn.onclick = () => this.onSendButton();
		this.inputEl.addEventListener("keydown", (e) => this.onKeyDown(e));
		this.inputEl.addEventListener("input", () => void this.onInputChanged());
		this.inputEl.addEventListener("click", () => this.onCaretMaybeMoved());

		this.renderTabs();
		this.renderAllMessages();
	}

	async onClose(): Promise<void> {
		this.abortController?.abort();
	}

	// ---------- 会话标签页 ----------

	private renderTabs(): void {
		this.tabsEl.empty();
		const store = this.plugin.sessionStore;
		for (const s of store.sessions) {
			const tab = this.tabsEl.createEl("button", {
				cls: "alldian-tab" + (s.id === store.activeId ? " is-active" : ""),
				text: s.title,
				title: s.title,
			});
			tab.onclick = () => this.switchSession(s.id);
		}
	}

	private switchSession(id: string): void {
		if (this.abortController) {
			new Notice("正在生成回复，请先停止或等待完成");
			return;
		}
		this.plugin.sessionStore.setActive(id);
		this.renderTabs();
		this.renderAllMessages();
	}

	private newSession(): void {
		if (this.abortController) {
			new Notice("正在生成回复，请先停止或等待完成");
			return;
		}
		this.plugin.sessionStore.createSession();
		this.renderTabs();
		this.renderAllMessages();
		this.inputEl.focus();
	}

	private deleteActiveSession(): void {
		if (this.abortController) {
			new Notice("正在生成回复，请先停止或等待完成");
			return;
		}
		this.plugin.sessionStore.deleteSession(this.plugin.sessionStore.activeId);
		this.renderTabs();
		this.renderAllMessages();
	}

	// ---------- 消息渲染 ----------

	private renderAllMessages(): void {
		this.messagesEl.empty();
		const session = this.plugin.sessionStore.getActive();
		if (session.messages.length === 0) {
			this.messagesEl.createDiv({
				cls: "alldian-empty",
				text: "开始新对话吧。输入 @ 可以引用笔记，/ 可以使用提示词模板。",
			});
			return;
		}
		for (const m of session.messages) {
			renderMessage(this.app, this.messagesEl, m, this);
		}
		this.scrollToBottom();
	}

	private scrollToBottom(): void {
		this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
	}

	// ---------- 输入与补全 ----------

	private onKeyDown(e: KeyboardEvent): void {
		if (this.suggest.handleKey(e)) {
			e.preventDefault();
			return;
		}
		// 中文输入法组词期间不按发送处理
		if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
			e.preventDefault();
			if (!this.abortController) void this.send();
		}
	}

	private onCaretMaybeMoved(): void {
		// 点击移动光标后，重新判断补全是否还有效
		if (this.suggest.isOpen) void this.onInputChanged();
	}

	private async onInputChanged(): Promise<void> {
		const trigger = this.detectTrigger();
		if (!trigger) {
			this.suggest.hide();
			return;
		}
		if (trigger.type === "@") {
			const items = this.searchFiles(trigger.query);
			this.suggest.show(items, (item) => this.pickFile(item.payload as TFile, trigger));
		} else {
			const items = await this.searchPrompts(trigger.query);
			this.suggest.show(items, (item) => this.pickPrompt(item.payload as string, trigger));
		}
	}

	/** 检测光标前是否有 @ 或 / 触发词 */
	private detectTrigger(): TriggerInfo | null {
		const pos = this.inputEl.selectionStart ?? 0;
		const before = this.inputEl.value.slice(0, pos);
		const m = /(^|[\s\n])([@/])([^\s@/]*)$/.exec(before);
		if (!m) return null;
		return {
			type: m[2] as "@" | "/",
			query: m[3],
			start: pos - m[3].length - 1,
		};
	}

	/** @ 补全：对 vault 内 Markdown 文件按路径做模糊搜索 */
	private searchFiles(query: string): SuggestItem[] {
		const files = this.app.vault.getMarkdownFiles();
		const toItem = (f: TFile): SuggestItem => ({ label: f.basename, hint: f.path, payload: f });
		if (!query) return files.slice(0, 10).map(toItem);
		const fuzzy = prepareFuzzySearch(query);
		const scored: { f: TFile; score: number }[] = [];
		for (const f of files) {
			const r = fuzzy(f.path);
			if (r) scored.push({ f, score: r.score });
		}
		scored.sort((a, b) => b.score - a.score);
		return scored.slice(0, 10).map(({ f }) => toItem(f));
	}

	/** / 补全：内置模板 + vault 根目录「AI 提示词/」下的 .md 文件 */
	private async searchPrompts(query: string): Promise<SuggestItem[]> {
		const items: SuggestItem[] = [];
		for (const b of BUILTIN_PROMPTS) {
			if (!query || b.name.includes(query)) {
				items.push({ label: `内置：${b.name}`, hint: b.text.replace(/\s+/g, " ").slice(0, 30), payload: b.text });
			}
		}
		const folder = this.app.vault.getAbstractFileByPath(PROMPT_FOLDER);
		if (folder instanceof TFolder) {
			for (const child of folder.children) {
				if (!(child instanceof TFile) || child.extension !== "md") continue;
				if (query && !child.basename.includes(query)) continue;
				try {
					const content = await this.app.vault.read(child);
					items.push({
						label: `模板：${child.basename}`,
						hint: content.replace(/\s+/g, " ").slice(0, 30),
						payload: content,
					});
				} catch {
					// 读取失败的模板跳过
				}
			}
		}
		return items.slice(0, 10);
	}

	/** 选中一个 @ 文件：移除触发片段，加入附件 chips */
	private pickFile(file: TFile, trigger: TriggerInfo): void {
		const pos = this.inputEl.selectionStart ?? trigger.start;
		this.inputEl.value = this.inputEl.value.slice(0, trigger.start) + this.inputEl.value.slice(pos);
		this.inputEl.setSelectionRange(trigger.start, trigger.start);
		if (!this.pendingFiles.find((f) => f.path === file.path)) {
			this.pendingFiles.push(file);
		}
		this.renderChips();
		this.inputEl.focus();
	}

	/** 选中一个 / 模板：把模板内容填入输入框 */
	private pickPrompt(text: string, trigger: TriggerInfo): void {
		const pos = this.inputEl.selectionStart ?? trigger.start;
		const before = this.inputEl.value.slice(0, trigger.start);
		const after = this.inputEl.value.slice(pos);
		this.inputEl.value = before + text + after;
		const caret = (before + text).length;
		this.inputEl.setSelectionRange(caret, caret);
		this.inputEl.focus();
	}

	private renderChips(): void {
		this.chipsEl.empty();
		for (const f of this.pendingFiles) {
			const chip = this.chipsEl.createSpan({ cls: "alldian-chip" });
			chip.createSpan({ text: f.basename });
			const x = chip.createSpan({ text: " ×", cls: "alldian-chip-x" });
			x.title = "移除该引用";
			x.onclick = () => {
				this.pendingFiles = this.pendingFiles.filter((p) => p !== f);
				this.renderChips();
			};
		}
	}

	// ---------- 发送 / 停止 ----------

	private onSendButton(): void {
		if (this.abortController) {
			this.abortController.abort();
			return;
		}
		void this.send();
	}

	private setBusy(busy: boolean): void {
		this.sendBtn.textContent = busy ? "停止" : "发送";
		this.sendBtn.toggleClass("is-stop", busy);
	}

	private async send(): Promise<void> {
		if (this.abortController) return;
		const text = this.inputEl.value.trim();
		if (!text && this.pendingFiles.length === 0) return;

		const provider = this.plugin.getActiveProvider();
		if (!provider) {
			new Notice("请先在设置中添加并选择一个服务商");
			return;
		}
		if (!provider.baseUrl || !provider.apiKey || !provider.model) {
			new Notice("当前服务商配置不完整，请检查 baseURL / API Key / 模型");
			return;
		}

		const store = this.plugin.sessionStore;
		const session = store.getActive();

		// 读取附件并组装用户消息
		const attachments: AttachedFile[] = await readAttachments(this.app, this.pendingFiles);
		const userMsg: ChatMessage = { role: "user", content: text, attachments, timestamp: Date.now() };
		session.messages.push(userMsg);
		session.updatedAt = Date.now();

		// 清空输入区并渲染用户气泡
		this.inputEl.value = "";
		this.pendingFiles = [];
		this.renderChips();
		this.suggest.hide();
		this.messagesEl.querySelector(".alldian-empty")?.remove();
		renderMessage(this.app, this.messagesEl, userMsg, this);
		this.scrollToBottom();

		this.abortController = new AbortController();
		this.setBusy(true);
		this.toolStatusEls.clear();

		try {
			const stopReason = await runAgentLoop({
				app: this.app,
				settings: this.plugin.settings,
				provider,
				messages: session.messages,
				systemPrompt: this.plugin.settings.systemPrompt,
				signal: this.abortController.signal,
				requestApproval: (call) => this.requestApproval(call),
				callbacks: {
					onRoundStart: () => this.startAssistantBubble(),
					onTextDelta: (d) => this.appendDelta(d),
					onToolStart: (c) => this.onToolStart(c),
					onToolResult: (c, r, ok) => this.onToolResult(c, r, ok),
				},
			});
			if (stopReason === "max_rounds") {
				new Notice(`已达到最大工具轮次（${MAX_AGENT_ROUNDS} 轮），本轮对话停止`);
			}
			this.finalizeAssistantBubble();
		} catch (e) {
			if (this.abortController.signal.aborted) {
				// 用户点了停止：保留已生成内容
				this.finalizeAssistantBubble(true);
			} else {
				this.finalizeAssistantBubble();
				const msg = e instanceof ApiError ? e.message : `请求出错：${(e as Error)?.message ?? e}`;
				this.messagesEl.createDiv({ cls: "alldian-error", text: msg });
				new Notice(msg);
			}
		} finally {
			this.abortController = null;
			this.setBusy(false);
			session.updatedAt = Date.now();
			await store.save();
			this.renderTabs();
			this.scrollToBottom();
		}
	}

	// ---------- 流式气泡 ----------

	private startAssistantBubble(): void {
		// 上一轮的气泡若还开着，先定稿（保持文本与工具卡片的先后顺序）
		if (this.streamingEl) this.finalizeAssistantBubble();
		const wrap = this.messagesEl.createDiv({ cls: "alldian-msg alldian-msg-assistant" });
		this.streamingWrap = wrap;
		this.streamingEl = wrap.createDiv({ cls: "alldian-msg-content markdown-rendered" });
		this.streamingText = "";
		this.scrollToBottom();
	}

	private appendDelta(d: string): void {
		if (!this.streamingEl) this.startAssistantBubble();
		this.streamingText += d;
		this.scheduleStreamRender();
		this.scrollToBottom();
	}

	/** 流式期间节流重渲染 Markdown，避免每个 chunk 都全量渲染 */
	private scheduleStreamRender(): void {
		if (this.renderTimer !== null) return;
		this.renderTimer = window.setTimeout(() => {
			this.renderTimer = null;
			void this.renderStreamingMarkdown();
		}, STREAM_RENDER_INTERVAL);
	}

	private async renderStreamingMarkdown(): Promise<void> {
		if (!this.streamingEl) return;
		this.streamingEl.empty();
		await MarkdownRenderer.render(this.app, this.streamingText, this.streamingEl, "", this);
	}

	/** 定稿当前流式气泡：完整渲染一次 Markdown；空气泡直接移除 */
	private finalizeAssistantBubble(interrupted = false): void {
		if (this.renderTimer !== null) {
			window.clearTimeout(this.renderTimer);
			this.renderTimer = null;
		}
		const wrap = this.streamingWrap;
		const el = this.streamingEl;
		const text = this.streamingText;
		this.streamingWrap = null;
		this.streamingEl = null;
		this.streamingText = "";
		if (!wrap || !el) return;
		if (!text.trim()) {
			wrap.remove();
			return;
		}
		el.empty();
		void MarkdownRenderer.render(this.app, text, el, "", this).then(() => {
			if (interrupted) el.createDiv({ cls: "alldian-msg-interrupted", text: "（已停止）" });
			this.scrollToBottom();
		});
	}

	// ---------- 工具调用 ----------

	private onToolStart(call: ToolCall): void {
		// 工具卡片出现在已生成文本之后：先定稿当前气泡
		if (this.streamingEl) this.finalizeAssistantBubble();
		const statusEl = createToolCard(this.messagesEl, call);
		this.toolStatusEls.set(call.id, statusEl);
		this.scrollToBottom();
	}

	private onToolResult(call: ToolCall, result: string, approved: boolean): void {
		const el = this.toolStatusEls.get(call.id);
		if (el) fillToolResult(el, result, approved);
		this.scrollToBottom();
	}

	/** 写类工具审批弹窗 */
	private requestApproval(call: ToolCall): Promise<boolean> {
		return new ConfirmModal(this.app, `AI 请求执行写操作：${call.name}`, (el) => {
			let args: Record<string, unknown> = {};
			try {
				args = JSON.parse(call.arguments || "{}");
			} catch {
				// 参数解析失败则展示原始文本
			}
			if (call.name === "write_file") {
				el.createEl("p", { text: `写入文件：${String(args.path ?? "?")}（不存在则新建，存在则覆盖）` });
				el.createEl("pre", { text: String(args.content ?? "").slice(0, 1500) });
			} else if (call.name === "edit_file") {
				el.createEl("p", { text: `修改文件：${String(args.path ?? "?")}` });
				el.createEl("p", { text: "将以下内容：" });
				el.createEl("pre", { text: String(args.old_string ?? "").slice(0, 800) });
				el.createEl("p", { text: "替换为：" });
				el.createEl("pre", { text: String(args.new_string ?? "").slice(0, 800) });
			} else {
				el.createEl("pre", { text: call.arguments.slice(0, 1500) });
			}
		}).openAndWait();
	}
}
