/**
 * CLI 后端的模型发现（纯 node fs，不依赖 obsidian，可单测）：
 * codex-cli：~/.codex/config.toml 的 model + 最近 rollout 会话里实际用过的模型
 * （rollout 的 turn_context 记录真实跑过的模型名，是该账户可用模型的最直接证据）
 */
import { existsSync, readFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import type { ProviderType } from "../providers/types";
import { recentCodexRolloutFiles } from "./cliHistory";

/** 按 CLI 类型发现可用模型 id 列表（发现不了时返回空数组，用户仍可手填） */
export function discoverCliModels(type: ProviderType): string[] {
	if (type === "codex-cli") return discoverCodexModels();
	return [];
}

/** Codex：config.toml 当前 model 优先，随后是近期会话实际用过的模型 */
function discoverCodexModels(): string[] {
	const found: string[] = [];
	const push = (m: unknown) => {
		if (typeof m === "string" && m && !found.includes(m)) found.push(m);
	};
	// 1. ~/.codex/config.toml 的 model = "..."
	try {
		const cfgPath = join(homedir(), ".codex", "config.toml");
		if (existsSync(cfgPath)) {
			const m = /^model\s*=\s*"([^"]+)"/m.exec(readFileSync(cfgPath, "utf8"));
			if (m) push(m[1]);
		}
	} catch {
		// 配置文件读取失败不影响后续
	}
	// 2. 最近 20 个 rollout 头部里的 "model":"..."（turn_context 等记录）
	for (const f of recentCodexRolloutFiles(20)) {
		try {
			const head = readFileSync(f, "utf8").slice(0, 256 * 1024);
			for (const m of head.matchAll(/"model"\s*:\s*"([^"]+)"/g)) push(m[1]);
		} catch {
			// 单个文件失败跳过
		}
		if (found.length >= 8) break;
	}
	return found;
}
