/**
 * CLI 历史会话扫描（纯 node fs，不依赖 obsidian，可单测）：
 * Codex：~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl（首行 session_meta 含 id 与 cwd）
 * 只读每个文件的头部来提取首条用户消息做预览。
 */
import { existsSync, readdirSync, readFileSync, statSync } from "fs";
import { homedir } from "os";
import { join } from "path";

export interface CliHistoryItem {
	/** CLI 侧会话 id（codex thread id） */
	id: string;
	/** 文件修改时间（毫秒） */
	mtime: number;
	/** 首条用户消息预览（单行截断） */
	preview: string;
}

/** 每个条目读取的文件头部长度上限（要盖过 codex 首条注入的环境/AGENTS.md 大块内容） */
const HEAD_BYTES = 512 * 1024;
/** 返回条目上限 */
const MAX_ITEMS = 20;
/** codex 会话目录的递归层数上限（sessions/YYYY/MM/DD/） */
const CODEX_WALK_DEPTH = 4;

/** 规范化路径用于 cwd 比较：统一反斜杠、去尾部分隔符、小写（Windows 不区分大小写） */
function normPath(p: string): string {
	return p.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
}

/** 从 jsonl 头部逐行解析，用 extract 提取首条用户消息预览 */
function headPreview(path: string, extract: (j: any) => string | null): string {
	let content: string;
	try {
		content = readFileSync(path, "utf8").slice(0, HEAD_BYTES);
	} catch {
		return "";
	}
	for (const line of content.split(/\r?\n/)) {
		const t = line.trim();
		if (!t) continue;
		let j: any;
		try {
			j = JSON.parse(t);
		} catch {
			continue; // 截断的半截行
		}
		const preview = extract(j);
		if (preview) return preview.replace(/\s+/g, " ").trim().slice(0, 80);
	}
	return "";
}

/** 最近的 codex rollout 文件路径（mtime 倒序，取前 limit 个）；供模型发现复用 */
export function recentCodexRolloutFiles(limit = 20): string[] {
	const root = join(homedir(), ".codex", "sessions");
	const files: { path: string; mtime: number }[] = [];
	walkCodexRollouts(root, 0, files);
	return files
		.sort((a, b) => b.mtime - a.mtime)
		.slice(0, limit)
		.map((f) => f.path);
}

/** 递归收集 codex rollout 文件（sessions/YYYY/MM/DD/rollout-*.jsonl），按 mtime 倒序 */
function walkCodexRollouts(dir: string, depth: number, acc: { path: string; mtime: number }[]): void {
	if (depth > CODEX_WALK_DEPTH) return;
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const e of entries) {
		const full = join(dir, e.name);
		try {
			if (e.isDirectory()) {
				walkCodexRollouts(full, depth + 1, acc);
			} else if (e.isFile() && e.name.startsWith("rollout-") && e.name.endsWith(".jsonl")) {
				acc.push({ path: full, mtime: statSync(full).mtimeMs });
			}
		} catch {
			// 忽略单个条目失败
		}
	}
}

/** Codex 会话：首行 session_meta 匹配 cwd，再从头部的 response_item 里找首条真实用户输入 */
export function listCodexSessions(vaultRoot: string): CliHistoryItem[] {
	if (!vaultRoot) return [];
	const root = join(homedir(), ".codex", "sessions");
	const files: { path: string; mtime: number }[] = [];
	walkCodexRollouts(root, 0, files);
	files.sort((a, b) => b.mtime - a.mtime);
	// 最近的文件里逐个匹配 cwd，凑够上限为止（多扫一些以覆盖 cwd 不匹配的文件）
	const want = normPath(vaultRoot);
	const out: CliHistoryItem[] = [];
	for (const f of files.slice(0, MAX_ITEMS * 10)) {
		let content: string;
		try {
			content = readFileSync(f.path, "utf8").slice(0, HEAD_BYTES);
		} catch {
			continue;
		}
		const firstLine = content.split(/\r?\n/, 1)[0]?.trim();
		if (!firstLine) continue;
		let meta: any;
		try {
			meta = JSON.parse(firstLine);
		} catch {
			continue;
		}
		if (meta?.type !== "session_meta" || typeof meta?.payload?.id !== "string") continue;
		if (normPath(String(meta.payload.cwd ?? "")) !== want) continue;
		const preview = headPreview(f.path, (j) => {
			if (j?.type !== "response_item") return null;
			const p = j?.payload;
			if (p?.type !== "message" || p?.role !== "user" || !Array.isArray(p?.content)) return null;
			for (const c of p.content) {
				// 跳过 environment_context / AGENTS.md 注入等系统内容，取首条真实用户输入
				if (c?.type !== "input_text" || typeof c?.text !== "string") continue;
				const t = c.text.trim();
				if (!t || t.startsWith("<") || t.startsWith("# AGENTS.md instructions")) continue;
				return c.text;
			}
			return null;
		});
		out.push({ id: meta.payload.id, mtime: f.mtime, preview: preview || "（无预览）" });
		if (out.length >= MAX_ITEMS) break;
	}
	return out;
}
