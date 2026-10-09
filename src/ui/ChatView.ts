/**
 * 侧边栏聊天主视图（ItemView）：
 * 多会话标签页、顶部工具条（provider/model 切换 + YOLO 开关）、
 * 消息流（user/assistant/tool）、输入框（Enter 发送、Shift+Enter 换行）、
 * @ 触发笔记模糊补全、/ 触发提示词模板、发送中显示停止按钮（AbortController）。
 */
import {
	App,
	FileSystemAdapter,
	ItemView,
	MarkdownRenderer,
	Modal,
	Notice,
	Setting,
	TFile,
	TFolder,
	ToggleComponent,
	WorkspaceLeaf,
	prepareFuzzySearch,
	setIcon,
} from "obsidian";
import type AlldianPlugin from "../main";
import { AttachedFile, ChatMessage, ToolCall } from "../providers/types";
import { ApiError } from "../providers/openaiCompat";
import { MAX_AGENT_ROUNDS } from "../agent/loop";
import { runBackend } from "../backends/backend";
import { readAttachments } from "../agent/context";
import { extractSkillRefs, listSkills, readSkillBody, SkillInfo } from "../agent/skills";
import { completeExternalPath, ExternalPick, looksLikeAbsPath, readExternalFile } from "../agent/externalFiles";
import { CliHistoryItem, listCodexSessions } from "../backends/cliHistory";
import { discoverCliModels } from "../backends/cliModels";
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

/** 「默认携带当前笔记」时笔记内容的最大字符数 */
const MAX_ACTIVE_NOTE_CHARS = 20_000;

/** 模型下拉里「自定义…」选项的占位值 */
const CUSTOM_MODEL_VALUE = "__custom__";

/** / 补全里「会话指令」项的占位 payload */
const INSTRUCTION_PAYLOAD = "__session_instruction__";

interface TriggerInfo {
	type: "@" | "/" | "$";
	query: string;
	/** 触发字符（@ 或 / 或 $）在输入框中的下标 */
	start: number;
}

/** 一个会话的进行中的生成运行（会话级隔离，支持并行会话：各自独立生成互不阻塞） */
interface SessionRun {
	/** 所属会话 id */
	sessionId: string;
	controller: AbortController;
	startedAt: number;
	/** 「正在生成…」指示器元素（首个增量到达时移除） */
	thinking: HTMLElement | null;
	/** 思考耗时刷新定时器 */
	thinkingTimer: number | null;
	/** 流式气泡（仅在该会话为当前会话时挂在 DOM 上） */
	bubbleWrap: HTMLElement | null;
	bubbleEl: HTMLElement | null;
	streamingText: string;
	renderTimer: number | null;
	/** 流式 Markdown 渲染的递增计数：异步渲染落地前比对，过期结果丢弃 */
	renderGen: number;
	/** 工具调用 id → 卡片状态元素 */
	toolStatusEls: Map<string, HTMLElement>;
}

export class ChatView extends ItemView {
	private tabsEl!: HTMLElement;
	private providerSelect!: HTMLSelectElement;
	private modelSelect!: HTMLSelectElement;
	private yoloLabel!: HTMLElement;
	private yoloToggle!: ToggleComponent;
	/** 程序化 setValue YOLO 开关时抑制 onChange 回写 */
	private suppressYoloEvent = false;
	/** 恢复 CLI 历史会话按钮（仅 CLI 后端显示） */
	private historyBtn!: HTMLElement;
	/** 会话指令编辑模式：/instruction 选中后输入框进入指令编辑态 */
	private editingInstruction = false;
	private messagesEl!: HTMLElement;
	private chipsEl!: HTMLElement;
	private inputEl!: HTMLTextAreaElement;
	private sendBtn!: HTMLButtonElement;
	private suggest!: SuggestPopup;

	/** 待发送的 @ 附件 */
	private pendingFiles: TFile[] = [];
	/** 待发送的外部文件（vault 之外的绝对路径） */
	private pendingExternal: string[] = [];
	/** 捕获到的编辑器选区（鼠标选中即出现 chip；点击聊天框后选区消失也不受影响） */
	private pendingSelection: { text: string; source: string } | null = null;
	/** 被用户手动 × 掉的选区内容：在它变化之前不再重新捕获（否则点 × 后 400ms 又被轮询抓回来） */
	private dismissedSelection: string | null = null;
	/** 选区轮询定时器 */
	private selectionTimer: number | null = null;
	/** 各会话进行中的生成运行：sessionId → 运行状态（并行会话的核心） */
	private runs = new Map<string, SessionRun>();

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
		// 恢复 CLI 历史会话（仅 CLI 后端可见，可见性由 refreshModeToggles 控制）
		this.historyBtn = tabBar.createEl("button", { cls: "alldian-tab-btn", title: "恢复 CLI 历史会话（浏览本机 Codex 在本 vault 跑过的会话并继续）" });
		setIcon(this.historyBtn, "history");
		this.historyBtn.onclick = () => this.openCliHistory();

		// 工具条：provider / model 切换 + YOLO 开关
		const toolbar = root.createDiv({ cls: "alldian-toolbar" });
		this.providerSelect = toolbar.createEl("select", {
			cls: "alldian-select alldian-provider-select",
			attr: { title: "切换服务商" },
		});
		this.providerSelect.onchange = () => void this.onProviderSwitch();
		this.modelSelect = toolbar.createEl("select", {
			cls: "alldian-select alldian-model-select",
			attr: { title: "切换模型（写回当前服务商配置）" },
		});
		this.modelSelect.onchange = () => void this.onModelSwitch();

		this.yoloLabel = toolbar.createEl("label", {
			cls: "alldian-yolo",
			attr: { title: "YOLO 模式：写类工具自动批准，不再逐次弹窗询问" },
		});
		const yoloIcon = this.yoloLabel.createSpan({ cls: "alldian-yolo-icon" });
		setIcon(yoloIcon, "zap");
		this.yoloToggle = new ToggleComponent(this.yoloLabel)
			.setValue(this.plugin.settings.approvalMode === "auto")
			.onChange(async (v) => {
				if (this.suppressYoloEvent) return; // 程序化同步状态时不回写
				this.plugin.settings.approvalMode = v ? "auto" : "ask";
				await this.plugin.persistData();
				this.refreshYoloStyle();
				new Notice(v ? "YOLO 已开启：写类工具将自动批准" : "YOLO 已关闭：写类工具恢复逐次询问");
			});
		this.yoloLabel.createSpan({ text: "YOLO", cls: "alldian-yolo-text" });

		this.refreshModeToggles();

		// 消息区
		this.messagesEl = root.createDiv({ cls: "alldian-messages" });

		// 输入区：附件 chips + 多行输入 + 发送/停止按钮
		const inputWrap = root.createDiv({ cls: "alldian-input-wrap" });
		this.chipsEl = inputWrap.createDiv({ cls: "alldian-chips" });
		const row = inputWrap.createDiv({ cls: "alldian-input-row" });
		this.inputEl = row.createEl("textarea", {
			cls: "alldian-input",
			attr: { rows: "3", placeholder: "输入消息，@ 引用笔记或外部文件路径（如 C:\\…），/ 模板与指令，$ 引用 skill" },
		});
		this.sendBtn = row.createEl("button", { text: "发送", cls: "alldian-send mod-cta" });
		this.suggest = new SuggestPopup(inputWrap);

		this.sendBtn.onclick = () => this.onSendButton();
		this.inputEl.addEventListener("keydown", (e) => this.onKeyDown(e));
		this.inputEl.addEventListener("input", () => void this.onInputChanged());
		this.inputEl.addEventListener("click", () => this.onCaretMaybeMoved());

		this.refreshToolbar();
		this.renderTabs();
		this.renderAllMessages();

		// 设置页等处的修改经 persistData 事件同步到工具条（provider/model 下拉 + YOLO 开关 + 历史按钮）
		this.registerEvent(
			this.plugin.events.on("alldian:settings-changed", () => {
				this.refreshToolbar();
				this.refreshYoloStyle();
				this.refreshModeToggles();
				if (this.plugin.settings.attachSelection) this.startSelectionWatch();
			})
		);

		// 选区跟踪：轮询编辑器选区，鼠标一选中就捕获成 chip（点击聊天框选区消失也不丢）
		if (this.plugin.settings.attachSelection) this.startSelectionWatch();
		// 打开聊天时立即抓一次（先选中再开聊天面板的路径）
		window.setTimeout(() => this.captureSelectionNow(), 300);
	}

	async onClose(): Promise<void> {
		// 关掉视图时中止所有会话的进行中生成
		for (const run of this.runs.values()) run.controller.abort();
		if (this.selectionTimer !== null) {
			window.clearInterval(this.selectionTimer);
			this.selectionTimer = null;
		}
	}

	// ---------- 选区跟踪（选中即问） ----------

	/** 开始跟踪编辑器选区。三条捕获路径互补，确保鼠标选中后无论多快点聊天框都不丢：
	 *  1. 400ms 轮询当前 active editor；
	 *  2. active-leaf-change 事件（点击侧边栏/聊天框的瞬间，抢在焦点状态变化前抓一次）；
	 *  3. 聊天输入框 focus 事件（点击输入框时兜底，扫所有编辑器叶子找当前选区）。 */
	private startSelectionWatch(): void {
		if (this.selectionTimer !== null) return;
		this.selectionTimer = window.setInterval(() => this.pollSelection(), 400);
		this.register(() => {
			if (this.selectionTimer !== null) {
				window.clearInterval(this.selectionTimer);
				this.selectionTimer = null;
			}
		});
		this.registerEvent(
			this.app.workspace.on("active-leaf-change", () => this.captureSelectionNow())
		);
		this.inputEl.addEventListener("focus", () => this.captureSelectionNow());
	}

	/** 立即扫描所有 markdown 编辑器，捕获非空选区（找到即更新 chip；没有则不动现有 chip） */
	private captureSelectionNow(): void {
		if (!this.plugin.settings.attachSelection) return;
		for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
			const ed = (leaf.view as any)?.editor;
			if (ed?.somethingSelected?.()) {
				const text: string = ed.getSelection();
				if (text && text.trim()) {
					// 被用户 × 掉的同一段选区不再重新捕获；选了新内容则正常更新
					if (text === this.dismissedSelection) return;
					const source = (leaf.view as any)?.file?.basename ?? "";
					if (this.pendingSelection?.text !== text) {
						this.pendingSelection = { text, source };
						this.renderChips();
					}
					return;
				}
			}
		}
	}

	private pollSelection(): void {
		this.captureSelectionNow();
	}

	/** 当前会话的进行中的运行（没有则为 undefined） */
	private activeRun(): SessionRun | undefined {
		return this.runs.get(this.plugin.sessionStore.activeId);
	}

	/** 发送按钮状态跟随当前会话：当前会话在跑显示「停止」，否则显示「发送」（别的会话在跑不影响） */
	private refreshSendButton(): void {
		const running = !!this.activeRun();
		this.sendBtn.textContent = running ? "停止" : "发送";
		this.sendBtn.toggleClass("is-stop", running);
	}

	// ---------- 顶部工具条（provider / model / YOLO） ----------

	/** vault 根目录的本地文件系统路径（CLI 后端的工作目录）；非文件系统 vault 返回空串 */
	private vaultRoot(): string {
		const adapter = this.app.vault.adapter;
		return adapter instanceof FileSystemAdapter ? adapter.getBasePath() : "";
	}

	/** 刷新工具条两个下拉的选项与选中态（生成中保持禁用） */
	private refreshToolbar(): void {
		const settings = this.plugin.settings;
		const active = this.plugin.getActiveProvider();
		const busy = this.runs.size > 0;

		this.providerSelect.empty();
		if (settings.providers.length === 0) {
			const opt = this.providerSelect.createEl("option", { text: "（无服务商，请先设置）", attr: { value: "" } });
			this.providerSelect.value = opt.value;
			this.providerSelect.disabled = true;
		} else {
			this.providerSelect.disabled = busy;
			for (const p of settings.providers) {
				this.providerSelect.createEl("option", { text: p.name || "(未命名)", attr: { value: p.id } });
			}
			if (active) this.providerSelect.value = active.id;
		}

		this.refreshModelSelect();
		this.refreshModeToggles(); // 切 provider 可能影响历史按钮可见性
	}

	/** 刷新模型下拉：占位项 + 已知列表（设置页拉取过）+ 当前值 + 「自定义…」 */
	private refreshModelSelect(): void {
		const provider = this.plugin.getActiveProvider();
		this.modelSelect.empty();
		if (!provider) {
			this.modelSelect.createEl("option", { text: "（无模型）", attr: { value: "" } });
			this.modelSelect.disabled = true;
			return;
		}
		this.modelSelect.disabled = this.runs.size > 0;
		const isCli = (provider.type ?? "openai") !== "openai";
		let known = provider.knownModels ?? [];
		// CLI 后端没缓存过模型列表时自动发现一次（codex 配置与历史使用记录），不让用户盲填
		if (isCli && known.length === 0) {
			known = discoverCliModels(provider.type ?? "openai");
		}
		// 当前模型不在缓存列表里时也要显示出来，避免下拉选中态丢失
		const options = provider.model && !known.includes(provider.model) ? [provider.model, ...known] : known;
		// 空值占位项始终存在：未设置模型时下拉有显示，CLI 类型还可用来主动恢复默认模型
		this.modelSelect.createEl("option", {
			text: isCli ? "（留空 = CLI 默认模型）" : "（未设置模型）",
			attr: { value: "" },
		});
		for (const m of options) {
			this.modelSelect.createEl("option", { text: m, attr: { value: m } });
		}
		this.modelSelect.value = provider.model;
		this.modelSelect.createEl("option", { text: "自定义…", attr: { value: CUSTOM_MODEL_VALUE } });
	}

	/** 切换服务商：写回 activeProviderId 并刷新模型下拉 */
	private async onProviderSwitch(): Promise<void> {
		const id = this.providerSelect.value;
		if (!id || id === this.plugin.settings.activeProviderId) return;
		this.plugin.settings.activeProviderId = id;
		await this.plugin.persistData();
		this.refreshModelSelect();
		const p = this.plugin.getActiveProvider();
		new Notice(`已切换服务商：${p?.name ?? id}${p?.model ? `（模型 ${p.model}）` : ""}`);
	}

	/** 切换模型：写回当前 provider 的 model 字段并持久化；「自定义…」弹窗手输 */
	private async onModelSwitch(): Promise<void> {
		const provider = this.plugin.getActiveProvider();
		if (!provider) return;
		const v = this.modelSelect.value;
		if (v === CUSTOM_MODEL_VALUE) {
			new CustomModelModal(this.app, provider.model, async (model) => {
				provider.model = model;
				await this.plugin.persistData();
				this.refreshModelSelect();
				new Notice(`模型已设置为：${model}`);
			}).open();
			// 弹窗期间把下拉先还原回当前值，取消时界面不残留「自定义…」选中态
			this.refreshModelSelect();
			return;
		}
		if (v === provider.model) return;
		if (!v) {
			// 选中占位项：CLI 类型 = 恢复默认模型；openai 类型不允许空模型，还原下拉
			if ((provider.type ?? "openai") !== "openai") {
				provider.model = "";
				await this.plugin.persistData();
				new Notice("已恢复为 CLI 默认模型");
			}
			this.refreshModelSelect();
			return;
		}
		provider.model = v;
		await this.plugin.persistData();
		new Notice(`模型已切换为：${v}`);
	}

	/** YOLO 开关状态与设置同步 + 开启时给标签加醒目提示色 */
	private refreshYoloStyle(): void {
		const on = this.plugin.settings.approvalMode === "auto";
		this.suppressYoloEvent = true;
		this.yoloToggle.setValue(on);
		this.suppressYoloEvent = false;
		this.yoloLabel.toggleClass("is-on", on);
	}

	/** 历史会话按钮仅 CLI 后端（codex-cli）可见 */
	private refreshModeToggles(): void {
		const providerType = this.plugin.getActiveProvider()?.type ?? "openai";
		this.historyBtn.style.display = providerType !== "openai" ? "" : "none";
	}

	// ---------- 会话标签页 ----------

	private renderTabs(): void {
		this.tabsEl.empty();
		const store = this.plugin.sessionStore;
		for (const s of store.sessions) {
			const generating = this.runs.has(s.id);
			const tab = this.tabsEl.createEl("button", {
				cls: "alldian-tab" + (s.id === store.activeId ? " is-active" : "") + (generating ? " is-generating" : ""),
				title: s.title + (generating ? "（生成中…）" : ""), // 原生 tooltip：hover 显示完整标题
			});
			// 标签只显示编号（完整标题在 tooltip 里），节省标签栏空间
			tab.createSpan({ text: `#${s.seq}`, cls: "alldian-tab-title" });
			tab.onclick = () => this.switchSession(s.id);
		}
	}

	// 会话切换/新建/删除都不阻塞其他会话的生成——运行状态按会话隔离（runs Map）
	private switchSession(id: string): void {
		this.plugin.sessionStore.setActive(id);
		this.renderTabs();
		this.renderAllMessages();
		this.refreshSendButton();
	}

	/** 同时打开的会话数上限 */
	private static readonly MAX_SESSIONS = 5;

	/** 超过上限时从最旧的开始关（跳过正在生成的） */
	private enforceSessionCap(): void {
		const store = this.plugin.sessionStore;
		let closed = 0;
		while (store.sessions.length > ChatView.MAX_SESSIONS) {
			// 数组前面是新会话，从尾部（最旧）找一个没在生成的
			const victim = [...store.sessions].reverse().find((s) => !this.runs.has(s.id));
			if (!victim) break; // 全在生成中就不删
			store.deleteSession(victim.id);
			closed++;
		}
		if (closed > 0) new Notice(`最多同时打开 ${ChatView.MAX_SESSIONS} 个会话，已自动关闭最旧的 ${closed} 个`);
	}

	private newSession(): void {
		this.plugin.sessionStore.createSession();
		this.enforceSessionCap();
		this.renderTabs();
		this.renderAllMessages();
		this.refreshSendButton();
		this.inputEl.focus();
	}

	private deleteActiveSession(): void {
		const id = this.plugin.sessionStore.activeId;
		// 删除正在生成的会话：先中止它的运行
		this.runs.get(id)?.controller.abort();
		this.plugin.sessionStore.deleteSession(id);
		this.renderTabs();
		this.renderAllMessages();
		this.refreshSendButton();
	}

	// ---------- 消息渲染 ----------

	private renderAllMessages(): void {
		this.messagesEl.empty();
		this.renderChips(); // 会话指令 chip 跟随会话切换
		const session = this.plugin.sessionStore.getActive();
		if (session.messages.length === 0) {
			this.messagesEl.createDiv({
				cls: "alldian-empty",
				text: "开始新对话吧。@ 引用笔记或外部文件路径，/ 提示词模板与会话指令，$ 引用 skill。",
			});
		} else {
			for (const m of session.messages) {
				renderMessage(this.app, this.messagesEl, m, this);
			}
		}
		// 切回的会话若仍在生成：重新挂上「正在生成」指示或流式气泡，继续实时渲染
		const run = this.activeRun();
		if (run) this.reattachRunUi(run);
		this.scrollToBottom();
	}

	/** 会话切回时重建进行中的 UI：已有流式内容挂气泡，还没有内容挂思考指示器 */
	private reattachRunUi(run: SessionRun): void {
		this.messagesEl.querySelector(".alldian-empty")?.remove();
		if (run.streamingText) {
			const wrap = this.messagesEl.createDiv({ cls: "alldian-msg alldian-msg-assistant" });
			run.bubbleWrap = wrap;
			run.bubbleEl = wrap.createDiv({ cls: "alldian-msg-content markdown-rendered" });
			run.renderGen++;
			const gen = run.renderGen;
			const text = run.streamingText;
			const el = run.bubbleEl;
			void MarkdownRenderer.render(this.app, text, el, "", this).then(() => {
				if (run.renderGen !== gen || run.bubbleEl !== el) return;
				this.scrollToBottom();
			});
		} else if (!run.thinking || !run.thinking.isConnected) {
			run.thinking = this.createThinkingEl(run);
		}
	}

	/** 创建「正在生成…（Ns）」指示器（每秒刷新耗时），返回元素 */
	private createThinkingEl(run: SessionRun): HTMLElement {
		const el = this.messagesEl.createDiv({ cls: "alldian-thinking" });
		el.createSpan({ cls: "alldian-thinking-dots" });
		const label = el.createSpan({ cls: "alldian-thinking-text" });
		const render = () => {
			label.textContent = `正在生成…（${Math.round((Date.now() - run.startedAt) / 1000)}s）`;
		};
		render();
		if (run.thinkingTimer !== null) window.clearInterval(run.thinkingTimer);
		run.thinkingTimer = window.setInterval(() => {
			if (!el.isConnected) {
				if (run.thinkingTimer !== null) window.clearInterval(run.thinkingTimer);
				run.thinkingTimer = null;
				return;
			}
			render();
		}, 1000);
		return el;
	}

	/** 移除运行的思考指示器（首个内容增量/工具卡片到达时） */
	private clearThinking(run: SessionRun): void {
		if (run.thinkingTimer !== null) {
			window.clearInterval(run.thinkingTimer);
			run.thinkingTimer = null;
		}
		run.thinking?.remove();
		run.thinking = null;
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
		// 会话指令编辑态：Enter 保存、Esc 取消，不发送消息
		if (this.editingInstruction) {
			if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
				e.preventDefault();
				this.exitInstructionMode(true);
			} else if (e.key === "Escape") {
				e.preventDefault();
				this.exitInstructionMode(false);
			}
			return;
		}
		// 中文输入法组词期间不按发送处理
		if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
			e.preventDefault();
			void this.send();
		}
	}

	private onCaretMaybeMoved(): void {
		// 点击移动光标后，重新判断补全是否还有效
		if (this.suggest.isOpen) void this.onInputChanged();
	}

	private async onInputChanged(): Promise<void> {
		// 会话指令编辑态不触发补全
		if (this.editingInstruction) {
			this.suggest.hide();
			return;
		}
		const trigger = this.detectTrigger();
		if (!trigger) {
			this.suggest.hide();
			return;
		}
		if (trigger.type === "@") {
			const items = this.searchFiles(trigger.query);
			this.suggest.show(items, (item) => this.pickFile(item.payload as TFile | ExternalPick, trigger));
		} else if (trigger.type === "$") {
			const items = this.searchSkills(trigger.query);
			this.suggest.show(items, (item) => this.pickSkill(item.payload as SkillInfo | null, trigger));
		} else {
			const items = await this.searchPrompts(trigger.query);
			this.suggest.show(items, (item) => this.pickPrompt(item.payload as string, trigger));
		}
	}

	/** 检测光标前是否有 @ / $ / / 触发词（query 允许含 /，支持 @ 输入路径） */
	private detectTrigger(): TriggerInfo | null {
		const pos = this.inputEl.selectionStart ?? 0;
		const before = this.inputEl.value.slice(0, pos);
		const m = /(^|[\s\n])([@/$])([^\s@$]*)$/.exec(before);
		if (!m) return null;
		return {
			type: m[2] as "@" | "/" | "$",
			query: m[3],
			start: pos - m[3].length - 1,
		};
	}

	/** @ 补全：绝对路径查询走 vault 外文件补全；否则对 vault 内 Markdown 文件按路径做模糊搜索 */
	private searchFiles(query: string): SuggestItem[] {
		if (looksLikeAbsPath(query)) {
			return completeExternalPath(query).map((p) => ({
				label: p.kind === "dir" ? `📁 ${p.label}` : `外部：${p.label}`,
				hint: p.hint,
				payload: p,
			}));
		}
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

	/** / 补全：会话指令入口 + 内置模板 + vault 根目录「AI 提示词/」下的 .md 文件 */
	private async searchPrompts(query: string): Promise<SuggestItem[]> {
		const items: SuggestItem[] = [];
		// 会话指令入口：/instruction 或 /i
		if (!query || "instruction".startsWith(query.toLowerCase()) || query === "i") {
			items.push({
				label: "会话指令（instruction）",
				hint: "设置本会话的系统级指令，每条消息都生效",
				payload: INSTRUCTION_PAYLOAD,
			});
		}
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

	/** 选中一个 @ 项：vault 文件 / 外部文件加入附件 chips；外部目录则继续路径补全 */
	private pickFile(picked: TFile | ExternalPick, trigger: TriggerInfo): void {
		const pos = this.inputEl.selectionStart ?? trigger.start;
		// 外部目录：把触发片段替换为 @目录\，重新触发补全继续往下选
		if (!(picked instanceof TFile) && picked.kind === "dir") {
			const insert = `@${picked.path}\\`;
			this.inputEl.value = this.inputEl.value.slice(0, trigger.start) + insert + this.inputEl.value.slice(pos);
			const caret = trigger.start + insert.length;
			this.inputEl.setSelectionRange(caret, caret);
			this.inputEl.focus();
			void this.onInputChanged();
			return;
		}
		this.inputEl.value = this.inputEl.value.slice(0, trigger.start) + this.inputEl.value.slice(pos);
		this.inputEl.setSelectionRange(trigger.start, trigger.start);
		if (picked instanceof TFile) {
			if (!this.pendingFiles.find((f) => f.path === picked.path)) {
				this.pendingFiles.push(picked);
			}
		} else if (!this.pendingExternal.includes(picked.path)) {
			this.pendingExternal.push(picked.path);
		}
		this.renderChips();
		this.inputEl.focus();
	}

	/** 选中一个 / 项：模板内容填入输入框；「会话指令」进入指令编辑态 */
	private pickPrompt(text: string, trigger: TriggerInfo): void {
		const pos = this.inputEl.selectionStart ?? trigger.start;
		const before = this.inputEl.value.slice(0, trigger.start);
		const after = this.inputEl.value.slice(pos);
		if (text === INSTRUCTION_PAYLOAD) {
			this.inputEl.value = before + after;
			this.inputEl.setSelectionRange(before.length, before.length);
			this.enterInstructionMode();
			return;
		}
		this.inputEl.value = before + text + after;
		const caret = (before + text).length;
		this.inputEl.setSelectionRange(caret, caret);
		this.inputEl.focus();
	}

	/** $ 补全：扫描 ~/.claude/skills 与 vault 的 .claude/skills */
	private searchSkills(query: string): SuggestItem[] {
		const q = query.toLowerCase();
		const matched = listSkills(this.vaultRoot()).filter(
			(s) => !q || s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q)
		);
		if (matched.length === 0) {
			return [
				{
					label: "未检测到 skills",
					hint: "在 ~/.claude/skills/ 或 vault 的 .claude/skills/ 下创建",
					payload: null,
				},
			];
		}
		return matched
			.slice(0, 10)
			.map((s) => ({ label: `$${s.name}`, hint: s.description.replace(/\s+/g, " ").slice(0, 60), payload: s }));
	}

	/** 选中一个 skill：以 $skill名 形式插入输入框 */
	private pickSkill(skill: SkillInfo | null, trigger: TriggerInfo): void {
		if (!skill) return; // 「未检测到」提示项不可选
		const pos = this.inputEl.selectionStart ?? trigger.start;
		const before = this.inputEl.value.slice(0, trigger.start);
		const after = this.inputEl.value.slice(pos);
		const insert = `$${skill.name} `;
		this.inputEl.value = before + insert + after;
		const caret = (before + insert).length;
		this.inputEl.setSelectionRange(caret, caret);
		this.inputEl.focus();
	}

	// ---------- 会话指令（/instruction） ----------

	private enterInstructionMode(): void {
		this.editingInstruction = true;
		this.inputEl.placeholder = "输入会话指令（本会话每条消息都生效），Enter 保存，Esc 取消";
		this.inputEl.focus();
	}

	private exitInstructionMode(save: boolean): void {
		if (!this.editingInstruction) return;
		this.editingInstruction = false;
		this.inputEl.placeholder = "输入消息，@ 引用笔记或外部文件路径（如 C:\\…），/ 模板与指令，$ 引用 skill";
		if (save) {
			const session = this.plugin.sessionStore.getActive();
			const v = this.inputEl.value.trim();
			session.instruction = v || undefined;
			void this.plugin.sessionStore.save();
			new Notice(v ? "会话指令已保存" : "会话指令已清除");
			this.inputEl.value = "";
		}
		this.renderChips();
	}

	private renderChips(): void {
		this.chipsEl.empty();
		// 选区 chip（鼠标选中即捕获；点 × 移除，发送后自动清除）
		if (this.pendingSelection) {
			const sel = this.pendingSelection;
			const chip = this.chipsEl.createSpan({ cls: "alldian-chip alldian-chip-selection" });
			const firstLine = sel.text.trim().split("\n")[0] ?? "";
			chip.createSpan({ text: `选区：${firstLine.slice(0, 24)}${firstLine.length > 24 ? "…" : ""}` });
			chip.title = `${sel.source ? `来自 ${sel.source}\n` : ""}${sel.text}`;
			const x = chip.createSpan({ text: " ×", cls: "alldian-chip-x" });
			x.title = "移除该选区引用";
			x.onclick = () => {
				// 记下被 × 掉的内容：编辑器选区还在，不记下来的话轮询会立刻抓回来
				this.dismissedSelection = this.pendingSelection?.text ?? null;
				this.pendingSelection = null;
				this.renderChips();
			};
		}
		// 会话指令 chip（可移除）
		const instruction = this.plugin.sessionStore.getActive().instruction;
		if (instruction) {
			const chip = this.chipsEl.createSpan({ cls: "alldian-chip alldian-chip-instruction" });
			chip.createSpan({ text: `指令：${instruction.replace(/\s+/g, " ").slice(0, 40)}` });
			chip.title = instruction;
			const x = chip.createSpan({ text: " ×", cls: "alldian-chip-x" });
			x.title = "移除会话指令";
			x.onclick = () => {
				this.plugin.sessionStore.getActive().instruction = undefined;
				void this.plugin.sessionStore.save();
				this.renderChips();
			};
		}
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
		// 外部文件 chips（区别于 vault 笔记的样式，tooltip 显示完整路径）
		for (const p of this.pendingExternal) {
			const chip = this.chipsEl.createSpan({ cls: "alldian-chip alldian-chip-external" });
			chip.createSpan({ text: `外部：${p.split(/[\\/]/).pop() ?? p}` });
			chip.title = p;
			const x = chip.createSpan({ text: " ×", cls: "alldian-chip-x" });
			x.title = "移除该引用";
			x.onclick = () => {
				this.pendingExternal = this.pendingExternal.filter((q) => q !== p);
				this.renderChips();
			};
		}
	}

	// ---------- 外部调用 ----------

	/** 把编辑器选区以 markdown 引用格式预填进输入框，光标留在末尾方便接着写问题 */
	prefillQuote(text: string): void {
		const quote = text
			.split("\n")
			.map((l) => `> ${l}`)
			.join("\n");
		const cur = this.inputEl.value;
		const sep = cur.trim() ? (cur.endsWith("\n") ? "" : "\n") : "";
		this.inputEl.value = cur + sep + quote + "\n\n";
		const end = this.inputEl.value.length;
		this.inputEl.setSelectionRange(end, end);
		this.inputEl.focus();
		// 明确告知选区已带入，发送时会随消息一起进上下文
		new Notice("选区已填入聊天输入框，接着输入问题后发送即可");
	}

	// ---------- 发送 / 停止 ----------

	private onSendButton(): void {
		const run = this.activeRun();
		if (run) {
			run.controller.abort();
			return;
		}
		void this.send();
	}

	private async send(): Promise<void> {
		const store = this.plugin.sessionStore;
		const session = store.getActive();
		// 会话级重入守卫：当前会话在生成时不再起第二个请求（其他会话不受影响，可并行）
		if (this.runs.has(session.id)) {
			new Notice("当前会话正在生成中，可点「停止」或切换/新建会话并行提问");
			return;
		}
		let text = this.inputEl.value.trim();
		// 空消息不发送；但挂着附件/外部文件/选区 chip 时允许直接发（选中即问：只选中不问细节也行）
		if (!text && this.pendingFiles.length === 0 && this.pendingExternal.length === 0 && !this.pendingSelection) return;

		const provider = this.plugin.getActiveProvider();
		if (!provider) {
			new Notice("请先在设置中添加并选择一个服务商");
			return;
		}
		const providerType = provider.type ?? "openai";
		if (providerType === "openai") {
			if (!provider.baseUrl || !provider.apiKey || !provider.model) {
				new Notice("当前服务商配置不完整，请检查 baseURL / API Key / 模型");
				return;
			}
		} else if (!this.vaultRoot()) {
			new Notice("CLI 后端需要文件系统形式的本地 vault");
			return;
		}

		// 在第一个 await 之前就创建运行记录：重入守卫立即生效，避免连点「发送」起两个并发请求
		const run: SessionRun = {
			sessionId: session.id,
			controller: new AbortController(),
			startedAt: Date.now(),
			thinking: null,
			thinkingTimer: null,
			bubbleWrap: null,
			bubbleEl: null,
			streamingText: "",
			renderTimer: null,
			renderGen: 0,
			toolStatusEls: new Map(),
		};
		this.runs.set(session.id, run);
		this.refreshSendButton();
		this.renderTabs(); // 标签页显示「生成中」标记
		this.providerSelect.disabled = true;
		this.modelSelect.disabled = true;

		// 读取附件并组装用户消息（vault 笔记 + 外部文件）
		const attachments: AttachedFile[] = await readAttachments(this.app, this.pendingFiles);
		let externalFailed = 0;
		for (const p of this.pendingExternal) {
			const content = await readExternalFile(p);
			if (content === null) {
				externalFailed++;
			} else {
				attachments.push({ path: p, content });
			}
		}
		if (externalFailed > 0) {
			new Notice(`${externalFailed} 个外部文件读取失败（不存在或为二进制），已跳过`);
		}
		// 「默认携带当前笔记」：自动把当前活动笔记全文作为上下文（去重、超长截断）
		if (this.plugin.settings.attachActiveNote) {
			const activeFile = this.app.workspace.getActiveFile();
			if (activeFile && activeFile.extension === "md" && !attachments.find((a) => a.path === activeFile.path)) {
				try {
					let note = await this.app.vault.read(activeFile);
					if (note.length > MAX_ACTIVE_NOTE_CHARS) {
						note = note.slice(0, MAX_ACTIVE_NOTE_CHARS) + `\n…（笔记过长，已截断至 ${MAX_ACTIVE_NOTE_CHARS} 字符）`;
					}
					attachments.push({ path: activeFile.path, content: note });
				} catch {
					// 读取失败不阻塞发送
				}
			}
		}
		const userMsg: ChatMessage = { role: "user", content: text, attachments, timestamp: Date.now() };

		// 选中即问：有捕获到的选区 chip 就作为引用带上（热键预填过的内容已含同样文本，去重）；发完清除
		if (this.pendingSelection) {
			const sel = this.pendingSelection.text.trim();
			const stripped = text.split("\n").map((l) => l.replace(/^> ?/, "")).join("\n");
			if (sel && !stripped.includes(sel)) {
				const quote = sel.split("\n").map((l) => `> ${l}`).join("\n");
				userMsg.content = text ? `${quote}\n\n${text}` : quote;
			}
			this.pendingSelection = null;
			this.dismissedSelection = null; // 发送后重置，允许再次选中同一段
			this.renderChips();
		}

		// $skill 引用：消息前加一行说明；API 后端额外把 SKILL.md 正文注入附件（CLI 后端由 CLI 的 Skill 工具接管）
		const skillNames = extractSkillRefs(text);
		if (skillNames.length > 0) {
			const available = listSkills(this.vaultRoot());
			const used = skillNames
				.map((n) => available.find((s) => s.name === n))
				.filter((s): s is SkillInfo => !!s);
			if (used.length > 0) {
				userMsg.content = `请使用 skill：${used.map((s) => s.name).join("、")}\n\n${userMsg.content}`;
				if (providerType === "openai") {
					for (const s of used) {
						const body = readSkillBody(s.path);
						if (body) userMsg.attachments = [...(userMsg.attachments ?? []), { path: `SKILL: ${s.name}`, content: body }];
					}
				}
			}
		}
		session.messages.push(userMsg);
		session.updatedAt = Date.now();

		// 清空输入区并渲染用户气泡
		this.inputEl.value = "";
		this.pendingFiles = [];
		this.pendingExternal = [];
		this.renderChips();
		this.suggest.hide();
		this.messagesEl.querySelector(".alldian-empty")?.remove();
		renderMessage(this.app, this.messagesEl, userMsg, this);
		// 立即给出「正在生成…（Ns）」反馈，直到首个内容增量/工具卡片到达
		run.thinking = this.createThinkingEl(run);
		this.scrollToBottom();

		// 本轮出错时的提示（finally 里整刷消息后补回错误条）
		let runError = "";
		try {
			// 会话指令拼到 system prompt 末尾（codex 后端并入提示词前缀）
			const systemPrompt =
				this.plugin.settings.systemPrompt + (session.instruction ? `\n\n会话指令：${session.instruction}` : "");
			const stopReason = await runBackend({
				app: this.app,
				settings: this.plugin.settings,
				provider,
				session,
				systemPrompt,
				signal: run.controller.signal,
				requestApproval: (call) => this.requestApproval(call, run),
				vaultRoot: this.vaultRoot(),
				callbacks: {
					// 多轮工具循环：上一轮气泡还开着才定稿；本轮尚无内容时保持「正在生成」指示，不提前建空气泡
					onRoundStart: () => {
						if (run.bubbleEl) this.finalizeAssistantBubble(run);
					},
					onTextDelta: (d) => this.appendDelta(run, d),
					onToolStart: (c) => this.onToolStart(run, c),
					onToolResult: (c, r, ok) => this.onToolResult(run, c, r, ok),
				},
			});
			if (stopReason === "max_rounds") {
				const maxRounds = this.plugin.settings.maxAgentRounds > 0 ? this.plugin.settings.maxAgentRounds : MAX_AGENT_ROUNDS;
				new Notice(`已达到最大工具轮次（${maxRounds} 轮），本轮对话停止`);
			}
			this.finalizeAssistantBubble(run);
		} catch (e) {
			this.finalizeAssistantBubble(run, run.controller.signal.aborted);
			if (!run.controller.signal.aborted) {
				const msg = e instanceof ApiError ? e.message : `请求出错：${(e as Error)?.message ?? e}`;
				runError = msg;
				new Notice(msg);
			}
		} finally {
			this.runs.delete(run.sessionId);
			this.clearThinking(run);
			if (run.renderTimer !== null) {
				window.clearTimeout(run.renderTimer);
				run.renderTimer = null;
			}
			this.refreshSendButton();
			this.refreshToolbar(); // 没有其他运行在跑时会重新启用 provider/model 下拉
			session.updatedAt = Date.now();
			await store.save();
			// 结束后整刷一次（仅当前会话）：最终气泡从 session.messages 重建，带上复制按钮等操作
			if (this.plugin.sessionStore.activeId === run.sessionId) {
				this.renderAllMessages();
				if (runError) this.messagesEl.createDiv({ cls: "alldian-error", text: runError });
			}
			this.renderTabs();
			this.scrollToBottom();
		}
	}

	// ---------- 流式气泡（按运行隔离；仅当前会话挂 DOM，后台会话只累积文本） ----------

	/** 运行对应的会话是否为当前正在看的会话 */
	private isRunVisible(run: SessionRun): boolean {
		return this.plugin.sessionStore.activeId === run.sessionId;
	}

	private startAssistantBubble(run: SessionRun): void {
		this.clearThinking(run);
		// 上一轮的气泡若还开着，先定稿（保持文本与工具卡片的先后顺序）
		if (run.bubbleEl) this.finalizeAssistantBubble(run);
		if (!this.isRunVisible(run)) return;
		const wrap = this.messagesEl.createDiv({ cls: "alldian-msg alldian-msg-assistant" });
		run.bubbleWrap = wrap;
		run.bubbleEl = wrap.createDiv({ cls: "alldian-msg-content markdown-rendered" });
		run.streamingText = "";
		this.scrollToBottom();
	}

	private appendDelta(run: SessionRun, d: string): void {
		this.clearThinking(run);
		if (!run.bubbleEl && this.isRunVisible(run)) this.startAssistantBubble(run);
		run.streamingText += d;
		if (this.isRunVisible(run)) {
			this.scheduleStreamRender(run);
			this.scrollToBottom();
		}
	}

	/** 流式期间节流重渲染 Markdown，避免每个 chunk 都全量渲染 */
	private scheduleStreamRender(run: SessionRun): void {
		if (run.renderTimer !== null) return;
		run.renderTimer = window.setTimeout(() => {
			run.renderTimer = null;
			void this.renderStreamingMarkdown(run);
		}, STREAM_RENDER_INTERVAL);
	}

	private async renderStreamingMarkdown(run: SessionRun): Promise<void> {
		const el = run.bubbleEl;
		if (!el || !this.isRunVisible(run)) return;
		// 渲染到屏外元素再整体替换；落地前比对递增计数，过期的渲染结果直接丢弃
		const gen = ++run.renderGen;
		const text = run.streamingText;
		const off = document.createElement("div");
		await MarkdownRenderer.render(this.app, text, off, "", this);
		if (gen !== run.renderGen || run.bubbleEl !== el || !this.isRunVisible(run)) return;
		el.empty();
		el.append(...Array.from(off.childNodes));
	}

	/** 定稿当前流式气泡：完整渲染一次 Markdown；空气泡直接移除 */
	private finalizeAssistantBubble(run: SessionRun, interrupted = false): void {
		this.clearThinking(run);
		if (run.renderTimer !== null) {
			window.clearTimeout(run.renderTimer);
			run.renderTimer = null;
		}
		// 让仍在进行的流式渲染失效（其目标气泡即将被定稿内容覆盖）
		run.renderGen++;
		const wrap = run.bubbleWrap;
		const el = run.bubbleEl;
		const text = run.streamingText;
		run.bubbleWrap = null;
		run.bubbleEl = null;
		run.streamingText = "";
		if (!wrap || !el || !this.isRunVisible(run)) return;
		if (!text.trim()) {
			wrap.remove();
			return;
		}
		el.empty();
		void MarkdownRenderer.render(this.app, text, el, "", this).then(() => {
			if (interrupted && el.isConnected) el.createDiv({ cls: "alldian-msg-interrupted", text: "（已停止）" });
			this.scrollToBottom();
		});
	}

	// ---------- 工具调用 ----------

	private onToolStart(run: SessionRun, call: ToolCall): void {
		this.clearThinking(run);
		// 工具卡片出现在已生成文本之后：先定稿当前气泡
		if (run.bubbleEl) this.finalizeAssistantBubble(run);
		if (!this.isRunVisible(run)) return; // 后台会话的工具结果由后端写入消息，切回时渲染
		const statusEl = createToolCard(this.messagesEl, call);
		run.toolStatusEls.set(call.id, statusEl);
		this.scrollToBottom();
	}

	private onToolResult(run: SessionRun, call: ToolCall, result: string, approved: boolean): void {
		const el = run.toolStatusEls.get(call.id);
		if (el) fillToolResult(el, result, approved);
		if (this.isRunVisible(run)) this.scrollToBottom();
	}

	// ---------- 恢复 CLI 历史会话 ----------

	/** 扫描本机 Codex 在本 vault 的历史会话，选中后绑定到新会话（下条消息从该会话续聊） */
	private openCliHistory(): void {
		const provider = this.plugin.getActiveProvider();
		if (!provider || (provider.type ?? "openai") === "openai") return;
		const items = listCodexSessions(this.vaultRoot());
		if (items.length === 0) {
			new Notice("未找到该 CLI 在本 vault 的历史会话");
			return;
		}
		new CliHistoryModal(this.app, items, (item) => {
			const s = this.plugin.sessionStore.createSession();
			s.title = item.preview.replace(/\s+/g, " ").trim().slice(0, 18) || "恢复的会话";
			s.cliSessions = { [provider.id]: item.id };
			void this.plugin.sessionStore.save();
			this.enforceSessionCap();
			this.renderTabs();
			this.renderAllMessages();
			this.refreshSendButton();
			new Notice("已绑定历史会话，发送消息将从该会话继续");
		}).open();
	}

	/** 写类工具审批弹窗；生成被停止时自动按「拒绝」关闭 */
	private requestApproval(call: ToolCall, run: SessionRun): Promise<boolean> {
		const modal = new ConfirmModal(this.app, `AI 请求执行写操作：${call.name}`, (el) => {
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
		});
		// 停止生成时弹窗自动按「拒绝」关闭（ConfirmModal 直接关闭即视为拒绝）
		const onAbort = () => modal.close();
		run.controller.signal.addEventListener("abort", onAbort, { once: true });
		return modal.openAndWait().finally(() => run.controller.signal.removeEventListener("abort", onAbort));
	}
}

/** CLI 历史会话选择弹窗：时间 + 首条用户消息预览，点击绑定 */
class CliHistoryModal extends Modal {
	constructor(app: App, private items: CliHistoryItem[], private onPick: (item: CliHistoryItem) => void) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.addClass("alldian-history-modal");
		contentEl.createEl("h3", { text: "恢复 CLI 历史会话" });
		contentEl.createEl("p", {
			text: "以下是本机 CLI 在当前 vault 目录下跑过的会话（按时间倒序）。选中后新建一个标签页与其绑定，发送消息即从该会话继续。",
			cls: "setting-item-description",
		});
		const list = contentEl.createDiv({ cls: "alldian-history-list" });
		for (const item of this.items) {
			const row = list.createDiv({ cls: "alldian-history-item" });
			row.createSpan({ text: this.formatTime(item.mtime), cls: "alldian-history-time" });
			row.createSpan({ text: item.preview, cls: "alldian-history-preview" });
			row.onclick = () => {
				this.close();
				this.onPick(item);
			};
		}
	}

	private formatTime(mtime: number): string {
		const d = new Date(mtime);
		const pad = (n: number) => String(n).padStart(2, "0");
		return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

/** 模型下拉「自定义…」：手动输入模型名的小弹窗 */
class CustomModelModal extends Modal {
	private value: string;

	constructor(app: App, current: string, private onSubmit: (model: string) => void) {
		super(app);
		this.value = current;
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.createEl("h3", { text: "自定义模型" });
		new Setting(contentEl).setName("模型名").addText((t) => {
			t.setPlaceholder("如 k3 / deepseek-chat").setValue(this.value).onChange((v) => {
				this.value = v;
			});
			t.inputEl.addEventListener("keydown", (e) => {
				if (e.key === "Enter" && !e.isComposing) {
					e.preventDefault();
					this.submit();
				}
			});
			window.setTimeout(() => t.inputEl.focus(), 0);
		});
		new Setting(contentEl)
			.addButton((b) =>
				b
					.setButtonText("确定")
					.setCta()
					.onClick(() => this.submit())
			)
			.addButton((b) => b.setButtonText("取消").onClick(() => this.close()));
	}

	private submit(): void {
		const model = this.value.trim();
		if (!model) {
			new Notice("模型名不能为空");
			return;
		}
		this.close();
		this.onSubmit(model);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
