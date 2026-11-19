/**
 * 形态普查 —— 从 `~/.dsh/sessions` 里把「坏掉的采样」全量捞出来，按形状分类。
 *
 * 这不是回归探针（那在 `probe/probe.mjs`），而是**取证脚本**：`index.js` 里的两条
 * 修补规则是从这份普查里长出来的，改规则之前应该先重跑它。
 *
 * 用法：
 *   node probe/census.mjs                          # 只按形状分类（零依赖，无需任何配置）
 *   node probe/census.mjs --schemas ../schemas.json # 额外按工具 schema 校验修补结果
 *   node probe/census.mjs --dir /path/to/sessions   # 换数据目录
 *
 * `--schemas` 的格式是 `[[工具名, {name, description, parameters}], …]`（数组，不是对象）。
 * journal 里只有 `name`，没有 schema，所以「过 schema」这一步只有在给了 schema 表时才能算。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { salvageToolArguments } from '../index.js';

const args = process.argv.slice(2);
const option = (flag, fallback) => {
	const at = args.indexOf(flag);
	return at >= 0 && args[at + 1] !== undefined ? args[at + 1] : fallback;
};
const root = option('--dir', join(homedir(), '.dsh', 'sessions'));
const schemaPath = option('--schemas', undefined);

if (!existsSync(root)) {
	console.error(`census: 找不到 sessions 目录 ${root}（用 --dir 指定）`);
	process.exit(1);
}

const schemas = new Map();
if (schemaPath !== undefined) {
	const parsed = JSON.parse(readFileSync(schemaPath, 'utf8'));
	if (!Array.isArray(parsed)) throw new Error('census: --schemas 的格式应是 [[工具名, schema], …]');
	for (const [name, schema] of parsed) schemas.set(name, schema?.parameters ?? schema);
}

/** 递归找 journal 文件（`session*` 且不是 `.lock`）。 */
function walk(dir, out = []) {
	for (const entry of readdirSync(dir)) {
		const path = join(dir, entry);
		let stat;
		try {
			stat = statSync(path);
		} catch {
			continue;
		}
		if (stat.isDirectory()) walk(path, out);
		else if (entry.startsWith('session') && !entry.endsWith('.lock')) out.push(path);
	}
	return out;
}

/** 解压 + 逐行解析 journal（解不开的文件跳过，不让一个坏文件毁掉整次普查）。 */
function* events(path) {
	let raw;
	try {
		raw = execFileSync('zstd', ['-dc', path], { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, stdio: ['pipe', 'pipe', 'ignore'] });
	} catch {
		return;
	}
	for (const line of raw.split('\n')) {
		if (!line.trim()) continue;
		try {
			yield JSON.parse(line);
		} catch {
			/* 坏行跳过 */
		}
	}
}

const attempts = [];
for (const path of walk(root)) {
	for (const event of events(path)) {
		if (event.type !== 'assistant/attempt') continue;
		const stream = event.data?.stream ?? [];
		let finish;
		const open = new Map();
		const closed = new Set();
		for (const record of stream) {
			if (record.type === 'chunk' && record.chunk.type === 'finish') finish = record.chunk.reason;
			else if (record.type === 'chunk' && record.chunk.type === 'block-end' && record.chunk.block?.type === 'tool-call') {
				closed.add(record.chunk.index);
				open.delete(record.chunk.index);
			} else if (record.type === 'tool-call-chunks') open.set(record.index, record);
		}
		attempts.push({ path, key: `${path}|${event.data?.turn}:${event.data?.step}`, finish, open, closed });
	}
}

// 一、重试治愈率：同一步里出现 MALFORMED 之后，有没有后续 attempt 成功
const groups = new Map();
for (const attempt of attempts) {
	const list = groups.get(attempt.key) ?? [];
	list.push(attempt);
	groups.set(attempt.key, list);
}
const code = (attempt) => attempt.finish?.failure?.code ?? '';
let multiAttemptSteps = 0;
let malformedSteps = 0;
let healed = 0;
for (const [, list] of groups) {
	if (list.length < 2) continue;
	multiAttemptSteps += 1;
	const badAt = list.findIndex((attempt) => attempt.finish?.kind === 'error' && code(attempt) === 'MALFORMED_RESPONSE');
	if (badAt < 0) continue;
	malformedSteps += 1;
	if (list.slice(badAt + 1).some((attempt) => attempt.finish?.kind === 'tool-calls' || attempt.finish?.kind === 'stop')) healed += 1;
}

// 二、坏缓冲形态普查
const census = {
	malformedAttempts: 0,
	attemptsWithExactlyOneBadBuffer: 0,
	otherBufferShapes: 0,
	badBuffers: 0,
	/** 按「过 schema 才落规则」的规则统计；没有 schema 表时用宽松 schema，所以这里只是形态分布。 */
	salvagedBy: {},
	notSalvaged: 0,
	missingId: 0,
	missingName: 0,
	schemaChecked: schemas.size > 0,
	schemaPassed: 0,
	schemaRejected: 0,
};
for (const attempt of attempts) {
	if (attempt.finish?.kind !== 'error' || code(attempt) !== 'MALFORMED_RESPONSE') continue;
	census.malformedAttempts += 1;
	const broken = [];
	for (const [index, record] of attempt.open) {
		const text = record.args.join('');
		if (text.length === 0) continue;
		try {
			JSON.parse(text);
		} catch {
			broken.push({ index, record, text });
		}
	}
	if (broken.length === 1) census.attemptsWithExactlyOneBadBuffer += 1;
	else census.otherBufferShapes += 1;
	for (const { record, text } of broken) {
		census.badBuffers += 1;
		if (typeof record.id !== 'string' || record.id.length === 0) census.missingId += 1;
		if (typeof record.name !== 'string' || record.name.length === 0) census.missingName += 1;
		const salvage = salvageToolArguments(text, schemas.get(record.name) ?? { type: 'object' });
		if (salvage === undefined) {
			census.notSalvaged += 1;
			continue;
		}
		const key = salvage.rule;
		census.salvagedBy[key] = (census.salvagedBy[key] ?? 0) + 1;
		if (schemas.size > 0) {
			const strict = salvageToolArguments(text, schemas.get(record.name));
			if (strict === undefined) census.schemaRejected += 1;
			else census.schemaPassed += 1;
			}
	}
}

console.log(`census: 数据目录 ${root}`);
console.log(`census: attempt 总数 ${attempts.length}，多 attempt 的步 ${multiAttemptSteps}，含 MALFORMED 的步 ${malformedSteps}，其中被后续 attempt 救回 ${healed}`);
console.log(`census: ${JSON.stringify(census, null, 2)}`);
