/**
 * Inline Edit：对编辑器选区发起改写。
 * 流程：输入指令 → 流式生成 → 简单行级 diff 对照视图 → 接受（替换选区）/ 取消。
 */
import { App, Editor, EditorPosition, Modal, Notice } from "obsidian";
import type AlldianPlugin from "../main";
import { ApiError, streamChatCompletion } from "../providers/openaiCompat";

interface DiffLine {
	type: "same" | "add" | "del";
	text: string;
}

/**
 * 简单行级 diff：对行序列做 LCS。
 * 行数乘积过大（超长选区）时退化为「整段删除 + 整段新增」展示。
 */
export function computeLineDiff(oldText: string, newText: string): DiffLine[] {
	const a = oldText.split("\n");
	const b = newText.split("\n");
	if (a.length * b.length > 250_000) {
		return [
			...a.map((t) => ({ type: "del" as const, text: t })),
			...b.map((t) => ({ type: "add" as const, text: t })),
		];
	}
	// dp[i][j] = a[i..] 与 b[j..] 的最长公共子序列长度
	const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
	for (let i = a.length - 1; i >= 0; i--) {
		for (let j = b.length - 1; j >= 0; j--) {
			dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
		}
	}
	const out: DiffLine[] = [];
	let i = 0;
	let j = 0;
	while (i < a.length && j < b.length) {
		if (a[i] === b[j]) {
			out.push({ type: "same", text: a[i] });
			i++;
			j++;
		} else if (dp[i + 1][j] >= dp[i][j + 1]) {
			out.push({ type: "del", text: a[i] });
			i++;
		} else {
			out.push({ type: "add", text: b[j] });
			j++;
		}
	}
	while (i < a.length) out.push({ type: "del", text: a[i++] });
	while (j < b.length) out.push({ type: "add", text: b[j++] });
	return out;
}

export class InlineEditModal extends Modal {
	private instructionEl!: HTMLTextAreaElement;
	private diffEl!: HTMLElement;
	private generateBtn!: HTMLButtonElement;
	private acceptBtn!: HTMLButtonElement;
	private statusEl!: HTMLElement;
	private generated = "";
	private abort: AbortController | null = null;
	private diffTimer: number | null = null;

	constructor(
		app: App,
		private plugin: AlldianPlugin,
		private editor: Editor,
		private from: EditorPosition,
		private to: EditorPosition,
		private original: string
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.addClass("alldian-inline-modal");
		contentEl.createEl("h3", { text: "Inline Edit：改写选中文本" });

		contentEl.createEl("label", { text: "改写指令（Enter 生成，Shift+Enter 换行）" });
		this.instructionEl = contentEl.createEl("textarea", {
			cls: "alldian-inline-instruction",
			attr: { rows: "3", placeholder: "例如：改成更正式的语气 / 翻译成英文 / 精简成三句话" },
		});
		this.instructionEl.addEventListener("keydown", (e) => {
			if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
				e.preventDefault();
				if (!this.generateBtn.disabled) void this.generate();
			}
		});

		const btnRow = contentEl.createDiv({ cls: "alldian-inline-btns" });
		this.generateBtn = btnRow.createEl("button", { text: "生成", cls: "mod-cta" });
		this.acceptBtn = btnRow.createEl("button", { text: "接受（替换选区）" });
		const cancelBtn = btnRow.createEl("button", { text: "取消" });
		this.acceptBtn.disabled = true;
		this.generateBtn.onclick = () => void this.generate();
		this.acceptBtn.onclick = () => this.accept();
		cancelBtn.onclick = () => this.close();

		this.statusEl = contentEl.createDiv({ cls: "alldian-inline-status", text: "原始选区如下，生成后此处显示新旧对照" });
		this.diffEl = contentEl.createDiv({ cls: "alldian-diff" });
		this.renderDiff();
		this.instructionEl.focus();
	}

	/** 渲染行级 diff 对照视图 */
	private renderDiff(): void {
		this.diffEl.empty();
		for (const l of computeLineDiff(this.original, this.generated)) {
			const row = this.diffEl.createDiv({ cls: `alldian-diff-line alldian-diff-${l.type}` });
			row.createSpan({
				text: l.type === "add" ? "+ " : l.type === "del" ? "- " : "  ",
				cls: "alldian-diff-sign",
			});
			row.createSpan({ text: l.text || " " });
		}
	}

	private renderDiffThrottled(): void {
		if (this.diffTimer !== null) return;
		this.diffTimer = window.setTimeout(() => {
			this.diffTimer = null;
			this.renderDiff();
			this.diffEl.scrollTop = this.diffEl.scrollHeight;
		}, 150);
	}

	private async generate(): Promise<void> {
		const instruction = this.instructionEl.value.trim();
		if (!instruction) {
			new Notice("请先输入改写指令");
			return;
		}
		const provider = this.plugin.getActiveProvider();
		if (!provider || !provider.baseUrl || !provider.apiKey || !provider.model) {
			new Notice("请先在设置中完成服务商配置（baseURL / API Key / 模型）");
			return;
		}

		this.abort = new AbortController();
		this.generateBtn.disabled = true;
		this.acceptBtn.disabled = true;
		this.statusEl.setText("生成中…");
		this.generated = "";
		this.renderDiff();

		const prompt =
			"你是一名写作助手。请按照用户的指令改写给定文本，" +
			"只输出改写后的文本本身，不要输出解释、前言，也不要用代码块包裹。\n\n" +
			`【指令】\n${instruction}\n\n【原文】\n${this.original}`;

		try {
			await streamChatCompletion({
				provider,
				messages: [{ role: "user", content: prompt }],
				temperature: this.plugin.settings.temperature,
				maxTokens: this.plugin.settings.maxTokens,
				signal: this.abort.signal,
				onChunk: (c) => {
					if (c.textDelta) {
						this.generated += c.textDelta;
						this.renderDiffThrottled();
					}
				},
			});
			this.statusEl.setText("生成完成：绿色为新增行，红色为删除行。可接受、修改指令后重新生成，或取消。");
		} catch (e) {
			if (this.abort.signal.aborted) {
				this.statusEl.setText("已停止。");
			} else {
				const msg = e instanceof ApiError ? e.message : `请求出错：${(e as Error)?.message ?? e}`;
				this.statusEl.setText(msg);
				new Notice(msg);
			}
		} finally {
			this.generateBtn.disabled = false;
			this.acceptBtn.disabled = this.generated.trim().length === 0;
			this.abort = null;
			if (this.diffTimer !== null) {
				window.clearTimeout(this.diffTimer);
				this.diffTimer = null;
			}
			this.renderDiff();
		}
	}

	/** 接受：用生成文本替换原选区 */
	private accept(): void {
		if (!this.generated.trim()) return;
		this.editor.replaceRange(this.generated.trimEnd(), this.from, this.to);
		this.close();
	}

	onClose(): void {
		this.abort?.abort();
		this.contentEl.empty();
	}
}
