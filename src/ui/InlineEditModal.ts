/**
 * Inline Edit：对编辑器选区发起改写。
 * 流程：输入指令 → 流式生成 → 词级 diff 对照视图 → 接受（替换选区）/ 取消。
 * provider 为 CLI 类型时用 CLI 的非交互模式做一次性纯文本生成（禁工具），不流式。
 */
import { App, Editor, EditorPosition, FileSystemAdapter, Modal, Notice } from "obsidian";
import type AlldianPlugin from "../main";
import { ApiError, streamChatCompletion } from "../providers/openaiCompat";
import { generateTextOnce } from "../backends/backend";
import { computeWordDiff } from "../agent/wordDiff";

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

	/** 渲染词级 diff 对照视图：删除红色删除线、新增绿色高亮，同一段内行内展示 */
	private renderDiff(): void {
		this.diffEl.empty();
		for (const t of computeWordDiff(this.original, this.generated)) {
			this.diffEl.createSpan({
				text: t.text,
				cls: t.type === "same" ? undefined : `alldian-diff-${t.type}-inline`,
			});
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
		const providerType = provider?.type ?? "openai";
		if (!provider || (providerType === "openai" && (!provider.baseUrl || !provider.apiKey || !provider.model))) {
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
			if (providerType === "openai") {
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
			} else {
				// CLI 后端：非交互一次性生成（禁工具），完成后整体进 diff 视图
				const adapter = this.app.vault.adapter;
				const vaultRoot = adapter instanceof FileSystemAdapter ? adapter.getBasePath() : "";
				if (!vaultRoot) {
					new Notice("CLI 后端需要文件系统形式的本地 vault");
					return;
				}
				this.generated = await generateTextOnce(provider, prompt, vaultRoot, this.abort.signal);
			}
			this.statusEl.setText("生成完成：绿色为新增内容，红色删除线为删除内容。可接受、修改指令后重新生成，或取消。");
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

	/** 接受：用生成文本替换原选区（替换前校验选区内容未变，防止覆盖用户后来的编辑） */
	private accept(): void {
		if (!this.generated.trim()) return;
		if (this.editor.getRange(this.from, this.to) !== this.original) {
			new Notice("选区内容已变化，为避免误覆盖请重新选中后再生成");
			return;
		}
		this.editor.replaceRange(this.generated.trimEnd(), this.from, this.to);
		this.close();
	}

	onClose(): void {
		this.abort?.abort();
		this.contentEl.empty();
	}
}
