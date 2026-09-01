/**
 * 设置页 + 设置数据模型。
 * 支持多个 provider 配置（增删改、单选激活项），类型分两种：
 * OpenAI 兼容接口（baseURL/API Key/模型）、Codex CLI（驱动本机已登录的 CLI）。
 * 全局参数：温度、max tokens、系统提示词、工具审批模式，
 * 对话参数：流式输出、默认携带当前笔记、上下文最大消息数、Agent 最大轮数。
 */
import { App, FileSystemAdapter, Notice, PluginSettingTab, Setting } from "obsidian";
import { existsSync } from "fs";
import type AlldianPlugin from "./main";
import { ProviderConfig, PROVIDER_TYPE_LABELS, ProviderType } from "./providers/types";
import { ApiError, fetchModelIds, testConnection } from "./providers/openaiCompat";
import { CliKind, describeResolved, detectCli, invalidateCliCache, validateCliPath } from "./backends/cliCommon";
import { generateTextOnce } from "./backends/backend";
import { discoverCliModels } from "./backends/cliModels";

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
	/** 流式输出；关闭后所有请求强制走非流式路径 */
	streamingEnabled: boolean;
	/** 发送消息时自动把当前打开的笔记全文作为上下文 */
	attachActiveNote: boolean;
	/** 发送消息时自动携带编辑器当前选区（选中即问，无需热键） */
	attachSelection: boolean;
	/** 发送给模型的历史消息条数上限（system 消息不计入，超出从最早的开始裁剪） */
	maxContextMessages: number;
	/** 一次提问中 agent 工具循环的最大轮数 */
	maxAgentRounds: number;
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
	streamingEnabled: true,
	attachActiveNote: false,
	attachSelection: true,
	maxContextMessages: 50,
	maxAgentRounds: 10,
};

export class AlldianSettingTab extends PluginSettingTab {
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
				text: "还没有服务商配置。点击下方「添加服务商」：选 OpenAI 兼容则填入 baseURL / API Key / 模型；选 Codex CLI 则驱动本机已登录的 CLI（订阅用户无需 API Key）。",
				cls: "setting-item-description",
			});
		}
		settings.providers.forEach((p, idx) => this.renderProvider(containerEl, p, idx));

		// 添加服务商：先选类型再添加
		let newType: ProviderType = "openai";
		new Setting(containerEl)
			.setName("添加服务商")
			.setDesc(
				"OpenAI 兼容 = 填 baseURL + API Key；Codex CLI = 驱动本机已登录的 Codex，订阅用户无需 API Key"
			)
			.addDropdown((d) =>
				d
					.addOption("openai", PROVIDER_TYPE_LABELS.openai)
					.addOption("codex-cli", PROVIDER_TYPE_LABELS["codex-cli"])
					.setValue(newType)
					.onChange((v) => {
						newType = v as ProviderType;
					})
			)
			.addButton((b) =>
				b
					.setButtonText("添加")
					.setCta()
					.onClick(async () => {
						const defaultNames: Record<ProviderType, string> = {
							openai: "新服务商",
							"codex-cli": "Codex CLI",
						};
						const np: ProviderConfig = {
							id: `p-${Date.now()}`,
							name: defaultNames[newType],
							type: newType,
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
	containerEl.createEl("p", {
		text: "部分模型（如 Kimi k3）只允许 temperature=1，遇到 400 报错会自动不带温度重试。",
		cls: "setting-item-description alldian-settings-note",
	});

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

		// ---------- 对话 ----------
		containerEl.createEl("h3", { text: "对话" });

		new Setting(containerEl)
			.setName("流式输出")
			.setDesc("关闭后所有请求强制走非流式路径（兼容性更好，但回复会一次性出现）")
			.addToggle((t) =>
				t.setValue(settings.streamingEnabled).onChange(async (v) => {
					settings.streamingEnabled = v;
					await this.plugin.persistData();
				})
			);

		new Setting(containerEl)
			.setName("默认携带当前笔记")
			.setDesc("开启后发消息时自动把当前打开的笔记全文作为上下文（超过 2 万字符会截断并注明）")
			.addToggle((t) =>
				t.setValue(settings.attachActiveNote).onChange(async (v) => {
					settings.attachActiveNote = v;
					await this.plugin.persistData();
				})
			);

		new Setting(containerEl)
			.setName("发送时携带编辑器选区")
			.setDesc("开启后：在笔记里用鼠标选中内容，选区会自动作为「选区」chip 挂在聊天输入框上方（点聊天框选区消失也不影响），发送时带上，发完自动清除")
			.addToggle((t) =>
				t.setValue(settings.attachSelection).onChange(async (v) => {
					settings.attachSelection = v;
					await this.plugin.persistData();
				})
			);

		new Setting(containerEl)
			.setName("上下文最大消息数")
			.setDesc("发送给模型的历史消息条数上限，超出则从最早的开始裁剪（system 消息不受影响）")
			.addText((t) =>
				t.setPlaceholder("50").setValue(String(settings.maxContextMessages)).onChange(async (v) => {
					const n = parseInt(v, 10);
					if (!Number.isNaN(n) && n >= 1) {
						settings.maxContextMessages = n;
						await this.plugin.persistData();
					}
				})
			);

		new Setting(containerEl)
			.setName("Agent 最大轮数")
			.setDesc("一次提问中「工具调用 → 回灌结果」的最大循环轮数，防止失控")
			.addText((t) =>
				t.setPlaceholder("10").setValue(String(settings.maxAgentRounds)).onChange(async (v) => {
					const n = parseInt(v, 10);
					if (!Number.isNaN(n) && n >= 1) {
						settings.maxAgentRounds = n;
						await this.plugin.persistData();
					}
				})
			);
	}

	/** 渲染单个 provider 的编辑区块（按类型显示不同字段） */
	private renderProvider(containerEl: HTMLElement, p: ProviderConfig, idx: number): void {
		const type: ProviderType = p.type ?? "openai";
		const box = containerEl.createDiv({ cls: "alldian-provider-box" });
		const header = new Setting(box)
			.setName(`${p.name || `服务商 ${idx + 1}`} · ${PROVIDER_TYPE_LABELS[type]}`)
			.addButton((b) =>
				b
					.setButtonText("删除")
					.setWarning()
					.onClick(async () => {
						const providers = this.plugin.settings.providers;
						// 双击/重复点击竞态：已删过的直接返回
						const i = providers.indexOf(p);
						if (i < 0) return;
						providers.splice(i, 1);
						if (this.plugin.settings.activeProviderId === p.id) {
							this.plugin.settings.activeProviderId = providers[0]?.id ?? "";
						}
						await this.plugin.persistData();
						this.display();
					})
			);
		header.settingEl.addClass("alldian-provider-header");

		new Setting(box).setName("名称").addText((t) =>
			t.setPlaceholder(PROVIDER_TYPE_LABELS[type]).setValue(p.name).onChange(async (v) => {
				p.name = v;
				header.setName(`${v || `服务商 ${idx + 1}`} · ${PROVIDER_TYPE_LABELS[type]}`);
				await this.plugin.persistData();
			})
		);

		if (type === "openai") {
			this.renderOpenAiFields(box, p);
		} else {
			this.renderCliFields(box, p, type);
		}
		this.renderTestRow(box, p, type);
	}

	/** 连接测试行：发一条最小请求验证当前配置与模型可用性（两种类型通用） */
	private renderTestRow(box: HTMLElement, p: ProviderConfig, type: ProviderType): void {
		new Setting(box)
			.setName("连接测试")
			.setDesc("用当前配置发一条最小请求，确认模型真的可用")
			.addButton((b) =>
				b.setButtonText("测试").onClick(async () => {
					b.setButtonText("测试中…").setDisabled(true);
					try {
						if (type === "openai") {
							if (!p.baseUrl || !p.apiKey || !p.model) {
								new Notice("请先填齐 Base URL / API Key / 模型");
								return;
							}
							const reply = await testConnection(p);
							new Notice(`连接成功，模型回复：${reply}`);
						} else {
							const adapter = this.app.vault.adapter;
							const root = adapter instanceof FileSystemAdapter ? adapter.getBasePath() : "";
							// CLI 首次调用可能较慢，给 60s 超时
							const ac = new AbortController();
							const timer = window.setTimeout(() => ac.abort(), 60_000);
							try {
								const reply = await generateTextOnce(p, "回复 ok 两个字即可", root, ac.signal);
								new Notice(`连接成功，CLI 回复：${reply.slice(0, 50)}`);
							} finally {
								window.clearTimeout(timer);
							}
						}
					} catch (e) {
						new Notice(e instanceof ApiError ? e.message : `测试失败：${(e as Error)?.message ?? e}`);
					} finally {
						b.setButtonText("测试").setDisabled(false);
					}
				})
			);
	}

	/** openai 类型的字段：Base URL / API Key / 模型（可拉取列表） */
	private renderOpenAiFields(box: HTMLElement, p: ProviderConfig): void {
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
		modelSetting.settingEl.addClass("alldian-model-setting");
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
					// 缓存到 provider 配置并持久化，聊天头部的模型下拉也用这份列表
					p.knownModels = ids;
					await this.plugin.persistData();
					new Notice(`拉取成功，共 ${ids.length} 个模型`);
					this.display();
				} catch (e) {
					new Notice(e instanceof ApiError ? e.message : `拉取失败：${e}`);
				} finally {
					b.setButtonText("拉取列表").setDisabled(false);
				}
			})
		);
		const options = p.knownModels;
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

	/** CLI 类型的字段：CLI 路径（可检测）/ 模型（可选，可发现）/ 额外参数（可选） */
	private renderCliFields(box: HTMLElement, p: ProviderConfig, type: ProviderType): void {
		const kind: CliKind = "codex-cli";
		const cliName = "codex";
		const pathSetting = new Setting(box).setName("CLI 路径");
		pathSetting.setDesc(`留空自动探测（npm 全局安装 / PATH）；也可手动填写 ${cliName} 可执行文件的完整路径`);
		pathSetting.addText((t) =>
			t.setPlaceholder("留空自动探测").setValue(p.cliPath ?? "").onChange(async (v) => {
				p.cliPath = v.trim();
				await this.plugin.persistData();
			})
		);
		pathSetting.addButton((b) =>
			b.setButtonText("检测路径").onClick(async () => {
				// 手填路径已存在但不可执行（目录/.ps1/无扩展名 shim）时先给出具体原因
				const typed = p.cliPath?.trim();
				if (typed && existsSync(typed)) {
					const reason = validateCliPath(typed);
					if (reason) {
						new Notice(reason);
						return;
					}
				}
				// 主动检测时失效缓存，强制重新探测
				invalidateCliCache();
				const r = detectCli(kind, p.cliPath || undefined);
				if (r) {
					p.cliPath = r.command;
					await this.plugin.persistData();
					new Notice(`已检测到：${describeResolved(r)}`);
					this.display();
				} else {
					new Notice(`未找到 ${cliName} CLI，请确认已安装并登录，或手动填写完整路径`);
				}
			})
		);
		const modelSetting = new Setting(box).setName("模型");
		modelSetting.setDesc("可选，留空使用 CLI 的默认模型；点「发现」列出已知可用模型后下拉选择");
		modelSetting.settingEl.addClass("alldian-model-setting");
		modelSetting.addText((t) =>
			t.setPlaceholder("留空用 CLI 默认模型").setValue(p.model).onChange(async (v) => {
				p.model = v.trim();
				await this.plugin.persistData();
			})
		);
		modelSetting.addButton((b) =>
			b.setButtonText("发现").onClick(async () => {
				// codex 从 config.toml 与近期会话记录里找实际用过的模型
				const ids = discoverCliModels(type);
				if (ids.length === 0) {
					new Notice("未发现已知模型，可留空用默认模型或手动填写");
					return;
				}
				p.knownModels = ids;
				await this.plugin.persistData();
				new Notice(`发现 ${ids.length} 个可用模型`);
				this.display();
			})
		);
		if (p.knownModels && p.knownModels.length > 0) {
			modelSetting.addDropdown((d) => {
				d.addOption("", "选择模型…");
				for (const id of p.knownModels!) d.addOption(id, id);
				d.setValue(p.knownModels!.includes(p.model) ? p.model : "");
				d.onChange(async (v) => {
					if (!v) return;
					p.model = v;
					await this.plugin.persistData();
					this.display();
				});
			});
		}
		new Setting(box)
			.setName("额外参数")
			.setDesc("可选，空格分隔，原样追加给 CLI 命令行（不支持带引号的嵌套参数）")
			.addText((t) =>
				t.setPlaceholder("如 --effort high").setValue(p.extraArgs ?? "").onChange(async (v) => {
					p.extraArgs = v.trim();
					await this.plugin.persistData();
				})
			);
	}
}
