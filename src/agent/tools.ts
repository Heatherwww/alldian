/**
 * Agent 工具：5 个 vault 工具的 OpenAI tool calling schema + 基于 app.vault 的实现。
 * 写类工具（write_file / edit_file）由 loop 层按审批模式决定是否弹确认。
 */
import { App, TFile, TFolder, normalizePath } from "obsidian";
import { ToolCall } from "../providers/types";

/** 写类工具名单：审批模式为"每次询问"时需要用户确认 */
export const WRITE_TOOLS = new Set(["write_file", "edit_file"]);

/** 读文件字符上限，防止超长笔记撑爆上下文 */
const MAX_READ_CHARS = 50_000;
/** grep 结果条数上限 */
const MAX_SEARCH_RESULTS = 50;
/** 列目录条目上限 */
const MAX_LIST_ENTRIES = 200;

/** OpenAI tool calling 的 tools 定义 */
export const TOOL_SCHEMAS = [
	{
		type: "function",
		function: {
			name: "read_file",
			description: "读取笔记库（vault）中指定文件的全部内容",
			parameters: {
				type: "object",
				properties: {
					path: { type: "string", description: "相对于 vault 根目录的文件路径，如 日记/2026-01-01.md" },
				},
				required: ["path"],
			},
		},
	},
	{
		type: "function",
		function: {
			name: "write_file",
			description: "创建新文件或覆盖已有文件（写操作，可能需要用户批准）",
			parameters: {
				type: "object",
				properties: {
					path: { type: "string", description: "相对于 vault 根目录的文件路径" },
					content: { type: "string", description: "要写入的完整文件内容" },
				},
				required: ["path", "content"],
			},
		},
	},
	{
		type: "function",
		function: {
			name: "edit_file",
			description: "对文件做精确字符串替换：把 old_string 替换为 new_string（写操作，可能需要用户批准）。old_string 必须在文件中唯一出现",
			parameters: {
				type: "object",
				properties: {
					path: { type: "string", description: "相对于 vault 根目录的文件路径" },
					old_string: { type: "string", description: "要被替换的原文（必须与文件内容完全一致，含空白字符，且唯一出现）" },
					new_string: { type: "string", description: "替换后的新文本" },
				},
				required: ["path", "old_string", "new_string"],
			},
		},
	},
	{
		type: "function",
		function: {
			name: "search_files",
			description: "在笔记库所有 Markdown 文件中按内容搜索（不区分大小写的包含匹配），返回 文件路径:行号: 行内容",
			parameters: {
				type: "object",
				properties: {
					query: { type: "string", description: "要搜索的文本" },
					path: { type: "string", description: "可选，限定搜索的文件夹路径（相对 vault 根目录）" },
				},
				required: ["query"],
			},
		},
	},
	{
		type: "function",
		function: {
			name: "list_files",
			description: "列出指定文件夹下的文件与子文件夹；不传 path 则列出整个笔记库",
			parameters: {
				type: "object",
				properties: {
					path: { type: "string", description: "可选，文件夹路径（相对 vault 根目录）" },
				},
				required: [],
			},
		},
	},
];

/** 执行一个工具调用，返回给模型的结果文本（出错时也返回文本而不是抛异常） */
export async function executeTool(app: App, call: ToolCall): Promise<string> {
	let args: Record<string, unknown>;
	try {
		args = JSON.parse(call.arguments || "{}");
	} catch {
		return `错误：工具参数不是合法 JSON：${call.arguments.slice(0, 200)}`;
	}
	try {
		switch (call.name) {
			case "read_file":
				return await readFile(app, str(args.path));
			case "write_file":
				return await writeFile(app, str(args.path), str(args.content));
			case "edit_file":
				return await editFile(app, str(args.path), str(args.old_string), str(args.new_string));
			case "search_files":
				return await searchFiles(app, str(args.query), optStr(args.path));
			case "list_files":
				return await listFiles(app, optStr(args.path));
			default:
				return `错误：未知工具 ${call.name}`;
		}
	} catch (e) {
		return `工具执行出错：${(e as Error)?.message ?? e}`;
	}
}

function str(v: unknown): string {
	return typeof v === "string" ? v : "";
}

function optStr(v: unknown): string | undefined {
	return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

async function readFile(app: App, path: string): Promise<string> {
	if (!path) return "错误：缺少 path 参数";
	const f = app.vault.getAbstractFileByPath(normalizePath(path));
	if (!f) return `错误：文件不存在：${path}`;
	if (!(f instanceof TFile)) return `错误：该路径是文件夹：${path}`;
	const content = await app.vault.read(f);
	if (content.length > MAX_READ_CHARS) {
		return content.slice(0, MAX_READ_CHARS) + `\n…（文件过长，已截断至 ${MAX_READ_CHARS} 字符）`;
	}
	return content;
}

/** 逐级创建缺失的父文件夹 */
async function ensureParentFolder(app: App, path: string): Promise<void> {
	const parts = path.split("/").slice(0, -1);
	let cur = "";
	for (const p of parts) {
		cur = cur ? cur + "/" + p : p;
		if (!app.vault.getAbstractFileByPath(cur)) {
			await app.vault.createFolder(cur);
		}
	}
}

async function writeFile(app: App, path: string, content: string): Promise<string> {
	if (!path) return "错误：缺少 path 参数";
	const norm = normalizePath(path);
	const existing = app.vault.getAbstractFileByPath(norm);
	if (existing instanceof TFolder) return `错误：该路径是文件夹：${norm}`;
	if (existing instanceof TFile) {
		await app.vault.modify(existing, content);
		return `已覆盖文件 ${norm}（${content.length} 字符）`;
	}
	await ensureParentFolder(app, norm);
	await app.vault.create(norm, content);
	return `已创建文件 ${norm}（${content.length} 字符）`;
}

async function editFile(app: App, path: string, oldString: string, newString: string): Promise<string> {
	if (!path) return "错误：缺少 path 参数";
	if (!oldString) return "错误：old_string 不能为空";
	const f = app.vault.getAbstractFileByPath(normalizePath(path));
	if (!f || !(f instanceof TFile)) return `错误：文件不存在：${path}`;
	const content = await app.vault.read(f);
	const count = content.split(oldString).length - 1;
	if (count === 0) {
		return "错误：未找到要替换的文本，请先用 read_file 确认 old_string 与文件内容完全一致（含空白字符）";
	}
	if (count > 1) {
		return `错误：找到 ${count} 处匹配，请提供更长的上下文使 old_string 在文件中唯一`;
	}
	await app.vault.modify(f, content.replace(oldString, newString));
	return `已编辑文件 ${path}：替换 1 处（新文本 ${newString.length} 字符）`;
}

async function searchFiles(app: App, query: string, path?: string): Promise<string> {
	if (!query) return "错误：缺少 query 参数";
	let files = app.vault.getMarkdownFiles();
	if (path) {
		const prefix = normalizePath(path) + "/";
		files = files.filter((f) => f.path.startsWith(prefix));
	}
	const q = query.toLowerCase();
	const results: string[] = [];
	for (const f of files) {
		const content = await app.vault.read(f);
		const lines = content.split("\n");
		for (let i = 0; i < lines.length; i++) {
			if (lines[i].toLowerCase().includes(q)) {
				results.push(`${f.path}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
				if (results.length >= MAX_SEARCH_RESULTS) {
					return results.join("\n") + `\n…（结果过多，仅显示前 ${MAX_SEARCH_RESULTS} 条）`;
				}
			}
		}
	}
	return results.length === 0 ? `未找到包含「${query}」的内容` : results.join("\n");
}

async function listFiles(app: App, path?: string): Promise<string> {
	if (path) {
		const f = app.vault.getAbstractFileByPath(normalizePath(path));
		if (!f) return `错误：路径不存在：${path}`;
		if (f instanceof TFile) return f.path;
		if (!(f instanceof TFolder)) return `错误：无法访问该路径：${path}`;
		const entries = f.children.map((c) => c.path + (c instanceof TFolder ? "/" : ""));
		return entries.length === 0 ? "（空文件夹）" : entries.slice(0, MAX_LIST_ENTRIES).join("\n");
	}
	const all = app.vault
		.getAllLoadedFiles()
		.map((f) => f.path + (f instanceof TFolder ? "/" : ""))
		.filter((p) => p !== "/");
	if (all.length > MAX_LIST_ENTRIES) {
		return all.slice(0, MAX_LIST_ENTRIES).join("\n") + `\n…（共 ${all.length} 项，仅显示前 ${MAX_LIST_ENTRIES} 项）`;
	}
	return all.join("\n") || "（笔记库为空）";
}
