/**
 * 端到端回放 —— 把 journal 里**所有**真实坏采样捞出来，走一遍「插件修补 → 宿主组装」全链路。
 *
 * `probe/probe.mjs` 用小样本 + 手搓 ctx 证明契约；这一个证明**规模**：
 * 每个真实坏 attempt 都喂给插件（挂在真 cordis 瀑布上的那个监听器），
 * 再把插件吐出的 chunk 喂给宿主真实的 `AssistantStreamAccumulator` + `BlockAssembler`，
 * 断言下游最终拿到的是一次**参数可解析、必填字段齐、终态 tool-calls** 的调用。
 *
 * 工具 schema 默认从同一批 journal 的 `request/header` 事件里现取（真实、无需外部文件）；
 * 取不到的工具退回宽松 `{type:'object'}`，并在结论里明说有几个是宽松验的。
 *
 * 用法：
 *   node probe/replay.mjs                        # 全部坏 attempt
 *   node probe/replay.mjs --schemas <schema表>   # 用外部 schema 表覆盖
 *   node probe/replay.mjs --max 20               # 只看前 20 个（调试用）
 *
 * 退出码非 0 = 有真实样本没通过全链路（这就是回归）。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { apply, salvageToolArguments } from '../index.js';

const argv = process.argv.slice(2);
const option = (flag, fallback) => {
	const at = argv.indexOf(flag);
	return at >= 0 && argv[at + 1] !== undefined ? argv[at + 1] : fallback;
};
const root = option('--dir', join(homedir(), '.dsh', 'sessions'));
const schemaPath = option('--schemas', undefined);
const limit = Number(option('--max', '0')) || 0;

/**
 * 找宿主的真实实现。本包零依赖，所以按「包名 → 本机 checkout」的顺序试，
 * 都找不到就**报错退出**（回放的意义就是拿真货验，找不到真货不能假装通过）。
 */
const HOST_SPECS = [
	'@deepseek-ai/dsh-llm/lib/index.js',
	'/home/dongasai/.npm/_npx/b86ed90107c62dab/node_modules/@deepseek-ai/dsh-llm/lib/index.js',
];
const CORDIS_SPECS = [
	'@deepseek-ai/cordis',
	'/home/dongasai/.npm/_npx/b86ed90107c62dab/node_modules/@deepseek-ai/cordis/lib/index.js',
];

async function importFirst(specs, label) {
	for (const spec of specs) {
		try {
			return await import(spec);
		} catch {
			/* 下一个候选 */
		}
	}
	throw new Error(`回放需要宿主的 ${label}，本机找不到（试过 ${specs.join(' / ')}）`);
}

async function loadHost() {
	const llm = await importFirst(HOST_SPECS, 'dsh-llm');
	const cordis = await importFirst(CORDIS_SPECS, 'cordis');
	const { BlockAssembler, AssistantStreamAccumulator, expandAssistantStream } = llm;
	const need = { BlockAssembler, AssistantStreamAccumulator, expandAssistantStream, Context: cordis.Context };
	for (const [label, value] of Object.entries(need)) {
		if (typeof value !== 'function') throw new Error(`回放需要宿主的 ${label}，当前 checkout 里没有`);
	}
	return need;
}

if (!existsSync(root)) {
	console.error(`replay: 找不到 sessions 目录 ${root}`);
	process.exit(1);
}
const HOST = await loadHost();

const schemas = new Map();
if (schemaPath !== undefined) {
	for (const [name, entry] of JSON.parse(readFileSync(schemaPath, 'utf8'))) schemas.set(name, entry?.parameters ?? entry);
}

function* walk(dir) {
	for (const entry of readdirSync(dir)) {
		const path = join(dir, entry);
		let stat;
		try {
			stat = statSync(path);
		} catch {
			continue;
		}
		if (stat.isDirectory()) yield* walk(path);
		else if (entry.startsWith('session') && !entry.endsWith('.lock')) yield path;
	}
}

/** 从 journal 里挑出「坏 attempt」：finish 是 MALFORMED_RESPONSE，且恰好一个工具缓冲没闭合、`JSON.parse` 失败。 */
const cases = [];
for (const path of walk(root)) {
	let raw;
	try {
		raw = execFileSync('zstd', ['-dc', path], { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, stdio: ['pipe', 'pipe', 'ignore'] });
	} catch {
		continue;
	}
	for (const line of raw.split('\n')) {
		if (!line.trim()) continue;
		let event;
		try {
			event = JSON.parse(line);
		} catch {
			continue;
		}
		if (event.type === 'request/header') {
			for (const tool of event.data?.header?.tools ?? []) {
				if (typeof tool?.name === 'string' && tool.parameters !== undefined) schemas.set(tool.name, tool.parameters);
			}
			continue;
		}
		if (event.type !== 'assistant/attempt') continue;
		const stream = event.data?.stream;
		if (!Array.isArray(stream)) continue;
		const reason = stream.find((record) => record.type === 'chunk' && record.chunk.type === 'finish')?.chunk?.reason;
		if (reason?.kind !== 'error' || reason?.failure?.code !== 'MALFORMED_RESPONSE') continue;
		const closed = new Set();
		const open = new Map();
		for (const record of stream) {
			if (record.type === 'chunk' && record.chunk.type === 'block-end') closed.add(record.chunk.index);
			else if (record.type === 'tool-call-chunks') open.set(record.index, record);
		}
		const bad = [...open.entries()].filter(([index, record]) => {
			if (closed.has(index)) return false;
			try {
				JSON.parse(record.args.join(''));
				return false;
			} catch {
				return true;
			}
		});
		if (bad.length !== 1) continue;
		const [index, record] = bad[0];
		cases.push({ path, index, name: record.name, id: record.id, args: record.args.join(''), stream });
	}
}

if (cases.length === 0) {
	console.error('replay: 这个数据目录里没有坏 attempt，换个 --dir');
	process.exit(1);
}
const selected = limit > 0 ? cases.slice(0, limit) : cases;

// 一套 ctx 就够：每个 case 走一次真瀑布，监听器无状态（状态只在本次调用内）
const ctx = new HOST.Context();
apply(ctx, { mountFile: false, decisionFile: false });

const settled = [];
for (const one of selected) {
	// 工具表：有真实 schema 就用它，否则用宽松的 object —— 修补的判据只要求「过 schema」
	const tools = [{ name: one.name, description: '', parameters: schemas.get(one.name) ?? { type: 'object' } }];
	const source = HOST.expandAssistantStream(one.stream).map((timed) => timed.chunk);
	const output = [];
	for await (const chunk of ctx.waterfall(ctx, 'llm/stream', { provider: 'replay', model: 'replay', tools }, async function* () {
		for (const chunk of source) yield chunk;
	})) output.push(chunk);

	// 一、先过宿主真实的 Accumulator（它比 Assembler 更严：要求无损 JSON、下标合法）
	const accumulator = new HOST.AssistantStreamAccumulator();
	let time = 0;
	for (const chunk of output) accumulator.push({ time: (time += 1), chunk });
	// 二、再用宿主的展开器还原成 chunk 序列，喂给宿主真实的 Assembler
	const assembler = new HOST.BlockAssembler();
	for (const timed of HOST.expandAssistantStream(accumulator.snapshot())) assembler.push(timed.chunk);
	settled.push({ one, output, blocks: assembler.blocks(), finish: assembler.finish });
}

/**
 * 这个块**应不应该**被修 —— 直接问 index.js 里那个纯函数（同一份判据，不靠外部猜形态）。
 * 这样 replay 是在核对「插件的实际行为」与「它的判据」是否一致，
 * 而不是把「修不了」当成通过。
 */
const shouldRepair = (one) => salvageToolArguments(one.args, schemas.get(one.name) ?? { type: 'object' }) !== undefined;

const failures = [];
const knownGaps = [];
const ruleOf = (one, output) => {
	const close = output.find((chunk) => chunk.type === 'block-end' && chunk.index === one.index);
	if (close === undefined) return 'none';
	return close.block.arguments === one.args ? 'unchanged' : close.block.arguments.length < one.args.length ? 'trimmed' : 'closed';
};
for (const { one, output, blocks, finish } of settled) {
	const label = `${one.name}@${one.path.split('/').slice(-2, -1)[0]}#${one.index}`;
	// 一步里可能有多个并行工具调用，坏的只是其中**一个**；按 id 认人
	const calls = blocks.filter((block) => block.type === 'tool-call');
	const acted = ruleOf(one, output) !== 'none';
	const expected = shouldRepair(one);

	// 判据说修不了 → 插件必须一格不动地放行（终态仍是错误），这是等价于「没装本层」的边界
	if (!expected) {
		if (acted) failures.push(`${label}: 判据说修不了，插件却动了手（会造出假参数）`);
		else if (finish?.kind !== 'error') failures.push(`${label}: 原样放行时终态本应是 error，实际 ${JSON.stringify(finish)}`);
		else knownGaps.push(`${label}: 判据判为不可修（${one.args.length} 字节），按边界原样放行`);
		continue;
	}
	// 判据说可修 → 插件必须真的补了 block-end，且全链路必须过
	if (!acted) {
		failures.push(`${label}: 判据说可修，插件却没补 block-end`);
		continue;
	}
	if (calls.length === 0) {
		failures.push(`${label}: 组装后一个 tool-call 都没有`);
		continue;
	}
	const call = calls.find((block) => block.id === one.id);
	if (call === undefined) {
		failures.push(`${label}: 修补后找不到 id 为 ${JSON.stringify(one.id)} 的调用（现有 ${JSON.stringify(calls.map((block) => block.id))}）`);
		continue;
	}
	if (calls.filter((block) => block.id === one.id).length !== 1) failures.push(`${label}: 同一个 id 出现了多次，调用身份会冲突`);
	if (call.name !== one.name) failures.push(`${label}: name 变了（${JSON.stringify(call.name)}）`);
	let parsed;
	try {
		parsed = JSON.parse(call.arguments);
	} catch {
		failures.push(`${label}: 修补后的 arguments 仍不能 parse`);
		continue;
	}
	if (parsed === null || Array.isArray(parsed) || typeof parsed !== 'object') {
		failures.push(`${label}: 修补结果不是普通对象`);
		continue;
	}
	const schema = schemas.get(one.name);
	if (schema?.required !== undefined && schema.required.some((key) => !Object.hasOwn(parsed, key))) {
		failures.push(`${label}: 缺必填字段 ${JSON.stringify(schema.required)}`);
	}
	if (finish?.kind !== 'tool-calls') failures.push(`${label}: 终态是 ${JSON.stringify(finish)}，不是 tool-calls`);
	const closes = output.filter((chunk) => chunk.type === 'block-end' && chunk.index === one.index);
	if (closes.length !== 1) failures.push(`${label}: 该块应恰好补出 1 个 block-end，实际 ${closes.length}`);
}

const rules = settled.reduce((acc, { one, output }) => {
	const rule = ruleOf(one, output);
	acc[rule] = (acc[rule] ?? 0) + 1;
	return acc;
}, {});
console.log(`replay: ${selected.length} 个真实坏 attempt 走完「插件修补 → 宿主 Accumulator → 宿主 Assembler」`);
const strictCount = [...new Set(cases.map((one) => one.name))].filter((name) => schemas.has(name)).length;
const totalTools = new Set(cases.map((one) => one.name)).size;
console.log(`replay: schema ${strictCount}/${totalTools} 个工具用真实校验，其余宽松 {type:object}`);
console.log(`replay: 修补形态 ${JSON.stringify(rules)}`);
console.log(`replay: 已知未修（按边界原样放行，不算回归） ${knownGaps.length}`);
console.log(`replay: 失败 ${failures.length}`);
for (const failure of failures.slice(0, 10)) console.log(`  ✗ ${failure}`);
assert.equal(failures.length, 0, `有 ${failures.length} 个真实样本没走通全链路`);
console.log(`replay: 全部通过（修补 ${selected.length - knownGaps.length}/${selected.length - knownGaps.length}，已知未修 ${knownGaps.length} 个按设计放行）`);
