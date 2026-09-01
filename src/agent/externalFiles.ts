/**
 * @ 引用 vault 外部文件：把 @ 查询里的绝对路径补全为文件/目录项，并读取其文本内容。
 * 纯 node fs 实现（桌面端专属），不依赖 obsidian，可单测。
 */
import { existsSync, readdirSync, statSync } from "fs";
import { readFile } from "fs/promises";
import { basename, join } from "path";

export interface ExternalPick {
	kind: "file" | "dir";
	/** 完整绝对路径 */
	path: string;
	label: string;
	hint: string;
}

/** 判断 @ 查询是否像绝对路径（Windows 盘符路径或 UNC 路径；正/反斜杠都接受） */
export function looksLikeAbsPath(query: string): boolean {
	return /^[A-Za-z]:[\\/]/.test(query) || query.startsWith("\\\\");
}

/**
 * 对绝对路径查询做补全：
 * - 精确命中文件 → 单个文件项
 * - 否则按「目录部分 + 末段前缀」过滤列出候选（目录项选中后继续补全）
 * 路径含空格时受输入框触发词限制不支持（触发词以空白结尾）。
 */
export function completeExternalPath(query: string): ExternalPick[] {
	const q = query.replace(/\//g, "\\");
	if (!looksLikeAbsPath(q)) return [];
	// 精确命中文件
	try {
		if (existsSync(q) && statSync(q).isFile()) {
			return [{ kind: "file", path: q, label: basename(q), hint: q }];
		}
	} catch {
		// 落入目录补全
	}
	const idx = q.lastIndexOf("\\");
	if (idx < 2) return []; // 只有 "C:\" 这种根，不列（太大）
	const dir = q.slice(0, idx);
	const base = q.slice(idx + 1).toLowerCase();
	let entries;
	try {
		if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	const out: ExternalPick[] = [];
	// 目录排前面，文件排后面，各按名称排序
	const dirs = entries.filter((e) => e.isDirectory()).sort((a, b) => a.name.localeCompare(b.name));
	const files = entries.filter((e) => e.isFile()).sort((a, b) => a.name.localeCompare(b.name));
	for (const e of [...dirs, ...files]) {
		if (base && !e.name.toLowerCase().startsWith(base)) continue;
		const full = join(dir, e.name);
		if (e.isDirectory()) {
			out.push({ kind: "dir", path: full, label: e.name + "\\", hint: "目录（选中继续补全）" });
		} else {
			out.push({ kind: "file", path: full, label: e.name, hint: full });
		}
		if (out.length >= 10) break;
	}
	return out;
}

/**
 * 读取外部文件文本内容（utf8）。
 * 二进制文件（头部 8KB 内含 \0）、读取失败一律返回 null；超过 maxChars 截断并注明。
 */
export async function readExternalFile(path: string, maxChars = 20_000): Promise<string | null> {
	try {
		const buf = await readFile(path);
		if (buf.subarray(0, 8192).includes(0)) return null;
		let text = buf.toString("utf8");
		if (text.length > maxChars) {
			text = text.slice(0, maxChars) + `\n…（文件过长，已截断至 ${maxChars} 字符）`;
		}
		return text;
	} catch {
		return null;
	}
}
