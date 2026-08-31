/**
 * 写操作审批弹窗：Promise 化的确认对话框，直接关闭视为拒绝。
 */
import { App, Modal } from "obsidian";

export class ConfirmModal extends Modal {
	private resolve: ((v: boolean) => void) | null = null;
	private decided = false;

	constructor(
		app: App,
		private titleText: string,
		private buildBody: (el: HTMLElement) => void
	) {
		super(app);
	}

	/** 打开弹窗并等待用户选择 */
	openAndWait(): Promise<boolean> {
		return new Promise((resolve) => {
			this.resolve = resolve;
			this.open();
		});
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("alldian-confirm-modal");
		contentEl.createEl("h3", { text: this.titleText });
		const body = contentEl.createDiv({ cls: "alldian-confirm-body" });
		this.buildBody(body);
		const btns = contentEl.createDiv({ cls: "alldian-confirm-btns" });
		const allow = btns.createEl("button", { text: "允许", cls: "mod-cta" });
		const deny = btns.createEl("button", { text: "拒绝" });
		allow.onclick = () => this.finish(true);
		deny.onclick = () => this.finish(false);
	}

	private finish(v: boolean): void {
		this.decided = true;
		this.resolve?.(v);
		this.close();
	}

	onClose(): void {
		// 用户未点按钮直接关闭（Esc / 点遮罩）视为拒绝
		if (!this.decided) this.resolve?.(false);
		this.contentEl.empty();
	}
}
