/**
 * Alldian 插件入口：注册聊天视图、ribbon 图标、命令（含 Inline Edit 热键）、设置页。
 * 持有一个 Events 总线：persistData 时广播 "alldian:settings-changed"，
 * ChatView 听后刷新工具条（provider/model 下拉 + YOLO 开关），保持与设置页同步。
 */
import { Editor, Events, Notice, Plugin, WorkspaceLeaf } from "obsidian";
import { AlldianSettingTab, AlldianSettings, DEFAULT_SETTINGS } from "./settings";
import { SessionStore } from "./sessions/store";
import { ChatView, VIEW_TYPE_ALLDIAN_CHAT } from "./ui/ChatView";
import { InlineEditModal } from "./ui/InlineEditModal";
import { ProviderConfig } from "./providers/types";

export default class AlldianPlugin extends Plugin {
	settings: AlldianSettings = Object.assign({}, DEFAULT_SETTINGS);
	sessionStore: SessionStore = new SessionStore(this);
	/** 设置/数据变更事件总线（persistData 时触发 alldian:settings-changed） */
	events: Events = new Events();

	async onload(): Promise<void> {
		// 加载持久化数据（设置 + 会话历史），data.json 不存在时拿到 null
		const data = await this.loadData();
		this.settings = Object.assign({}, DEFAULT_SETTINGS, data?.settings);
		// 避免与 DEFAULT_SETTINGS 共享数组引用
		this.settings.providers = [...(this.settings.providers ?? [])];
		// 迁移：早期版本的 provider 没有 type 字段，一律视为 openai
		let migrated = false;
		for (const p of this.settings.providers) {
			if (!p.type) {
				p.type = "openai";
				migrated = true;
			}
		}
		this.sessionStore.loadFromData(data);
		// 注意必须在 loadFromData 之后 persist，否则会用空会话列表覆盖 data.json
		if (migrated) await this.persistData();

		// 侧边栏聊天视图
		this.registerView(VIEW_TYPE_ALLDIAN_CHAT, (leaf) => new ChatView(leaf, this));

		this.addRibbonIcon("bot", "打开 Alldian 聊天", () => {
			void this.activateChatView();
		});

		this.addCommand({
			id: "open-chat-view",
			name: "打开聊天侧边栏",
			callback: () => {
				void this.activateChatView();
			},
		});

		// Inline Edit：改写当前选区（默认热键 Ctrl/Cmd+Shift+E，可在快捷键设置里改）
		this.addCommand({
			id: "inline-edit",
			name: "Inline Edit：改写选中文本",
			hotkeys: [{ modifiers: ["Mod", "Shift"], key: "e" }],
			editorCallback: (editor: Editor) => {
				const selection = editor.getSelection();
				if (!selection) {
					new Notice("请先选中要改写的文本");
					return;
				}
				new InlineEditModal(
					this.app,
					this,
					editor,
					editor.getCursor("from"),
					editor.getCursor("to"),
					selection
				).open();
			},
		});

		// 选中提问：把选区作为引用块填入聊天输入框（默认热键 Ctrl/Cmd+Shift+L，可改）
		this.addCommand({
			id: "send-selection-to-chat",
			name: "将选中内容发送到聊天",
			hotkeys: [{ modifiers: ["Mod", "Shift"], key: "l" }],
			editorCallback: (editor: Editor) => {
				const selection = editor.getSelection();
				if (!selection) {
					new Notice("请先选中要提问的内容");
					return;
				}
				void this.sendSelectionToChat(selection);
			},
		});

		// 编辑器右键菜单入口（仅在有选区时出现）
		this.registerEvent(
			this.app.workspace.on("editor-menu", (menu, editor) => {
				const selection = editor.getSelection();
				if (!selection) return;
				menu.addItem((item) =>
					item
						.setTitle("Alldian：将选中内容发送到聊天")
						.setIcon("bot")
						.onClick(() => void this.sendSelectionToChat(selection))
				);
			})
		);

		this.addSettingTab(new AlldianSettingTab(this.app, this));
	}

	/** 当前激活的 provider；未显式选择时回退到第一个 */
	getActiveProvider(): ProviderConfig | undefined {
		const s = this.settings;
		return s.providers.find((p) => p.id === s.activeProviderId) ?? s.providers[0];
	}

	/** 打开（或聚焦到）右侧边栏的聊天视图 */
	async activateChatView(): Promise<void> {
		const { workspace } = this.app;
		let leaf: WorkspaceLeaf | null = workspace.getLeavesOfType(VIEW_TYPE_ALLDIAN_CHAT)[0] ?? null;
		if (!leaf) {
			leaf = workspace.getRightLeaf(false);
			if (leaf) {
				await leaf.setViewState({ type: VIEW_TYPE_ALLDIAN_CHAT, active: true });
			}
		}
		if (leaf) workspace.revealLeaf(leaf);
	}

	/** 选中提问：打开/聚焦聊天侧边栏，把选区以引用块预填进输入框 */
	async sendSelectionToChat(selection: string): Promise<void> {
		await this.activateChatView();
		const view = this.app.workspace.getLeavesOfType(VIEW_TYPE_ALLDIAN_CHAT)[0]?.view;
		if (view instanceof ChatView) {
			view.prefillQuote(selection);
		}
	}

	/** 设置与会话统一落盘到 data.json，并广播变更事件（ChatView 工具条同步） */
	async persistData(): Promise<void> {
		await this.saveData({
			settings: this.settings,
			sessions: this.sessionStore.sessions,
			activeSessionId: this.sessionStore.activeId,
			nextSessionSeq: this.sessionStore.nextSeq,
		});
		this.events.trigger("alldian:settings-changed");
	}
}
