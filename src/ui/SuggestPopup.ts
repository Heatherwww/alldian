/**
 * 输入框上方的自动补全弹层，@ 文件引用与 / 提示词模板共用。
 * 支持键盘上下选择、Enter/Tab 确认、Esc 关闭，鼠标 hover/点击。
 */

export interface SuggestItem {
	/** 主标题（文件名 / 模板名） */
	label: string;
	/** 右侧提示（路径 / 内容预览） */
	hint?: string;
	/** 选中后回传给调用方的数据 */
	payload: unknown;
}

export class SuggestPopup {
	private el: HTMLElement | null = null;
	private items: SuggestItem[] = [];
	private selected = 0;
	private onPick: ((item: SuggestItem) => void) | null = null;

	constructor(private container: HTMLElement) {}

	get isOpen(): boolean {
		return this.el !== null;
	}

	show(items: SuggestItem[], onPick: (item: SuggestItem) => void): void {
		this.hide();
		if (items.length === 0) return;
		this.items = items;
		this.selected = 0;
		this.onPick = onPick;
		this.el = this.container.createDiv({ cls: "alldian-suggest" });
		this.renderList();
	}

	private renderList(): void {
		if (!this.el) return;
		this.el.empty();
		this.items.forEach((item, i) => {
			const row = this.el!.createDiv({
				cls: "alldian-suggest-item" + (i === this.selected ? " is-selected" : ""),
			});
			row.createSpan({ text: item.label, cls: "alldian-suggest-label" });
			if (item.hint) row.createSpan({ text: item.hint, cls: "alldian-suggest-hint" });
			// 用 mousedown 而不是 click，避免输入框 blur 先于 click 触发
			row.addEventListener("mousedown", (e) => {
				e.preventDefault();
				this.pick(i);
			});
			row.addEventListener("mouseenter", () => {
				if (this.selected !== i) {
					this.selected = i;
					this.renderList();
				}
			});
		});
		// 让选中项保持可见
		this.el.children[this.selected]?.scrollIntoView({ block: "nearest" });
	}

	/** 处理键盘事件；返回 true 表示已消费，调用方应 preventDefault */
	handleKey(e: KeyboardEvent): boolean {
		if (!this.isOpen) return false;
		if (e.key === "ArrowDown") {
			this.selected = (this.selected + 1) % this.items.length;
			this.renderList();
			return true;
		}
		if (e.key === "ArrowUp") {
			this.selected = (this.selected - 1 + this.items.length) % this.items.length;
			this.renderList();
			return true;
		}
		if (e.key === "Enter" || e.key === "Tab") {
			this.pick(this.selected);
			return true;
		}
		if (e.key === "Escape") {
			this.hide();
			return true;
		}
		return false;
	}

	private pick(i: number): void {
		const item = this.items[i];
		const cb = this.onPick;
		this.hide();
		if (item && cb) cb(item);
	}

	hide(): void {
		this.el?.remove();
		this.el = null;
		this.items = [];
		this.onPick = null;
	}
}
