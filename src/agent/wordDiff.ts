/**
 * 词级 diff（纯函数，无依赖，便于 node 单测）：
 * 中英混合切分——英文/数字按单词成词，空白逐字符，CJK 与标点逐字成词；
 * 对词序列做 LCS，输出 same/add/del 词片供 Inline Edit 行内渲染。
 * 超长（任一侧 > 5000 字）或词数乘积超 400 万时退化为整段「删除 + 新增」。
 */

export interface DiffToken {
	type: "same" | "add" | "del";
	text: string;
}

/** 退化阈值：任一侧字符数超过该值则整段对照 */
export const WORD_DIFF_CHAR_LIMIT = 5000;
/** LCS 表格单元上限（Uint32Array，约 16MB） */
const MAX_DP_CELLS = 4_000_000;

/** 中英混合切词：英文单词/数字串一组；空白逐字符；其余（CJK、标点）逐字 */
export function tokenize(text: string): string[] {
	return text.match(/[A-Za-z0-9_]+|\s|[^\sA-Za-z0-9_]/g) ?? [];
}

/** 整段对照：旧文本一整段删除 + 新文本一整段新增 */
function blockFallback(a: string, b: string): DiffToken[] {
	return [
		...(a ? [{ type: "del" as const, text: a }] : []),
		...(b ? [{ type: "add" as const, text: b }] : []),
	];
}

/** 词级 diff：返回新旧文本的词片序列（按 旧→新 顺序，same/del/add 交错） */
export function computeWordDiff(oldText: string, newText: string): DiffToken[] {
	if (oldText.length > WORD_DIFF_CHAR_LIMIT || newText.length > WORD_DIFF_CHAR_LIMIT) {
		return blockFallback(oldText, newText);
	}
	const a = tokenize(oldText);
	const b = tokenize(newText);
	if (a.length * b.length > MAX_DP_CELLS) {
		return blockFallback(oldText, newText);
	}
	const n = a.length;
	const m = b.length;
	// dp[i*(m+1)+j] = a[i..] 与 b[j..] 的 LCS 长度（从右下角递推）
	const width = m + 1;
	const dp = new Uint32Array((n + 1) * width);
	for (let i = n - 1; i >= 0; i--) {
		for (let j = m - 1; j >= 0; j--) {
			dp[i * width + j] =
				a[i] === b[j]
					? dp[(i + 1) * width + j + 1] + 1
					: Math.max(dp[(i + 1) * width + j], dp[i * width + j + 1]);
		}
	}
	const out: DiffToken[] = [];
	let i = 0;
	let j = 0;
	while (i < n && j < m) {
		if (a[i] === b[j]) {
			out.push({ type: "same", text: a[i] });
			i++;
			j++;
		} else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) {
			out.push({ type: "del", text: a[i++] });
		} else {
			out.push({ type: "add", text: b[j++] });
		}
	}
	while (i < n) out.push({ type: "del", text: a[i++] });
	while (j < m) out.push({ type: "add", text: b[j++] });
	return mergeRuns(out);
}

/** 相邻同型词片合并，渲染时少创建节点 */
function mergeRuns(tokens: DiffToken[]): DiffToken[] {
	const out: DiffToken[] = [];
	for (const t of tokens) {
		const last = out[out.length - 1];
		if (last && last.type === t.type) last.text += t.text;
		else out.push({ ...t });
	}
	return out;
}
