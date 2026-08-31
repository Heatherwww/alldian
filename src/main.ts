/**
 * Alldian 插件入口：注册聊天视图、ribbon 图标、命令（含 Inline Edit 热键）、设置页。
 */
import { Editor, Notice, Plugin, WorkspaceLeaf } from "obsidian";
import { AlldianSettingTab, AlldianSettings, DEFAULT_SETTINGS } from "./settings";
import { SessionStore } from "./sessions/store";
import { ChatView, VIEW_TYPE_ALLDIAN_CHAT } from "./ui/ChatView";
import { InlineEditModal } from "./ui/InlineEditModal";
import { ProviderConfig } from "./providers/types";

export default class AlldianPlugin extends Plugin {
	settings: AlldianSettings = Object.assign({}, DEFAULT_SETTINGS);
	sessionStore: SessionStore = new SessionStore(this);

	async onload(): Promise<void> {
		// 加载持久化数据（设置 + 会话历史），data.json 不存在时拿到 null
		const data = await this.loadData();
		this.settings = Object.assign({}, DEFAULT_SETTINGS, data?.settings);
		// 避免与 DEFAULT_SETTINGS 共享数组引用
		this.settings.providers = [...(this.settings.providers ?? [])];
		this.sessionStore.loadFromData(data);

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

	/** 设置与会话统一落盘到 data.json */
	async persistData(): Promise<void> {
		await this.saveData({
			settings: this.settings,
			sessions: this.sessionStore.sessions,
			activeSessionId: this.sessionStore.activeId,
		});
	}
}
