/**
 * Skills 扫描与解析（纯 node fs 实现，不依赖 obsidian，可单测）：
 * 扫描 ~/.claude/skills/<dir>/SKILL.md 与 <vaultRoot>/.claude/skills/<dir>/SKILL.md，
 * 解析 frontmatter 的 name/description（失败回退目录名）。
 */
import { existsSync, readdirSync, readFileSync, statSync } from "fs";
import { homedir } from "os";
import { join } from "path";

export interface SkillInfo {
	/** skill 名（frontmatter name 或目录名） */
	name: string;
	/** frontmatter description（可空） */
	description: string;
	/** SKILL.md 完整路径 */
	path: string;
}

/** 解析 SKILL.md 的 frontmatter（--- 块里的 name/description 键值） */
export function parseSkillFrontmatter(content: string): { name?: string; description?: string } {
	const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
	if (!m) return {};
	const out: { name?: string; description?: string } = {};
	for (const line of m[1].split(/\r?\n/)) {
		const kv = /^([A-Za-z_-]+)\s*:\s*(.*)$/.exec(line);
		if (!kv) continue;
		const key = kv[1].toLowerCase();
		const val = kv[2].trim().replace(/^["']|["']$/g, "");
		if (key === "name" && val) out.name = val;
		if (key === "description" && val) out.description = val;
	}
	return out;
}

/** 扫描一个 skills 根目录（<root>/<dir>/SKILL.md），目录不存在时返回空数组 */
function scanSkillsRoot(root: string): SkillInfo[] {
	const out: SkillInfo[] = [];
	let entries: string[];
	try {
		if (!existsSync(root) || !statSync(root).isDirectory()) return out;
		entries = readdirSync(root);
	} catch {
		return out;
	}
	for (const dir of entries) {
		const skillFile = join(root, dir, "SKILL.md");
		try {
			if (!existsSync(skillFile)) continue;
			const content = readFileSync(skillFile, "utf8");
			const fm = parseSkillFrontmatter(content);
			out.push({ name: fm.name ?? dir, description: fm.description ?? "", path: skillFile });
		} catch {
			// 单个 skill 读取失败不阻塞整体
		}
	}
	return out;
}

/** 列出全部可用 skills：用户级 ~/.claude/skills + vault 级 .claude/skills（同名时 vault 优先） */
export function listSkills(vaultRoot: string): SkillInfo[] {
	const userRoot = join(homedir(), ".claude", "skills");
	const vaultSkills = vaultRoot ? scanSkillsRoot(join(vaultRoot, ".claude", "skills")) : [];
	const userSkills = scanSkillsRoot(userRoot);
	const seen = new Set(vaultSkills.map((s) => s.name));
	return [...vaultSkills, ...userSkills.filter((s) => !seen.has(s.name))];
}

/** 读取 skill 正文（发送时注入用），截断到 maxChars */
export function readSkillBody(path: string, maxChars = 10_000): string {
	try {
		const content = readFileSync(path, "utf8");
		if (content.length > maxChars) {
			return content.slice(0, maxChars) + `\n…（skill 内容过长，已截断至 ${maxChars} 字符）`;
		}
		return content;
	} catch {
		return "";
	}
}

/** 从消息文本里提取 $skill 引用（$ 后接字母/下划线开头，避免把「价格$5」误判为引用） */
export function extractSkillRefs(text: string): string[] {
	const out = new Set<string>();
	for (const m of text.matchAll(/\$([A-Za-z_][A-Za-z0-9_-]*)/g)) {
		out.add(m[1]);
	}
	return [...out];
}
