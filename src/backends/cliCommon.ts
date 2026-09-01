/**
 * CLI 后端公共层（不依赖 obsidian 运行时，可用 node 单测）：
 * - 可执行文件探测：用户手填路径 → 本机 npm 全局安装的已知位置 → PATH（where/which）；
 *   优先级 .exe > .js（viaNode）> .cmd；带 provider.id+cliPath 级缓存
 * - 子进程 spawn：.exe 直起；.cmd/.bat 走 shell；.js 走 process.execPath + ELECTRON_RUN_AS_NODE
 *   （Obsidian 里 process.execPath 是 Electron 二进制，加该环境变量后等价于 node）
 * - abort：Windows 用 taskkill /pid <pid> /t /f 杀整棵进程树（.cmd 壳下的孙进程也能杀掉），
 *   非 Windows 用 child.kill()
 * - stdout 按行 JSONL 解析（容忍非 JSON 行），stderr 累积（只保留尾部 64KB）
 */
import { ChildProcess, execFile, execFileSync, spawn } from "child_process";
import { existsSync, statSync } from "fs";
import { join } from "path";
import { ApiError } from "../providers/types";

/** 解析后的 CLI 调用方式 */
export interface ResolvedCli {
	/** spawn 的命令：.exe / 脚本路径 / 裸命令名 */
	command: string;
	/** true = 用 process.execPath + ELECTRON_RUN_AS_NODE 跑 .js（args 需前置脚本路径） */
	viaNode: boolean;
	/** true = .cmd/.bat 或裸命令名，需要 shell 包装 */
	viaShell: boolean;
	/** 来源描述（设置页「检测路径」展示用） */
	source: string;
}

/** CLI 种类 → 裸命令名 / npm 全局包已知位置（相对 APPDATA 或 home） */
const CLI_META = {
	"codex-cli": {
		binName: "codex",
		winPaths: [
			"npm/node_modules/@openai/codex/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe",
		],
		posixPaths: [".npm-global/bin/codex", ".local/bin/codex"],
	},
} as const;

export type CliKind = keyof typeof CLI_META;

/**
 * 校验用户手填的 CLI 路径是否可直接执行；返回 null 表示可用，否则为中文原因。
 * 目录 / .ps1 / Windows 上无扩展名的 shim（shell 脚本，GUI 进程无法直接 spawn）都拒绝。
 */
export function validateCliPath(p: string): string | null {
	if (!existsSync(p)) return `路径不存在：${p}`;
	try {
		if (statSync(p).isDirectory()) return "该路径是文件夹，请填可执行文件路径";
	} catch {
		// statSync 失败按文件处理
	}
	const lower = p.toLowerCase();
	if (lower.endsWith(".ps1")) return ".ps1 脚本无法直接执行，请填 .exe/.cmd 或 cli.js 路径";
	if (process.platform === "win32" && !/\.[a-z0-9]+$/.test(lower)) {
		return "该路径无法直接执行，请填 .exe/.cmd 或 cli.js 路径";
	}
	return null;
}

/** 按扩展名决定一个已存在路径的调用方式；不可直接执行（目录/.ps1/Win 无扩展名）返回 null */
function resolveByPath(p: string, source: string): ResolvedCli | null {
	if (validateCliPath(p) !== null) return null;
	const lower = p.toLowerCase();
	if (lower.endsWith(".js") || lower.endsWith(".cjs") || lower.endsWith(".mjs")) {
		return { command: p, viaNode: true, viaShell: false, source };
	}
	if (lower.endsWith(".cmd") || lower.endsWith(".bat")) {
		return { command: p, viaNode: false, viaShell: true, source };
	}
	return { command: p, viaNode: false, viaShell: false, source };
}

function homeDir(): string {
	return process.env.USERPROFILE ?? process.env.HOME ?? "";
}

/** 用 where（Windows）/ which（POSIX）在 PATH 上找命令；Windows 上按 .exe > .js > .cmd 选候选 */
function probeOnPath(binName: string): string | null {
	const isWin = process.platform === "win32";
	let out: string;
	try {
		out = execFileSync(isWin ? "where.exe" : "which", [binName], {
			encoding: "utf8",
			timeout: 5000,
			windowsHide: true,
		});
	} catch {
		// 命令不在 PATH 上或探测工具不可用
		return null;
	}
	const lines = out
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean);
	if (lines.length === 0) return null;
	if (!isWin) return lines[0];
	// Windows：npm 全局目录会同时列出无扩展名 shim / .cmd / .ps1 / .exe；
	// 无扩展名 shim 是 shell 脚本，GUI 进程无法直接 spawn
	const lower = lines.map((p) => p.toLowerCase());
	const pick = (pred: (l: string) => boolean) => lines[lower.findIndex(pred)] ?? undefined;
	return (
		pick((l) => l.endsWith(".exe")) ??
		pick((l) => l.endsWith(".js") || l.endsWith(".cjs") || l.endsWith(".mjs")) ??
		pick((l) => l.endsWith(".cmd") || l.endsWith(".bat")) ??
		null
	);
}

/** 探测缓存：key = kind + cliPath；设置页「检测路径」点击时用 invalidateCliCache 失效 */
const detectCache = new Map<string, ResolvedCli | null>();

export function invalidateCliCache(): void {
	detectCache.clear();
}

/** 探测 CLI 可执行文件；找不到返回 null（结果带缓存，避免每次发消息都同步跑 where.exe） */
export function detectCli(kind: CliKind, cliPath?: string): ResolvedCli | null {
	const key = `${kind}|${(cliPath ?? "").trim()}`;
	if (detectCache.has(key)) return detectCache.get(key) ?? null;
	const r = detectCliUncached(kind, cliPath?.trim() || undefined);
	detectCache.set(key, r);
	return r;
}

function detectCliUncached(kind: CliKind, cliPath?: string): ResolvedCli | null {
	// 1. 用户手填路径
	if (cliPath) {
		if (existsSync(cliPath)) {
			// 不可执行的路径（目录/.ps1/无扩展名 shim）视为未找到，由调用方给中文提示
			return resolveByPath(cliPath, "设置中填写的路径");
		}
		// 手填的可能本身就是裸命令名（如 "codex"），交给 PATH 探测兜底
		const onPath = probeOnPath(cliPath);
		if (onPath) return resolveByPath(onPath, `PATH（${cliPath}）`);
		return null;
	}
	const meta = CLI_META[kind];
	// 2. 本机 npm 全局安装的已知位置
	const base = process.platform === "win32" ? process.env.APPDATA ?? "" : homeDir();
	const candidates = process.platform === "win32" ? meta.winPaths : meta.posixPaths;
	for (const rel of candidates) {
		const p = join(base, rel);
		if (base && existsSync(p)) return resolveByPath(p, "自动探测（npm 全局安装）");
	}
	// 3. PATH 探测
	const onPath = probeOnPath(meta.binName);
	if (onPath) return resolveByPath(onPath, "自动探测（PATH）");
	return null;
}

export interface CliJsonlResult {
	/** 进程退出码；被 signal 杀死时为 null */
	code: number | null;
	/** stderr 内容（只保留尾部 64KB） */
	stderr: string;
	/** stdout 中非 JSON 的行（调试用，截断保存） */
	nonJsonLines: string[];
}

export interface RunCliJsonlOptions {
	/** 工作目录（vault 根目录） */
	cwd: string;
	/** 经 stdin 传给 CLI 的提示词（避免 Windows 命令行长度上限与引号转义问题） */
	stdinText: string;
	signal?: AbortSignal;
	/** 每解析出一个 JSONL 事件回调一次 */
	onLine: (obj: any) => void;
	/** stderr 增量（默认仅累积） */
	onStderr?: (text: string) => void;
}

const MAX_NON_JSON_KEPT = 10;
/** stderr 累积上限：只保留尾部，防止长任务刷屏撑爆内存 */
const MAX_STDERR_CHARS = 64 * 1024;

/** Windows 下杀整棵进程树（.cmd 壳的孙进程也一并杀掉）；静默忽略失败 */
function killProcessTree(child: ChildProcess): void {
	if (process.platform === "win32" && child.pid) {
		execFile("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true }, () => {});
		return;
	}
	try {
		child.kill();
	} catch {
		// 进程可能已退出
	}
}

/**
 * spawn CLI 子进程并流式读取 stdout JSONL 事件。
 * 进程异常退出（非 0）不在这里抛错，由调用方结合已收到的事件/结果判断；
 * spawn 本身失败（如可执行文件不存在）抛出中文 ApiError。
 */
export function runCliJsonl(
	resolved: ResolvedCli,
	args: string[],
	opts: RunCliJsonlOptions
): Promise<CliJsonlResult> {
	return new Promise((resolvePromise, reject) => {
		let command = resolved.command;
		let finalArgs = args;
		const env = { ...process.env };
		if (resolved.viaNode) {
			env.ELECTRON_RUN_AS_NODE = "1";
			finalArgs = [resolved.command, ...args];
			command = process.execPath;
		}
		if (resolved.viaShell) {
			// shell:true 时 Node 只用空格拼接参数：含空格/引号的参数需自行引号化，
			// 空字符串参数也必须引号化，否则会被 cmd 直接吞掉
			finalArgs = finalArgs.map((a) => (a === "" || /[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a));
			if (/\s/.test(command)) command = `"${command}"`;
		}
		let child: ChildProcess;
		try {
			child = spawn(command, finalArgs, {
				cwd: opts.cwd,
				env,
				shell: resolved.viaShell,
				windowsHide: true,
				stdio: ["pipe", "pipe", "pipe"],
			});
		} catch (e) {
			reject(new ApiError(`无法启动 CLI（${resolved.command}）：${(e as Error)?.message ?? e}`));
			return;
		}

		let stderr = "";
		const nonJsonLines: string[] = [];
		let lineBuf = "";

		const feedLine = (line: string) => {
			const t = line.trim();
			if (!t) return;
			try {
				opts.onLine(JSON.parse(t));
			} catch {
				if (nonJsonLines.length < MAX_NON_JSON_KEPT) nonJsonLines.push(t.slice(0, 300));
			}
		};

		child.stdout?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => {
			lineBuf += chunk;
			let idx: number;
			while ((idx = lineBuf.indexOf("\n")) !== -1) {
				feedLine(lineBuf.slice(0, idx));
				lineBuf = lineBuf.slice(idx + 1);
			}
		});
		child.stderr?.setEncoding("utf8");
		child.stderr?.on("data", (chunk: string) => {
			stderr = (stderr + chunk).slice(-MAX_STDERR_CHARS);
			opts.onStderr?.(chunk);
		});
		// 进程被 kill 后写 stdin 会触发 EPIPE，无监听会抛 uncaughtException
		child.stdin?.on("error", () => {});

		let aborted = false;
		const onAbort = () => {
			aborted = true;
			killProcessTree(child);
		};
		if (opts.signal) {
			if (opts.signal.aborted) onAbort();
			else opts.signal.addEventListener("abort", onAbort, { once: true });
		}

		child.on("error", (e) => {
			opts.signal?.removeEventListener("abort", onAbort);
			reject(new ApiError(`无法启动 CLI（${resolved.command}）：${(e as Error)?.message ?? e}`));
		});
		child.on("close", (code) => {
			opts.signal?.removeEventListener("abort", onAbort);
			if (lineBuf.trim()) feedLine(lineBuf);
			if (aborted) {
				const err = new Error("已停止");
				err.name = "AbortError";
				reject(err);
				return;
			}
			resolvePromise({ code, stderr, nonJsonLines });
		});

		// 提示词走 stdin
		try {
			child.stdin?.write(opts.stdinText);
			child.stdin?.end();
		} catch {
			// stdin 已关闭等情况忽略，错误会在 close/error 体现
		}
	});
}

/** 把「额外参数」字符串按空白拆成 argv（不支持引号嵌套，文档已注明） */
export function splitExtraArgs(extra?: string): string[] {
	return (extra ?? "").split(/\s+/).filter((s) => s.length > 0);
}

/** 探测结果的人性化描述（设置页用） */
export function describeResolved(r: ResolvedCli): string {
	return `${r.command}（${r.source}）`;
}
