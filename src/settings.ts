/**
 * 设置页 + 设置数据模型。
 * 支持多个 OpenAI 兼容 provider 配置（增删改、单选激活项），
 * 以及全局参数：温度、max tokens、系统提示词、工具审批模式。
 */
import { App, Notice, PluginSettingTab, Setting } from "obsidian";
import type AlldianPlugin from "./main";
import { ProviderConfig } from "./providers/types";
import { ApiError, fetchModelIds } from "./providers/openaiCompat";

/** 工具审批模式：每次询问 / 自动批准 */
export type ApprovalMode = "ask" | "auto";

export interface AlldianSettings {
	providers: ProviderConfig[];
	activeProviderId: string;
	temperature: number;
	/** max_tokens，0 表示不限制 */
	maxTokens: number;
	systemPrompt: string;
	approvalMode: ApprovalMode;
}

export const DEFAULT_SYSTEM_PROMPT =
	"你是 Alldian，一个嵌入 Obsidian 的 AI 助手。" +
	"你可以使用提供的工具读取、搜索、创建和修改用户笔记库中的文件。" +
	"调用工具修改文件前，先简要说明你要做什么。除非用户另有要求，请用中文回答。";

export const DEFAULT_SETTINGS: AlldianSettings = {
	providers: [],
	activeProviderId: "",
	temperature: 0.7,
	maxTokens: 4096,
	systemPrompt: DEFAULT_SYSTEM_PROMPT,
	approvalMode: "ask",
};

export class AlldianSettingTab extends PluginSettingTab {
	/** 各 provider 最近一次拉取到的模型列表（瞬态，不持久化） */
	private modelOptions: Record<string, string[]> = {};

	constructor(app: App, private plugin: AlldianPlugin) {
		super(app, plugin);
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();
		containerEl.createEl("h2", { text: "Alldian 设置" });

		const settings = this.plugin.settings;

		// ---------- 服务商列表 ----------
		containerEl.createEl("h3", { text: "服务商（Provider）" });
		if (settings.providers.length === 0) {
			containerEl.createEl("p", {
				text: "还没有服务商配置。点击下方「添加服务商」，填入任意 OpenAI 兼容服务的 baseURL / API Key / 模型即可。",
				cls: "setting-item-description",
			});
		}
		settings.providers.forEach((p, idx) => this.renderProvider(containerEl, p, idx));

		new Setting(containerEl)
			.setName("添加服务商")
			.setDesc("新增一个 OpenAI 兼容服务，如 DeepSeek / Kimi / GLM / OpenRouter 等")
			.addButton((b) =>
				b
					.setButtonText("添加")
					.setCta()
					.onClick(async () => {
						const np: ProviderConfig = {
							id: `p-${Date.now()}`,
							name: "新服务商",
							baseUrl: "",
							apiKey: "",
							model: "",
						};
						settings.providers.push(np);
						if (!settings.activeProviderId) settings.activeProviderId = np.id;
						await this.plugin.persistData();
						this.display();
					})
			);

		// 激活项（单选）
		if (settings.providers.length > 0) {
			new Setting(containerEl)
				.setName("当前使用的服务商")
				.setDesc("聊天与 Inline Edit 都使用该配置")
				.addDropdown((d) => {
					for (const p of settings.providers) {
						d.addOption(p.id, p.name || "(未命名)");
					}
					d.setValue(settings.activeProviderId || settings.providers[0].id);
					d.onChange(async (v) => {
						settings.activeProviderId = v;
						await this.plugin.persistData();
					});
				});
		}

		// ---------- 全局生成参数 ----------
		containerEl.createEl("h3", { text: "生成参数" });

		const tempSetting = new Setting(containerEl).setName("温度（temperature）");
		tempSetting.setDesc(`当前：${settings.temperature}`);
		tempSetting.addSlider((s) =>
			s
				.setLimits(0, 2, 0.1)
				.setValue(settings.temperature)
				.onChange(async (v) => {
					settings.temperature = v;
					tempSetting.setDesc(`当前：${v}`);
					await this.plugin.persistData();
				})
		);

		new Setting(containerEl)
			.setName("最大输出 tokens")
			.setDesc("max_tokens，填 0 表示不限制")
			.addText((t) =>
				t.setPlaceholder("4096").setValue(String(settings.maxTokens)).onChange(async (v) => {
					const n = parseInt(v, 10);
					if (!Number.isNaN(n) && n >= 0) {
						settings.maxTokens = n;
						await this.plugin.persistData();
					}
				})
			);

		new Setting(containerEl)
			.setName("系统提示词")
			.setDesc("每次对话都会作为 system 消息发送")
			.addTextArea((a) => {
				a.setValue(settings.systemPrompt).onChange(async (v) => {
					settings.systemPrompt = v;
					await this.plugin.persistData();
				});
				a.inputEl.rows = 5;
				a.inputEl.addClass("alldian-settings-wide");
			});

		new Setting(containerEl)
			.setName("工具审批模式")
			.setDesc("写文件 / 改文件等写类工具的执行方式")
			.addDropdown((d) =>
				d
					.addOption("ask", "每次询问")
					.addOption("auto", "自动批准")
					.setValue(settings.approvalMode)
					.onChange(async (v) => {
						settings.approvalMode = v as ApprovalMode;
						await this.plugin.persistData();
					})
			);
	}

	/** 渲染单个 provider 的编辑区块 */
	private renderProvider(containerEl: HTMLElement, p: ProviderConfig, idx: number): void {
		const box = containerEl.createDiv({ cls: "alldian-provider-box" });
		const header = new Setting(box).setName(p.name || `服务商 ${idx + 1}`).addButton((b) =>
			b
				.setButtonText("删除")
				.setWarning()
				.onClick(async () => {
					const providers = this.plugin.settings.providers;
					providers.splice(providers.indexOf(p), 1);
					if (this.plugin.settings.activeProviderId === p.id) {
						this.plugin.settings.activeProviderId = providers[0]?.id ?? "";
					}
					await this.plugin.persistData();
					this.display();
				})
		);
		header.settingEl.addClass("alldian-provider-header");

		new Setting(box).setName("名称").addText((t) =>
			t.setPlaceholder("DeepSeek").setValue(p.name).onChange(async (v) => {
				p.name = v;
				header.setName(v || `服务商 ${idx + 1}`);
				await this.plugin.persistData();
			})
		);
		new Setting(box)
			.setName("Base URL")
			.setDesc("OpenAI 兼容接口根地址，如 https://api.deepseek.com/v1")
			.addText((t) =>
				t.setPlaceholder("https://api.example.com/v1").setValue(p.baseUrl).onChange(async (v) => {
					p.baseUrl = v.trim();
					await this.plugin.persistData();
				})
			);
		new Setting(box).setName("API Key").addText((t) => {
			t.setPlaceholder("sk-...").setValue(p.apiKey).onChange(async (v) => {
				p.apiKey = v.trim();
				await this.plugin.persistData();
			});
			t.inputEl.type = "password";
		});
		const modelSetting = new Setting(box).setName("模型");
		modelSetting.setDesc("可直接填写模型名，或从服务拉取当前可用列表后下拉选择");
		modelSetting.addText((t) =>
			t.setPlaceholder("如 deepseek-chat").setValue(p.model).onChange(async (v) => {
				p.model = v.trim();
				await this.plugin.persistData();
			})
		);
		modelSetting.addButton((b) =>
			b.setButtonText("拉取列表").onClick(async () => {
				if (!p.baseUrl) {
					new Notice("请先填写 Base URL");
					return;
				}
				b.setButtonText("拉取中…").setDisabled(true);
				try {
					const ids = await fetchModelIds(p.baseUrl, p.apiKey);
					this.modelOptions[p.id] = ids;
					new Notice(`拉取成功，共 ${ids.length} 个模型`);
					this.display();
				} catch (e) {
					new Notice(e instanceof ApiError ? e.message : `拉取失败：${e}`);
				} finally {
					b.setButtonText("拉取列表").setDisabled(false);
				}
			})
		);
		const options = this.modelOptions[p.id];
		if (options && options.length > 0) {
			modelSetting.addDropdown((d) => {
				d.addOption("", "选择模型…");
				for (const id of options) d.addOption(id, id);
				d.setValue(options.includes(p.model) ? p.model : "");
				d.onChange(async (v) => {
					if (!v) return;
					p.model = v;
					await this.plugin.persistData();
					this.display();
				});
			});
		}
	}
}
