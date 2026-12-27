/**
 * 并发/过载兜底重试 —— 探针。
 *
 * 不起 dsh 运行时：直接 import index.js（本包零依赖），用假 ctx（logger / on / effect）
 * 与假 next() 驱动 agent/request-error 处理器。
 *
 * 覆盖：
 *   一、配置：默认值、未知键、非法值、正则非法、retryCodes 去重
 *   二、判据：并发/过载文本命中；404、defer/pending、rate limit 一律不命中（不抢 dsh-llm-retry 的预算）
 *   三、退避：单调、封顶、抖动区间
 *   四、处理器：retry 决策形状、按 turn:step 计数与清零、超限回退 next、
 *       非命中回退 next 并清零、调用前已 abort、等待期 abort 交回核心
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply, backoffDelay, name, resolveConfig, retryBudget, salvageToolArguments, shouldRetry, upstreamHandlesCode } from '../index.js';

/**
 * 拿宿主真实的 BlockAssembler 做交叉验证（不是自说自话的「我 parse 成功了」）。
 *
 * 这个包本身零依赖，所以 dsh-llm 不一定在；找不到就跳过这一小节并明说跳过了，
 * 而不是假装验证过。
 */
async function loadAssembler() {
	for (const spec of [
		'@deepseek-ai/dsh-llm/lib/types/assembler.js',
		'/home/dongasai/.npm/_npx/b86ed90107c62dab/node_modules/@deepseek-ai/dsh-llm/lib/types/assembler.js',
	]) {
		try {
			return (await import(spec)).BlockAssembler;
		} catch {
			/* 下一个候选 */
		}
	}
	return undefined;
}

const J = (value) => JSON.stringify(value);

// ── 一、配置 ─────────────────────────────────────────────────────────────────
{
	const defaults = resolveConfig();
	assert.equal(defaults.maxRetries, 5);
	assert.equal(defaults.initialDelayMs, 3000);
	assert.equal(defaults.maxDelayMs, 60000);
	assert.equal(defaults.jitterRatio, 0.2);
	assert.deepEqual(defaults.retryCodes, ['MALFORMED_RESPONSE'], '默认就要接住采样坏掉的工具参数 JSON');
	assert.deepEqual(defaults.maxRetriesByCode, { MALFORMED_RESPONSE: 4 }, '内置瞬态码带 4 次预算（3s→24s 约 45s）');
	assert.deepEqual(defaults.extraCodes, [], '使用方追加的码单独记');
	assert.deepEqual(defaults.extraPatterns, []);
	assert.equal(defaults.patterns.length, 12, '内置词表 12 条：7 条并发/过载 + 5 条上游流中断');
	assert.ok(defaults.patterns.every((p) => p instanceof RegExp && p.flags === 'i'), '每条都应是大小写不敏感的正则');

	assert.throws(() => resolveConfig({ maxRetires: 3 }), /未知配置项 "maxRetires"/);
	assert.throws(() => resolveConfig({ maxRetries: 1.5 }), /maxRetries/);
	assert.throws(() => resolveConfig({ maxRetries: -1 }), /maxRetries/);
	assert.throws(() => resolveConfig({ initialDelayMs: 0 }), /initialDelayMs/);
	assert.throws(() => resolveConfig({ initialDelayMs: 9000, maxDelayMs: 1000 }), /不能大于/);
	assert.throws(() => resolveConfig({ jitterRatio: 1.5 }), /jitterRatio/);
	assert.throws(() => resolveConfig({ retryCodes: [''] }), /retryCodes/);
	assert.throws(() => resolveConfig({ retryCodes: 'PI_AI_ERROR' }), /retryCodes/);
	assert.throws(() => resolveConfig({ extraPatterns: ['(unclosed'] }), /不是合法正则/);

	// 按码预算：内置瞬态码带 4 次预算；使用方加的键叠加在上；不得超过全局 maxRetries
	assert.deepEqual(resolveConfig().maxRetriesByCode, { MALFORMED_RESPONSE: 4 });
	assert.deepEqual(resolveConfig({ maxRetries: 5, maxRetriesByCode: { INVALID_REQUEST: 2 } }).maxRetriesByCode, {
		MALFORMED_RESPONSE: 4,
		INVALID_REQUEST: 2,
	});
	// 全局预算收窄时内置预算跟着收窄（按码只能更保守这条不变式在默认路径也不能破）
	assert.deepEqual(resolveConfig({ maxRetries: 1 }).maxRetriesByCode, { MALFORMED_RESPONSE: 1 });
	assert.deepEqual(resolveConfig({ maxRetries: 0 }).maxRetriesByCode, { MALFORMED_RESPONSE: 0 });
	// 使用方显式覆盖内置码的预算同样受全局上限约束
	assert.deepEqual(resolveConfig({ maxRetries: 3, maxRetriesByCode: { MALFORMED_RESPONSE: 3 } }).maxRetriesByCode, { MALFORMED_RESPONSE: 3 });
	assert.throws(() => resolveConfig({ maxRetriesByCode: [] }), /maxRetriesByCode/);
	assert.throws(() => resolveConfig({ maxRetriesByCode: { INVALID_REQUEST: -1 } }), /必须是非负安全整数/);
	assert.throws(() => resolveConfig({ maxRetriesByCode: { INVALID_REQUEST: 1.5 } }), /必须是非负安全整数/);
	assert.throws(() => resolveConfig({ maxRetriesByCode: { '': 1 } }), /键必须是非空失败码/);
	assert.throws(() => resolveConfig({ maxRetries: 2, maxRetriesByCode: { INVALID_REQUEST: 3 } }), /超过全局 maxRetries/);

	const withExtras = resolveConfig({
		maxRetries: 2,
		retryCodes: ['PI_AI_ERROR', 'PI_AI_ERROR'],
		extraPatterns: ['gateway busy'],
	});
	assert.equal(withExtras.maxRetries, 2);
	assert.deepEqual(withExtras.retryCodes, ['MALFORMED_RESPONSE', 'PI_AI_ERROR'], '使用方点名的码并进生效码表且去重');
	assert.deepEqual(withExtras.extraCodes, ['PI_AI_ERROR']);
	assert.equal(withExtras.patterns.length, defaults.patterns.length + 1);
	assert.ok(Object.isFrozen(withExtras));
	assert.ok(Object.isFrozen(withExtras.retryCodes));
	assert.ok(Object.isFrozen(withExtras.maxRetriesByCode));
}

// ── 二、判据 ─────────────────────────────────────────────────────────────────
{
	const settings = resolveConfig();
	const hit = (message, code = 'PI_AI_ERROR') => shouldRetry({ code, message }, settings);

	// 现场三种真实文本（取自 ~/.dsh/sessions 的 journal）
	assert.equal(hit('Concurrency limit exceeded for user, please retry later'), true, 'user 变体应命中');
	assert.equal(hit('Concurrency limit exceeded for account, please retry later'), true, 'account 变体应命中');
	assert.equal(hit('concurrency limit exceeded'), true);
	assert.equal(hit('Too many concurrent requests, slow down'), true);
	assert.equal(hit('The model is currently overloaded, please retry'), true);
	assert.equal(hit('Server busy, try again'), true);
	assert.equal(hit('max parallel limit reached'), true);

	// 族二「上游流中断」：五条全部逐字取自真实 journal，且全部是 PI_AI_ERROR + 0 次重试。
	// 这些措辞就是 report 里那类「直接停了、没重试」的现场文本。
	assert.equal(
		hit('[code=upstream_stream_interrupted] The response was interrupted. Please retry.'),
		true,
		'session-f20f452c（newapi-wending）中断措辞应命中',
	);
	assert.equal(hit('Upstream response stream was interrupted'), true, 'session-d8d2815b（agentied）应命中');
	// 不带 "stream" 字样的变体：只有「response … interrupted」那一条能接住，避免这条正则
	// 被前一条完全代劳（代劳了就等于没写，也没法用变红来验证它）。
	assert.equal(hit('Upstream response was interrupted before completion'), true, '只说 response 时也要命中');
	assert.equal(hit('Upstream HTTP/2 stream failed'), true, 'session-cd49e28d（http/2 流断）应命中');
	assert.equal(
		hit('model returned malformed tool_call output; please retry'),
		true,
		'session-e3917f9f（agentied）同因不同码，应命中',
	);
	assert.equal(
		hit('[code=upstream_error] The request could not be completed.'),
		true,
		'session-87523682（opendisign）上游不给话时也应命中',
	);

	// 不能让出去的：确定性的终态错误
	assert.equal(hit('404: {"message":"Invalid URL (GET /v1/chat/completions)"}', 'INVALID_REQUEST'), false, '配错 URL 不能重试');
	assert.equal(
		hit('pi-ai deferred response for model "x" is not supported'),
		false,
		'deferred 是确定性问题，即便码是 PI_AI_ERROR 也不该重试',
	);
	assert.equal(hit('pi-ai stream for model "x" ended pending'), false);
	assert.equal(hit('context length exceeded: 300000 > 262144'), false);
	assert.equal(hit(''), false);
	assert.equal(shouldRetry(undefined, settings), false);

	// 关键：不抢 dsh-llm-retry 的 RATE_LIMIT 预算
	assert.equal(
		hit('429: {"message":"Upstream rate limit exceeded, please retry later","type":"rate_limit_error"}', 'RATE_LIMIT'),
		false,
		'rate limit 文本不得命中（否则两层各退避一次，突破 provider 预算）',
	);
	assert.equal(hit('502: {"message":"Upstream request failed","type":"upstream_error"}', 'SERVER'), false);
	assert.equal(hit('504 <html><head><title>504 Gateway Time-out</title>'), false);

	// 同为「流断了」但上游已经归好码的措辞：那是 dsh-llm-retry 的 TRANSPORT / TIMEOUT 预算，
	// 本插件按文本再插一手就等于两次退避叠在一层里 —— 必须不命中。
	assert.equal(hit('Stream ended without finish_reason', 'TRANSPORT'), false, 'TRANSPORT 措辞不得命中');
	assert.equal(hit('Upstream stream terminated unexpectedly before completion', 'TRANSPORT'), false);
	assert.equal(hit('Connection error.: read ECONNRESET', 'TRANSPORT'), false);
	assert.equal(hit('pi-ai stream idle timeout after 300000ms', 'TIMEOUT'), false);
	assert.equal(hit('Streaming response failed: [502] error code: 502', 'SERVER'), false);
	assert.equal(
		hit('403: {"type":"server_error","message":"Upstream request failed: An active subscription is required"}', 'AUTH'),
		false,
		'鉴权类措辞里也有 "Upstream ... failed"，不能命中',
	);

	// 拓展配置：加码、加词
	const wide = resolveConfig({ retryCodes: ['PI_AI_ERROR'], extraPatterns: ['gateway busy'] });
	assert.equal(shouldRetry({ code: 'PI_AI_ERROR', message: 'whatever' }, wide), true, '显式列码时按码命中');
	assert.equal(shouldRetry({ code: 'PI_AI_ERROR', message: 'GATEWAY BUSY now' }, wide), true, '扩展词表不区分大小写');
	assert.equal(shouldRetry({ code: 'INVALID_REQUEST', message: '404 nope' }, wide), false, '未列出的码 + 未命中文本仍放行');
}

// ── 二（续一）、归属守卫：上游已负责的码不许再按文本插一手 ──────────────────
{
	const settings = resolveConfig();
	// dsh-llm-retry 的默认码表（`@deepseek-ai/dsh-llm/lib` 的 DEFAULT_RETRYABLE_CODES）
	const stdPolicy = { mode: 'normal', retryableCodes: ['EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'] };

	// 反例来自台账 pid 96162 的两行 `SERVER` `retry`：码是 SERVER（dsh-llm-retry 负责），
	// 文本里有 overloaded（本插件词表），于是两层各退避一次、共同啃 provider 的 20 次预算。
	const overloaded503 = '503: {"message":"system cpu overloaded (current: 93.8%, threshold: 90%)","type":"new_api_error","param":"","code":"system_cpu_overloaded"}';
	assert.equal(shouldRetry({ code: 'SERVER', message: overloaded503 }, settings), true, '无 policy 信息时按文本命中（旧行为）');
	assert.equal(
		shouldRetry({ code: 'SERVER', message: overloaded503 }, settings, stdPolicy),
		false,
		'上游码表里有 SERVER ⇒ 必须让路，否则同一个失败被两层各退避一次',
	);

	// 让路只发生在「码归上游」时：PI_AI_ERROR 不在任何默认码表里，文本命中仍必须接住，
	// 否则就退回到用户报的那个 bug（报错直接停了、一次都没重试）。
	assert.equal(
		shouldRetry({ code: 'PI_AI_ERROR', message: '[code=upstream_stream_interrupted] The response was interrupted. Please retry.' }, settings, stdPolicy),
		true,
		'PI_AI_ERROR 不在上游码表 ⇒ 让路守卫不得误伤流中断兜底',
	);
	assert.equal(
		shouldRetry({ code: 'PI_AI_ERROR', message: '[code=upstream_error] The request could not be completed.' }, settings, stdPolicy),
		true,
	);

	// 让路只对「文本判据」生效：显式点名是最强意图，使用方自己愿意背这个债。
	assert.equal(
		shouldRetry({ code: 'SERVER', message: overloaded503 }, resolveConfig({ retryCodes: ['SERVER'] }), stdPolicy),
		true,
		'显式列码盖过让路守卫',
	);

	// always 策略表示上游无条件重试任何失败 —— 更该让路。
	assert.equal(shouldRetry({ code: 'PI_AI_ERROR', message: 'stream was interrupted' }, settings, { mode: 'always' }), false, 'always 策略一律让路');

	// policy 缺失 / 形状不认识 ⇒ 当作「无人负责」，文本判据照旧生效（不能因为拿不到策略就放弃兜底）
	assert.equal(shouldRetry({ code: 'SERVER', message: overloaded503 }, settings, undefined), true, '无 policy ⇒ 无人负责');
	assert.equal(shouldRetry({ code: 'SERVER', message: overloaded503 }, settings, { mode: 'normal' }), true, 'policy 没写 retryableCodes ⇒ 无人负责');
	assert.equal(shouldRetry({ code: 'SERVER', message: overloaded503 }, settings, { mode: 'normal', retryableCodes: [] }), true, '空码表 ⇒ 无人负责');

	// 判据函数本身
	assert.equal(upstreamHandlesCode(stdPolicy, 'SERVER'), true);
	assert.equal(upstreamHandlesCode(stdPolicy, 'PI_AI_ERROR'), false);
	assert.equal(upstreamHandlesCode(stdPolicy, ''), false, '空码不算归属');
	assert.equal(upstreamHandlesCode({ mode: 'always' }, ''), true, 'always 不挑码');
	assert.equal(upstreamHandlesCode(undefined, 'SERVER'), false);
	assert.equal(upstreamHandlesCode({ mode: 'normal' }, 'SERVER'), false, '缺码表不算归属');
	assert.equal(upstreamHandlesCode({ mode: 'never' }, 'SERVER'), false, '未知 mode 不算归属');
}

// ── 二（续）、按码命中：采样期坏掉的工具参数 JSON ────────────────────────────
{
	const settings = resolveConfig();

	// 真实现场文本（2026-11-11 本工作区 journal，两次一模一样）
	const malformed =
		'Tool call "bash": Unexpected non-whitespace character after JSON at position 165 (line 1 column 166)\n\nReceived arguments:\n{"command": "ls"} {"command": "pwd"}';
	assert.equal(shouldRetry({ code: 'MALFORMED_RESPONSE', message: malformed }, settings), true, '码在默认表里即命中，不看文本');

	// 同一个码换成别的措辞也一样（判定按码，不按措辞——这是它比文本判据稳的地方）
	assert.equal(shouldRetry({ code: 'MALFORMED_RESPONSE', message: '完全不同的描述' }, settings), true);
	assert.equal(shouldRetry({ code: 'MALFORMED_RESPONSE', message: '' }, settings), true, '码命中时不需要文本');

	// 相邻但不同语义的码不能顺带命中
	assert.equal(shouldRetry({ code: 'INVALID_RESPONSE', message: malformed }, settings), false, 'INVALID_RESPONSE 默认不接（可能是稳定 bug）');
	assert.equal(shouldRetry({ code: 'STREAM_CLOSED', message: '' }, settings), false, 'STREAM_CLOSED 默认不接');
	assert.equal(shouldRetry({ code: 'UNSUPPORTED_CONTENT', message: '' }, settings), false);
	assert.equal(shouldRetry({ code: 'ABORTED', message: '' }, settings), false, '用户点了停止不能重试');

	// 预算：内置码窄，其它 0 命中的码不吃按码预算
	assert.equal(retryBudget({ code: 'MALFORMED_RESPONSE' }, settings), 4, '瞬态码补 4 次');
	assert.equal(retryBudget({ code: 'PI_AI_ERROR' }, settings), 5, '文本命中的失败走全局预算');

	// 配过 INVALID_REQUEST 又删掉 retryCodes：残留的预算键不能被非命中码吃到
	const leftovers = resolveConfig({ maxRetries: 5, maxRetriesByCode: { INVALID_REQUEST: 2 } });
	assert.equal(retryBudget({ code: 'INVALID_REQUEST' }, leftovers), 5, '码不在生效表里就别用它的窄预算');
	const named = resolveConfig({ retryCodes: ['INVALID_REQUEST'], maxRetriesByCode: { INVALID_REQUEST: 2 } });
	assert.equal(retryBudget({ code: 'INVALID_REQUEST' }, named), 2, '点名之后窄预算才生效');
}

// ── 三、退避 ─────────────────────────────────────────────────────────────────
{
	const settings = resolveConfig({ jitterRatio: 0, initialDelayMs: 1000, maxDelayMs: 5000 });
	const noJitter = () => 0.5;
	assert.deepEqual(
		[1, 2, 3, 4].map((retry) => backoffDelay(settings, retry, noJitter)),
		[1000, 2000, 4000, 5000],
		'指数退避并在 maxDelayMs 封顶',
	);

	const jittered = resolveConfig({ jitterRatio: 0.25, initialDelayMs: 1000, maxDelayMs: 10000 });
	const low = backoffDelay(jittered, 1, () => 0);
	const high = backoffDelay(jittered, 1, () => 1);
	assert.ok(low >= 750 && low <= 1250, `抖动下限应在 ±25% 内，实际 ${low}`);
	assert.ok(high >= 750 && high <= 1250, `抖动上限应在 ±25% 内，实际 ${high}`);
	assert.ok(low < high, '随机源两端应产生不同结果');

	const cap = resolveConfig({ jitterRatio: 1, initialDelayMs: 1000, maxDelayMs: 1000 });
	for (const value of [0, 0.5, 1]) {
		assert.ok(backoffDelay(cap, 1, () => value) <= 1000, '任何抖动都不得超过 maxDelayMs');
	}
}

// ── 四、处理器 ───────────────────────────────────────────────────────────────
{
	let warns = [];
	let disposers = [];
	const handlers = new Map();
	const ctx = {
		logger: {
			warn: (...args) => {
				warns.push(args);
			},
		},
		on: (type, handler) => {
			handlers.set(type, handler);
			return () => handlers.delete(type);
		},
		effect: (setup) => {
			disposers.push(setup());
		},
	};

	const naps = [];
	apply(
		ctx,
		{ maxRetries: 2, initialDelayMs: 1000, maxDelayMs: 4000, jitterRatio: 0 },
		{
			random: () => 0.5,
			sleep: async (delayMs) => {
				naps.push(delayMs);
				return true;
			},
		},
	);

	assert.ok(handlers.has('agent/request-error'), '必须挂在 agent/request-error 上');
	const handler = handlers.get('agent/request-error');
	assert.ok(disposers.length === 1, 'dispose 必须登记，否则插件卸载后仍在退避');

	const concurrency = { code: 'PI_AI_ERROR', message: 'Concurrency limit exceeded for user, please retry later' };
	const attempt = async (payload) => {
		let nextCalled = 0;
		const decision = await handler(payload, async () => {
			nextCalled += 1;
			return undefined;
		});
		return { decision, nextCalled };
	};

	const base = { turn: 1, step: 3, provider: 'agentied', signal: new AbortController().signal };

	// 第 1、2 次：兜底重试；第 3 次（等于 maxRetries）交回核心
	let out = await attempt({ ...base, failure: concurrency });
	assert.deepEqual(J(out), J({ decision: { kind: 'retry' }, nextCalled: 0 }), '首次失败应返回 retry 且不调 next');
	out = await attempt({ ...base, failure: concurrency });
	assert.deepEqual(J(out), J({ decision: { kind: 'retry' }, nextCalled: 0 }), '第二次同样 retry');
	out = await attempt({ ...base, failure: concurrency });
	assert.deepEqual(J(out), J({ decision: undefined, nextCalled: 1 }), '达到 maxRetries 后必须交回 next');
	assert.deepEqual(naps, [1000, 2000], `退避序列应为 1000/2000，实际 ${J(naps)}`);
	assert.equal(warns.length, 2, '每次兜底重试都要留一条 warn');
	assert.match(String(warns[0][0]), /llm-retry-guard/);
	assert.equal(warns[0][1], 'agentied', 'warn 应带 provider');
	assert.equal(warns[0][2], 1);
	assert.equal(warns[0][3], 2);

	// 换步 → 计数清零
	naps.length = 0;
	out = await attempt({ ...base, step: 4, failure: concurrency });
	assert.deepEqual(J(out), J({ decision: { kind: 'retry' }, nextCalled: 0 }), '新 step 应重新从第 1 次算');
	assert.deepEqual(naps, [1000]);

	// 非命中失败 → next 且清零（回到同一步也不延续旧计数）
	out = await attempt({ ...base, step: 4, failure: { code: 'INVALID_REQUEST', message: '404: {"message":"Invalid URL"}' } });
	assert.deepEqual(J(out), J({ decision: undefined, nextCalled: 1 }), '非命中失败必须原样放行');
	naps.length = 0;
	out = await attempt({ ...base, step: 4, failure: concurrency });
	assert.deepEqual(J(out), J({ decision: { kind: 'retry' }, nextCalled: 0 }), '非命中后计数应清零');
	assert.deepEqual(naps, [1000]);

	// 调用前已 abort → 不重试
	const aborted = new AbortController();
	aborted.abort();
	out = await attempt({ ...base, step: 9, failure: concurrency, signal: aborted.signal });
	assert.deepEqual(J(out), J({ decision: undefined, nextCalled: 1 }), 'signal 已 abort 时不得重试');

	// 流中断走完整处理器：判据命中 → 真的排退避 → 返回 retry（不是只测纯函数）
	// 这段文本就是用户报的那一例（session-f20f452c，provider newapi-wending）。
	naps.length = 0;
	out = await attempt({
		...base,
		step: 11,
		provider: 'newapi-wending',
		failure: {
			code: 'PI_AI_ERROR',
			message: '[code=upstream_stream_interrupted] The response was interrupted. Please retry.',
		},
	});
	assert.deepEqual(J(out), J({ decision: { kind: 'retry' }, nextCalled: 0 }), '流中断必须真的触发一次退避重试');
	assert.deepEqual(naps, [1000], '流中断走全局预算的首档退避');
	// 同一步再失败一次仍应重试（预算是 2），第二次退避翻倍
	naps.length = 0;
	out = await attempt({
		...base,
		step: 11,
		provider: 'newapi-wending',
		failure: {
			code: 'PI_AI_ERROR',
			message: '[code=upstream_stream_interrupted] The response was interrupted. Please retry.',
		},
	});
	assert.deepEqual(J(out), J({ decision: { kind: 'retry' }, nextCalled: 0 }), '流中断第二次仍 retry');
	assert.deepEqual(naps, [2000], '第二次退避翻倍');

	// 归属守卫走完整处理器：payload 带着 dsh-llm-retry 的策略时，
	// `503 system cpu overloaded`（码 SERVER、文本 overloaded）必须原样放行、一次都不退避。
	// 台账 pid 96162 有两行反证（本插件曾真的重试过它）。
	naps.length = 0;
	out = await attempt({
		...base,
		step: 12,
		failure: {
			code: 'SERVER',
			message: '503: {"message":"system cpu overloaded (current: 93.8%, threshold: 90%)","type":"new_api_error"}',
		},
		retryPolicy: { mode: 'normal', retryableCodes: ['EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'] },
	});
	assert.deepEqual(J(out), J({ decision: undefined, nextCalled: 1 }), '上游归 SERVER ⇒ 本插件必须放行');
	assert.deepEqual(naps, [], '放行时不得调度任何退避');

	// 同一个失败但 payload 没带策略（老版本 / provider 没配）：文本判据仍要接住，不能两边都不管
	naps.length = 0;
	out = await attempt({
		...base,
		step: 13,
		failure: {
			code: 'SERVER',
			message: '503: {"message":"system cpu overloaded (current: 93.8%, threshold: 90%)","type":"new_api_error"}',
		},
	});
	assert.deepEqual(J(out), J({ decision: { kind: 'retry' }, nextCalled: 0 }), '无策略信息时仍按文本接住');
	assert.deepEqual(naps, [1000]);
}

// ── 四（续）、等待期被 abort：把决策交回核心 ─────────────────────────────────
{
	const handlers = new Map();
	const ctx = {
		logger: { warn: () => {} },
		on: (type, handler) => {
			handlers.set(type, handler);
		},
		effect: () => {},
	};
	const controller = new AbortController();
	apply(
		ctx,
		{ maxRetries: 3, initialDelayMs: 1000, jitterRatio: 0 },
		{
			random: () => 0.5,
			sleep: async (delayMs, signals) => {
				controller.abort(); // 模拟等待期间用户点了停止
				return !signals.some((signal) => signal.aborted);
			},
		},
	);

	const out = await handlers.get('agent/request-error')(
		{ turn: 2, step: 1, provider: 'agentied', failure: { code: 'PI_AI_ERROR', message: 'Concurrency limit exceeded' }, signal: controller.signal },
		async () => 'NEXT',
	);
	// sleep 返回 false → 处理器返回 undefined（不是 {kind:'retry'}），核心按原失败收尾
	assert.equal(out, undefined, `等待期 abort 应返回 undefined，实际 ${J(out)}`);
}

// ── 四（续二）、按码预算：400 只试 2 次，并发限流仍用全局 5 次 ────────────────
{
	const handlers = new Map();
	const naps = [];
	const applies = [];
	apply(
		{
			logger: { warn: () => {} },
			on: (type, handler) => handlers.set(type, handler),
			effect: () => {},
		},
		{ retryCodes: ['INVALID_REQUEST'], maxRetries: 5, maxRetriesByCode: { INVALID_REQUEST: 2 }, initialDelayMs: 1000, maxDelayMs: 8000 },
		{
			random: () => 0.5,
			sleep: async (delayMs) => {
				naps.push(delayMs);
				return true;
			},
		},
	);
	const handler = handlers.get('agent/request-error');
	const attempt = async (failure) => {
		let nextCalled = 0;
		const decision = await handler(
			{ turn: 5, step: 1, provider: 'agentied', failure, signal: new AbortController().signal },
			async () => {
				nextCalled += 1;
			},
		);
		return { decision, nextCalled };
	};
	const invalid = { code: 'INVALID_REQUEST', message: '400: {"message":"invalid request","type":"invalid_request_error"}' };

	// 之前 INVALID_REQUEST 不会命中；配了 retryCodes 之后要命中，但只用 2 次预算
	assert.deepEqual(J(await attempt(invalid)), J({ decision: { kind: 'retry' }, nextCalled: 0 }), '第 1 次应重试');
	assert.deepEqual(J(await attempt(invalid)), J({ decision: { kind: 'retry' }, nextCalled: 0 }), '第 2 次应重试');
	assert.deepEqual(J(await attempt(invalid)), J({ decision: undefined, nextCalled: 1 }), '预算 2 用完必须交回核心');
	assert.deepEqual(naps, [1000, 2000], `400 只该退避两次，实际 ${J(naps)}`);

	// 同一个插件里，并发限流不该被 400 的窄预算带窄
	naps.length = 0;
	const concurrency = { code: 'PI_AI_ERROR', message: 'Concurrency limit exceeded for user, please retry later' };
	for (let i = 0; i < 3; i += 1) {
		assert.deepEqual(J(await attempt(concurrency)), J({ decision: { kind: 'retry' }, nextCalled: 0 }), `并发限流第 ${i + 1} 次仍应重试（全局 5 次预算）`);
	}
	assert.equal(naps.length, 3, '并发限流不受 INVALID_REQUEST 的 2 次预算影响');
	assert.deepEqual(applies, []);
}

// ── 四（续三）、默认路径：MALFORMED_RESPONSE 开箱即重试，且补 4 次 ──────────
{
	const handlers = new Map();
	const naps = [];
	// 不传 config（等同 profile 里只写 mountFile 的最简用法）
	apply(
		{
			logger: { warn: () => {} },
			on: (type, handler) => handlers.set(type, handler),
			effect: () => {},
		},
		{},
		{
			random: () => 0.5,
			sleep: async (delayMs) => {
				naps.push(delayMs);
				return true;
			},
		},
	);
	const handler = handlers.get('agent/request-error');
	const attempt = async (failure) => {
		let nextCalled = 0;
		const decision = await handler(
			{ turn: 7, step: 1, provider: 'opendisign', failure, signal: new AbortController().signal },
			async () => {
				nextCalled += 1;
			},
		);
		return { decision, nextCalled };
	};
	const malformed = {
		code: 'MALFORMED_RESPONSE',
		message: 'Tool call "bash": Unexpected non-whitespace character after JSON at position 165 (line 1 column 166)\n\nReceived arguments:\n{"command": "ls"}{"command": "pwd"}',
	};

	for (let i = 0; i < 4; i += 1) {
		assert.deepEqual(J(await attempt(malformed)), J({ decision: { kind: 'retry' }, nextCalled: 0 }), `第 ${i + 1} 次必须重试`);
	}
	assert.deepEqual(J(await attempt(malformed)), J({ decision: undefined, nextCalled: 1 }), '默认预算 4 用完交回核心');
	assert.deepEqual(naps, [3000, 6000, 12000, 24000], `默认退避应为 3s→6s→12s→24s，实际 ${J(naps)}`);

	// 相邻码在默认路径上必须原样放行（不能把确定性失败重试掉）
	naps.length = 0;
	for (const code of ['INVALID_RESPONSE', 'STREAM_CLOSED', 'UNSUPPORTED_CONTENT', 'ABORTED', 'CONTEXT_WINDOW_EXCEEDED']) {
		assert.deepEqual(J(await attempt({ code, message: '' })), J({ decision: undefined, nextCalled: 1 }), `${code} 默认不应重试`);
	}
	assert.deepEqual(naps, [], '这些码一次都不该退避');

	// 换 turn 同 step / 换 step 同 turn 都要各自重新记账
	assert.deepEqual(J(await attempt(malformed)), J({ decision: { kind: 'retry' }, nextCalled: 0 }), '非命中之后计数已清零，同一步可以重新开始');
	assert.deepEqual(J(await attempt(malformed)), J({ decision: { kind: 'retry' }, nextCalled: 0 }));
	assert.deepEqual(J(await attempt(malformed)), J({ decision: { kind: 'retry' }, nextCalled: 0 }));
	assert.deepEqual(J(await attempt(malformed)), J({ decision: { kind: 'retry' }, nextCalled: 0 }));
	assert.deepEqual(J(await attempt(malformed)), J({ decision: undefined, nextCalled: 1 }), '第二次循环同样只补 4 次');
	const recycled = await handler(
		{ turn: 8, step: 1, provider: 'opendisign', failure: malformed, signal: new AbortController().signal },
		async () => 'NEXT',
	);
	assert.deepEqual(J(recycled), J({ kind: 'retry' }), '换 turn 是另一步，预算重新给');
}

// ── 五、真实 sleep 的可中断性（用极小延时跑真实定时器）─────────────────────
{
	const { sleep } = await import('../index.js');
	assert.equal(await sleep(1, []), true, '无 signal 时正常休息完');

	const stop = new AbortController();
	const started = Date.now();
	const pending = sleep(5000, [stop.signal]);
	setTimeout(() => stop.abort(), 5);
	assert.equal(await pending, false, 'abort 应让等待立即返回 false');
	assert.ok(Date.now() - started < 1000, 'abort 后不应等满 5 秒');

	const already = new AbortController();
	already.abort();
	assert.equal(await sleep(5000, [already.signal]), false, '进来就 abort 的 signal 应立即返回 false');
}

// ── 五（续）、挂载心跳 ───────────────────────────────────────────────────────
{
	assert.equal(resolveConfig({ mountFile: '/tmp/x.mount' }).mountFile, '/tmp/x.mount');
	assert.equal(resolveConfig({ mountFile: false }).mountFile, undefined, 'false 关闭心跳');
	assert.equal(resolveConfig().mountFile, undefined, '缺省不写心跳');
	assert.throws(() => resolveConfig({ mountFile: '' }), /mountFile/);
	assert.throws(() => resolveConfig({ mountFile: 123 }), /mountFile/);

	const dir = mkdtempSync(join(tmpdir(), 'retry-guard-heartbeat-'));
	const mountFile = join(dir, 'mounted.json');
	const handlers = new Map();
	const ctx = {
		logger: { warn: () => {} },
		on: (type, handler) => {
			handlers.set(type, handler);
		},
		effect: () => {},
	};
	apply(ctx, { mountFile, maxRetries: 7, initialDelayMs: 1500, maxDelayMs: 30000 });
	assert.ok(existsSync(mountFile), '配置 mountFile 后 apply 必须落一行心跳');
	const heartbeat = JSON.parse(readFileSync(mountFile, 'utf8'));
	assert.equal(heartbeat.name, 'llm-retry-guard');
	assert.equal(heartbeat.pid, process.pid);
	assert.equal(heartbeat.maxRetries, 7);
	assert.equal(heartbeat.initialDelayMs, 1500);
	assert.ok(!Number.isNaN(Date.parse(heartbeat.at)), 'at 应是合法 ISO 时间');
	assert.ok(handlers.has('agent/request-error'), '心跳不能影响接线');

	// 心跳写不进去不能反过来搞挂插件：选一个目录路径当文件
	const broken = { ...ctx, on: (type, handler) => handlers.set(type, handler) };
	apply(broken, { mountFile: dir }, { sleep: async () => true, random: () => 0.5 });
	assert.ok(handlers.has('agent/request-error'), '写心跳失败时仍必须完成接线');

	rmSync(dir, { recursive: true, force: true });
}

// ── 五（续二）、决策台账：每次决策都要留下一行可 grep 的证据 ─────────────────
{
	assert.equal(resolveConfig({ decisionFile: '/tmp/x.ndjson' }).decisionFile, '/tmp/x.ndjson');
	assert.equal(resolveConfig({ decisionFile: false }).decisionFile, undefined, 'false 关闭台账');
	assert.equal(resolveConfig().decisionFile, undefined, '缺省不写台账');
	assert.throws(() => resolveConfig({ decisionFile: '' }), /decisionFile/);
	assert.throws(() => resolveConfig({ decisionFile: 123 }), /decisionFile/);

	const dir = mkdtempSync(join(tmpdir(), 'retry-guard-decisions-'));
	const decisionFile = join(dir, 'decisions.ndjson');
	const handlers = new Map();
	apply(
		{
			logger: { warn: () => {} },
			on: (type, handler) => handlers.set(type, handler),
			effect: () => {},
		},
		{ decisionFile, initialDelayMs: 1000, maxDelayMs: 8000, jitterRatio: 0 },
		{ random: () => 0.5, sleep: async () => true },
	);
	const handler = handlers.get('agent/request-error');
	const malformed = { code: 'MALFORMED_RESPONSE', message: 'Unexpected non-whitespace character after JSON' };
	const call = (failure, position = { turn: 3, step: 2 }, retryPolicy) =>
		handler({ ...position, provider: 'opendisign', failure, retryPolicy, signal: new AbortController().signal }, async () => undefined);

	// 预算 4 次全部重试 → 4 条 retry + 1 条 budget-exhausted；随后非命中码留 passed-through
	for (let i = 0; i < 4; i += 1) await call(malformed);
	await call(malformed);
	await call({ code: 'INVALID_RESPONSE', message: 'nope' });

	const rows = readFileSync(decisionFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
	assert.equal(rows.length, 6, `应当 6 行台账，实际 ${rows.length}`);
	assert.deepEqual(
		rows.map((row) => row.outcome),
		['retry', 'retry', 'retry', 'retry', 'budget-exhausted', 'passed-through'],
		'台账顺序要能还原决策过程',
	);
	assert.deepEqual(
		rows.slice(0, 4).map((row) => row.attempt),
		[1, 2, 3, 4],
		'每次重试记第几次',
	);
	assert.deepEqual(
		rows.slice(0, 4).map((row) => row.delayMs),
		[1000, 2000, 4000, 8000],
		'台账要记实际退避毫秒数（含封顶）',
	);
	for (const row of rows) {
		assert.equal(row.code, row.outcome === 'passed-through' ? 'INVALID_RESPONSE' : 'MALFORMED_RESPONSE');
		assert.equal(row.provider, 'opendisign');
		assert.equal(row.pid, process.pid);
		assert.ok(!Number.isNaN(Date.parse(row.at)), 'at 应是合法 ISO 时间');
	}
	assert.equal(rows[4].budget, 4, '预算耗尽那行要写明预算，才能区分「没进钩子」与「用满预算」');

	// 让路守卫也要留下痕迹：否则事后看台账只见到 passed-through，
	// 分不清「判据没认出来」和「上游已经接手、本插件主动让路」。
	await call({ code: 'SERVER', message: '503: {"message":"system cpu overloaded","type":"new_api_error"}' }, { turn: 4, step: 1 }, {
		mode: 'normal',
		retryableCodes: ['EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'],
	});
	const guarded = readFileSync(decisionFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).at(-1);
	assert.equal(guarded.outcome, 'passed-through');
	assert.equal(guarded.upstream, true, '让路那行要写明 upstream:true');
	assert.equal(guarded.code, 'SERVER');

	// 台账写不进去不能反过来搞挂插件：选一个目录路径当文件
	const brokenHandlers = new Map();
	apply(
		{
			logger: { warn: () => {} },
			on: (type, handler) => brokenHandlers.set(type, handler),
			effect: () => {},
		},
		{ decisionFile: dir, initialDelayMs: 1000, jitterRatio: 0 },
		{ random: () => 0.5, sleep: async () => true },
	);
	const brokenDecision = await brokenHandlers.get('agent/request-error')(
		{ turn: 4, step: 1, provider: 'opendisign', failure: malformed, signal: new AbortController().signal },
		async () => undefined,
	);
	assert.deepEqual(J(brokenDecision), J({ kind: 'retry' }), '台账写失败时仍必须返回 retry');

	rmSync(dir, { recursive: true, force: true });
}

// ── 六、参数修补纯函数：对着真实坏样本判真假 ────────────────────────────────
{
	// 真实坏样本：逐字节取自 ~/.dsh/sessions journal 里 assistant/attempt 的流。
	// 它们的形态（粘几个值、断在哪、断在哪个括号里）就是线上采样坏掉时的样子，
	// 所以修补规则只能拿它们当判据，不能拿手写的假数据当判据。
	const GET_COMMENTS = {
		tool: 'mcp__emlog__get_comments',
		schema: {"type":"object","properties":{"id":{"type":"number","description":"The ID of the article"},"page":{"type":"number","description":"Page number for paginated comments (requires backend pagination enabled)"}},"required":["id"],"additionalProperties":false,"$schema":"http://json-schema.org/draft-07/schema#"},
		source: 'call_00_e8txhzxy2ae2jrusoeqk4juj',
		args: '{"id": 1}{"count": 5}',
	};
	const GET_ARTICLE = {
		tool: 'mcp__emlog__get_article',
		schema: {"type":"object","properties":{"id":{"type":"number","description":"The ID of the article to retrieve"},"password":{"type":"string","description":"Password for protected articles"}},"required":["id"],"additionalProperties":false,"$schema":"http://json-schema.org/draft-07/schema#"},
		source: 'call_00_6hq38pwolo7x1lz8202wk6ya',
		args: '{"id": 4}{"command": "cd /tmp/work && rm -f tmp_upload/logo.png && ls -la tmp_upload", "description": "Clean temp image file"}',
	};
	const READ = {
		tool: 'read',
		schema: {"type":"object","properties":{"file_path":{"type":"string","description":"Path to read, resolved by the filesystem backend."},"offset":{"type":"number","description":"1-based first line to return. Defaults to 1."},"limit":{"type":"number","description":"Maximum number of lines to return. Defaults to 2000."}},"required":["file_path"]},
		source: 'call_00_yxv9dqd0kzu68xc0wp9gylpr',
		args: '{"file_path": "AiWork/tmp/batch/add_batch.py"}{"file_path": "AiWork/tmp/batch/add100.py"}',
	};
	const TERMINAL = {
		tool: 'sidebar_terminal_write',
		schema: {"type":"object","properties":{"id":{"type":"string","description":"Terminal id or title as reported by sidebar_terminal_list. Optional when the Session has exactly one terminal."},"text":{"type":"string","description":"Literal characters to type. Do NOT put control characters here (\\r, \\u001b, etc.) — they are stripped before this tool runs; use `keys` instead."},"keys":{"type":"array","items":{"type":"string"},"description":"Named keys to press, in order. Case-insensitive. Supported: enter, escape/esc, tab, shift+tab, backspace, up, down, left, right, home, end, pageup, pagedown, delete, ctrl+c, ctrl+d, ctrl+l, ctrl+u, ctrl+a, ctrl+e, ctrl+w, ctrl+z."},"submit":{"type":"boolean","description":"Append Enter after the payload. Defaults to true when only `text` is provided, false for key-only sends. Set submit:false when `keys` already includes Enter, or when navigating (up/down) without selecting."}},"required":[],"additionalProperties":false},
		source: 'call_00_xb9yd4fpwnrphfd3unhue6wx',
		args: '{"id": "log-check", "keys": ["ls", "Enter"], "submit": false}{"activate": true, "name": "workflow"}',
	};
	const DISCOVERY = {
		tool: 'tool_discovery',
		schema: {"type":"object","properties":{"query":{"type":"string","description":"Name fragment or natural-language intent, e.g. \"mail\" or \"管理定时提醒\"."},"name":{"type":"string","description":"Exact tool name; takes precedence over query."},"activate":{"type":"boolean","description":"Load the matched tool (exact `name`, or the only match) into this session."},"limit":{"type":"number","description":"Maximum matches to return (default 10, clamped to 20)."}},"additionalProperties":false},
		source: 'call_00_3ixfqyo25stfyv8y7gv8tql8',
		args: '{"name": "mcp__qbittorrent__set_file_priority", "activate": true}{"query": "set_file_priority 文件优先级 选择性下载", "activate": true}',
	};
	const UPDATE_ARTICLE = {
		tool: 'mcp__emlog__update_article',
		schema: {"type":"object","properties":{"id":{"type":"number","description":"The ID of the article to update"},"title":{"type":"string","description":"The new title of the article"},"content":{"type":"string","description":"The new content of the article"},"excerpt":{"type":"string","description":"The new excerpt/summary"},"cover":{"type":"string","description":"The new cover image URL"},"sort_id":{"type":"number","description":"The new category ID"},"tags":{"type":"string","description":"New comma-separated tags"},"draft":{"type":"string","enum":["y","n"],"description":"Whether to save as draft (y) or publish (n). If not specified and the article is currently a draft, it will remain as a draft."}},"required":["id","title"],"additionalProperties":false,"$schema":"http://json-schema.org/draft-07/schema#"},
		source: 'call_00_ro1zt6fxwhqvr6m1t9pdoncc',
		args: '{"id": 4, "title": "NewAPI 文档站 Logo（图片本地化测试）", "content": "<p>测试 emlog 图片本地化：图片先下载到本地，再通过 emlog 上传接口落到站点自己的 uploadfile 目录，正文引用站内地址，不远程外链。</p>\\n<p><img src=\\"http://192.168.0.10:8080/content/uploadfile/202611/10fd1794926953.png\\" alt=\\"NewAPI logo\\" width=\\"512\\" height=\\"512\\" /></p>\\n<p>原图地址：https://docs.newapi.pro/assets/logo.png</p>\\n<p>图片来源：NewAPI 官方文档站资源，512×512 PNG（RGBA）。</p>", "excerpt": "emlog 图片本地化测试：NewAPI 文档站 logo，下载到本地后上传至站点 uploadfile 目录，正文使用站内地址。</excerpt>\\n<tags>测试,图片本地化,emlog</tags>\\n</mcp__emlog__update_article>',
	};
	// 用户线上报的 pwsh 粘连样本（2026-11-19，position 256 = 第一个完整值的结尾）。
	// schema 逐字取自 dsh-tool-pwsh 的注册代码（required 是 command + description 两个键）。
	const PWSH = {
		tool: 'pwsh',
		schema: {"type":"object","properties":{"description":{"type":"string","required":true},"command":{"type":"string","required":true},"timeoutMs":{"type":"number"},"workdir":{"type":"string"},"run_in_background":{"type":"boolean"}},"required":["command","description"]},
		source: 'call_00_gb54936',
		args: '{"command": "$gb=[System.Text.Encoding]::GetEncoding(54936); $s=$gb.GetString([System.IO.File]::ReadAllBytes(\'local_docs\\\\DEV.s.md\')); $i=$s.LastIndexOf(\'2026-11-19 10:50\'); $s.Substring($i-40, 260)", "description": "Verify appended entry header readable"}{"command": "git status --short; echo \'--- diff stat ---\'; git diff --stat", "description": "Check git status for this batch"}',
	};
	// 用户线上报的那个 grep 粘连样本（2026-11-19，position 47 = 第一个完整值的结尾）。
	// 两个值都是同一个工具的参数，只是搜的目录不同（app / config）——
	// 这正是「同一工具被并发调了两次、参数被拼进同一段文本」的样子。
	const GREP = {
		tool: 'grep',
		schema: {"type":"object","properties":{"pattern":{"type":"string","description":"Regular expression to search for (ripgrep syntax)."},"path":{"type":"string","description":"File or directory to search. Defaults to the session workspace; a relative path resolves against it."},"include":{"type":"string","description":"One glob filter for which files to search (e.g. \"*.ts\", \"*.{js,jsx}\"). Not a list; negation is not supported."}},"required":["pattern"]},
		source: 'call_00_3tm11j75gv3mr6yhd7qvdgqb',
		args: '{"pattern": "campus|yq-tabs|院区", "path": "app"}{"pattern": "campus|yq-tabs", "path": "config"}',
	};

	// 配置项：默认开，非布尔值报错
	assert.equal(resolveConfig().salvage, true, '就地修补默认开启（比多等 45 秒重试有用）');
	assert.equal(resolveConfig({ salvage: false }).salvage, false);
	assert.throws(() => resolveConfig({ salvage: 'yes' }), /salvage/);
	assert.throws(() => resolveConfig({ salvage: 1 }), /salvage/);

	// ── 规则一：粘连（201/220 个真实坏缓冲的形态）→ 取第一个完整值 ────────────
	{
		const repair = salvageToolArguments(GET_COMMENTS.args, GET_COMMENTS.schema);
		assert.ok(repair, '把两个对象粘在一起必须能修');
		assert.equal(repair.rule, 'glued');
		assert.equal(repair.arguments, '{"id": 1}', '修补结果只保留第一个完整值，字节原样');
		assert.deepEqual(repair.value, { id: 1 });
		assert.equal(repair.droppedValues, 1, '要记下丢了几个多余的完整值');
		assert.ok(Object.isFrozen(repair), '修补结果要冻结，防止下游改坏');

		// 取第一个值是硬规则：第二个值里的键一个都不许漏进来
		for (const case_ of [READ, TERMINAL, DISCOVERY, GET_ARTICLE]) {
			const repaired = salvageToolArguments(case_.args, case_.schema);
			assert.ok(repaired, `${case_.tool} 的粘连样本必须能修`);
			assert.equal(repaired.rule, 'glued', `${case_.tool} 应判成 glued`);
			const keys = Object.keys(repaired.value);
			// 第一个值在原文里的位置：粘连处就是 `}{`
			const boundary = case_.args.indexOf('}{');
			const firstSlice = case_.args.slice(0, boundary + 1);
			assert.deepEqual(keys, Object.keys(JSON.parse(firstSlice)), `${case_.tool} 的键必须只来自第一个值`);
			assert.equal(repaired.arguments, firstSlice, `${case_.tool} 修补结果必须是第一个值的**原文切片**（空格、转义一律不改）`);
			assert.equal(JSON.parse(repaired.arguments).constructor, Object, '修补结果必须是对象，不能是数组');
		}

		// 跨工具污染（read 的参数后面粘了 bash 的参数）也只认 read 自己的那一份
		const polluted = salvageToolArguments(GET_ARTICLE.args, GET_ARTICLE.schema);
		assert.deepEqual(polluted.value, { id: 4 }, '第二个值来自别的工具（bash 的 command/description）要被整段丢掉');

		// 线上报的那一例：两个值都是 grep 的合法参数（只是 path 不同），仍只取第一个
		const grep = salvageToolArguments(GREP.args, GREP.schema);
		assert.ok(grep, '用户线上报的 grep 粘连样本必须能修');
		assert.equal(grep.rule, 'glued');
		assert.deepEqual(grep.value, { pattern: 'campus|yq-tabs|院区', path: 'app' }, '只保留第一个值（path=app），第二个值整段丢掉');
		assert.equal(grep.droppedValues, 1);
		// 报错位置就是第一个值的结尾，修补结果必须正好是那一段（不许多一个字节）
		assert.equal(grep.arguments.length, 47, `报错 position 47 就是第一个值的长度，实际 ${grep.arguments.length}`);
		assert.equal(grep.arguments, GREP.args.slice(0, 47), '修补结果 = 报错位置之前的那一段原文');

		// 同一波线上报的 pwsh 一例：两个都是完整的 pwsh 调用，position 256 = 第一个值的长度
		const pwsh = salvageToolArguments(PWSH.args, PWSH.schema);
		assert.ok(pwsh, '用户线上报的 pwsh 粘连样本必须能修');
		assert.equal(pwsh.rule, 'glued');
		assert.equal(pwsh.droppedValues, 1, '后一个完整的 pwsh 调用被丢掉（下一步模型会自己重发）');
		assert.equal(pwsh.arguments.length, 256, `报错 position 256 就是第一个值的长度，实际 ${pwsh.arguments.length}`);
		assert.equal(pwsh.arguments, PWSH.args.slice(0, 256), '修补结果 = 报错位置之前的那一段原文');
		assert.deepEqual(pwsh.value, JSON.parse(PWSH.args.slice(0, 256)), '留下的是「验证表头」那条命令');
		assert.ok(pwsh.value.command.startsWith('$gb=[System.Text.Encoding]::GetEncoding(54936)'), '第一条命令原样不动');
		assert.ok(!pwsh.value.command.includes('git status'), '第二条命令一个字节都不许漏进来');
	}

	// ── 规则二：未闭合（6/220 个）→ 只在尾部补引号补括号 ────────────────────
	{
		const repair = salvageToolArguments(UPDATE_ARTICLE.args, UPDATE_ARTICLE.schema);
		assert.ok(repair, '断在字符串中间的样本必须能修');
		assert.equal(repair.rule, 'unterminated');
		assert.deepEqual(Object.keys(repair.value), ['id', 'title', 'content', 'excerpt'], '捞回来的键就是模型已经写完的那些');
		assert.equal(repair.droppedValues, 0, '未闭合规则不丢任何值');
		assert.ok(repair.arguments.endsWith('"}'), `补齐后应以「闭合引号 + 闭合对象」结尾，实际 ${J(repair.arguments.slice(-8))}`);
		// 字节保真：正文里合法的 <title>/</...> 不许被当成协议残片切掉
		assert.ok(repair.arguments.includes('</mcp__emlog__update_article>'), '末尾那段 HTML 是正文内容，必须原样保留（不做标记截断）');
		assert.equal(repair.value.title, 'NewAPI 文档站 Logo（图片本地化测试）');
		assert.ok(repair.value.content.startsWith('<p>测试 emlog 图片本地化'), '正文一字不改');

		// 括号类型要按扫描时的顺序补：数组先 ] 再 }
		const partialArray = '"keys": ["ls", "Enter"';
		const fixed = salvageToolArguments(`{"id": "t1", ${partialArray}`, TERMINAL.schema);
		assert.ok(fixed, '断在数组里的样本要能补 `]` 再补 `}`');
		assert.deepEqual(fixed.value, { id: 't1', keys: ['ls', 'Enter'] });
		assert.ok(fixed.arguments.endsWith('"]}'), `补齐顺序接错就会解析失败，实际结尾 ${fixed.arguments.slice(-6)}`);

		// 悬着转义符：奇数个反斜杠要先吃掉，否则补出来的引号被转义
		const danglingBackslash = '{"id": "t2", "text": "abc\\';
		const fixedEscape = salvageToolArguments(danglingBackslash, TERMINAL.schema);
		assert.ok(fixedEscape, '尾部悬着反斜杠也要能补');
		assert.deepEqual(fixedEscape.value, { id: 't2', text: 'abc' });
	}

	// ── 判据：修不了就返回 undefined（宁可修不好，也不要修错）───────────────
	{
		const rejects = [
			['参数已经合法（长度只有 1 个值）', '{"id": 1}', GET_COMMENTS.schema],
			['空串', '', GET_COMMENTS.schema],
			['纯空白', '   \n ', GET_COMMENTS.schema],
			['非字符串', 42, GET_COMMENTS.schema],
			['第一个值是数组不是对象', '[1, 2][3, 4]', GET_COMMENTS.schema],
			['第一个值是字符串', '"abc"{"id": 1}', GET_COMMENTS.schema],
			['粘连的第二个值不是完整 JSON', '{"id": 1}xyz{', GET_COMMENTS.schema],
			['只有一个值后面跟垃圾', '{"id": 1}garbage', GET_COMMENTS.schema],
			['粘连之后还有第三个垃圾尾巴', '{"id": 1}{"page": 2}xyz', GET_COMMENTS.schema],
			['第一个值本身过不了 schema（id 应是数字）', '{"id": "1"}{"page": 2}', GET_COMMENTS.schema],
			['第一个值多出 schema 不允许的键', '{"id": 1, "count": 5}', GET_COMMENTS.schema],
			['必填键缺失', '{"title": "x"}{"id": 1}', UPDATE_ARTICLE.schema],
			['抄出来的值不在 enum 里', '{"id": 1, "draft": "maybe', UPDATE_ARTICLE.schema],
			['未闭合但缺必填 title', '{"id": 4, "content": "abc', UPDATE_ARTICLE.schema],
			['断在值的冒号后面（不是能补的形状）', '{"id": 4, "title": ', UPDATE_ARTICLE.schema],
			['断在逗号后面（append-only 补不出来，只能交回重试）', '{"id": "t1", "keys": ["ls", ', TERMINAL.schema],
			['多出来的右括号（坏在别处，不该硬补）', '{"id": 1}}', GET_COMMENTS.schema],
			['括号类型对不上', '{"id": 1]', GET_COMMENTS.schema],
			['schema 不是对象', '{"id": 1}{"count": 5}', undefined],
			['schema 是数组', '{"id": 1}{"count": 5}', []],
			['schema 为 null', '{"id": 1}{"count": 5}', null],
		];
		for (const [why, raw, schema] of rejects) {
			assert.equal(salvageToolArguments(raw, schema), undefined, `应拒绝：${why}`);
		}

		// 长度上限：正好 200000 字节还能修，多 1 字节就放弃（代价必须可预期）
		const atLimit = `{"id": 1}${' '.repeat(200_000 - 21)}{"count": 5}`;
		assert.equal(atLimit.length, 200_000);
		assert.ok(salvageToolArguments(atLimit, GET_COMMENTS.schema), '上限以内的长输入应照修');
		const overLimit = `{"id": 1}${' '.repeat(200_000 - 20)}{"count": 5}`;
		assert.equal(overLimit.length, 200_001);
		assert.equal(salvageToolArguments(overLimit, GET_COMMENTS.schema), undefined, '超过上限直接放弃');

		// 纯函数契约：不抛异常、可重复调用、结果一样
		for (const value of [null, undefined, 0, {}, [], '{{{', '[[[[']) {
			assert.doesNotThrow(() => salvageToolArguments(value, GET_COMMENTS.schema));
		}
		assert.deepEqual(
			J(salvageToolArguments(UPDATE_ARTICLE.args, UPDATE_ARTICLE.schema)),
			J(salvageToolArguments(UPDATE_ARTICLE.args, UPDATE_ARTICLE.schema)),
			'同一个输入两次结果必须一致（下游可能重放）',
		);
	}

	// ── 修完的东西要真的能被 BlockAssembler 认出来（不是自说自话）────────────
	{
		const BlockAssembler = await loadAssembler();
		if (BlockAssembler === undefined) {
			console.log('probe: 跳过 BlockAssembler 交叉验证（本机找不到 @deepseek-ai/dsh-llm）');
		} else {
			for (const fixture of [GET_COMMENTS, READ, UPDATE_ARTICLE]) {
				const repair = salvageToolArguments(fixture.args, fixture.schema);
				assert.ok(repair);
				const assembler = new BlockAssembler();
				const chunks = [
					{ type: 'block-start', index: 0, blockType: 'tool-call' },
					{ type: 'tool-call-delta', index: 0, id: fixture.source, name: fixture.tool, argumentsDelta: fixture.args },
					{ type: 'usage', usage: { inputTokens: 10, outputTokens: 20 } },
					{ type: 'block-end', index: 0, block: { type: 'tool-call', id: fixture.source, name: fixture.tool, arguments: repair.arguments } },
					{ type: 'finish', reason: { kind: 'tool-calls' } },
				];
				for (const chunk of chunks) assembler.push(chunk);
				const blocks = assembler.blocks();
				assert.equal(blocks.length, 1);
				assert.equal(blocks[0].type, 'tool-call');
				assert.equal(blocks[0].id, fixture.source, 'id 必须保留（调用身份靠它）');
				assert.equal(blocks[0].name, fixture.tool);
				assert.equal(blocks[0].arguments, repair.arguments, 'block-end 里的参数不能被 assembler 用 delta 拼回去');
				assert.deepEqual(JSON.parse(blocks[0].arguments), repair.value, '下游 parse 出来的就是修补值');
				assert.deepEqual(assembler.finish, { kind: 'tool-calls' }, '修好之后终态必须是 tool-calls，否则 core 仍按失败收尾');
			}
		}
	}
}

// ── 七、llm/stream 监听：透传优先，只在修得好时补一个 block-end ───────────────
{
	const GET_COMMENTS_FIXTURE = {
		tool: 'mcp__emlog__get_comments',
		schema: {"type":"object","properties":{"id":{"type":"number","description":"The ID of the article"},"page":{"type":"number","description":"Page number for paginated comments (requires backend pagination enabled)"}},"required":["id"],"additionalProperties":false,"$schema":"http://json-schema.org/draft-07/schema#"},
		source: 'call_00_e8txhzxy2ae2jrusoeqk4juj',
		args: '{"id": 1}{"count": 5}',
	};
	const READ_FIXTURE = {
		tool: 'read',
		schema: {"type":"object","properties":{"file_path":{"type":"string","description":"Path to read, resolved by the filesystem backend."},"offset":{"type":"number","description":"1-based first line to return. Defaults to 1."},"limit":{"type":"number","description":"Maximum number of lines to return. Defaults to 2000."}},"required":["file_path"]},
		source: 'call_00_yxv9dqd0kzu68xc0wp9gylpr',
		args: '{"file_path": "AiWork/tmp/batch/add_batch.py"}{"file_path": "AiWork/tmp/batch/add100.py"}',
	};
	const tools = [GET_COMMENTS_FIXTURE, READ_FIXTURE].map((f) => ({ name: f.tool, description: '', parameters: f.schema }));

	const tokens = (text) => {
		const pieces = [];
		for (let i = 0; i < text.length; i += 7) pieces.push(text.slice(i, i + 7));
		return pieces;
	};
	const textPart = [
		{ type: 'block-start', index: 0, blockType: 'text' },
		{ type: 'text-delta', index: 0, text: '我先把这两个文件的参数念一遍。' },
		{ type: 'block-end', index: 0, block: { type: 'text', text: '我先把这两个文件的参数念一遍。' } },
	];
	const closedCall = (index, args = '{"file_path":"AGENTS.md"}') => [
		{ type: 'block-start', index, blockType: 'tool-call' },
		...tokens(args).map((argumentsDelta) => ({ type: 'tool-call-delta', index, id: 'call_ok', name: 'read', argumentsDelta })),
		{ type: 'block-end', index, block: { type: 'tool-call', id: 'call_ok', name: 'read', arguments: args } },
	];
	const openCall = (index, fixture) => [
		{ type: 'block-start', index, blockType: 'tool-call' },
		...tokens(fixture.args).map((argumentsDelta) => ({ type: 'tool-call-delta', index, id: fixture.source, name: fixture.tool, argumentsDelta })),
	];
	const usagePart = [{ type: 'usage', usage: { inputTokens: 1200, outputTokens: 88 } }];
	const malformedFinish = (tool = GET_COMMENTS_FIXTURE.tool) => [{
		type: 'finish',
		reason: {
			kind: 'error',
			failure: {
				code: 'MALFORMED_RESPONSE',
				message: `Tool call "${tool}": Unexpected non-whitespace character after JSON at position 9 (line 1 column 10)\n\nReceived arguments:\n{"id": 1}{"count": 5}`,
			},
		},
	}];
	/** 线上坏采样的一般形状：文本块 + 一个正常闭合的工具 + 一个参数坏掉、**没有** block-end 的工具 + usage + error finish。 */
	const brokenStream = (fixture = GET_COMMENTS_FIXTURE) => [
		...textPart,
		...closedCall(1),
		...openCall(2, fixture),
		...usagePart,
		...malformedFinish(fixture.tool),
	];

	const makeContext = () => {
		const handlers = new Map();
		const warns = [];
		const ctx = {
			logger: { warn: (...args) => warns.push(args) },
			on: (type, handler) => handlers.set(type, handler),
			effect: () => {},
		};
		return { ctx, handlers, warns };
	};
	/** 用假 next() 驱动一次 llm/stream 监听，并断言 next() 只被调用一次。 */
	const drive = async (handler, chunks, options = {}) => {
		const yielded = [];
		const source = (async function* () {
			for (const chunk of chunks) yield chunk;
		})();
		let nextCalls = 0;
		const wrapped = handler(
			{ provider: 'opendisign', model: 'deepseek-v4.1-flash-eco', tools, ...options },
			() => {
				nextCalls += 1;
				return source;
			},
		);
		assert.equal(nextCalls, 1, '监听必须只调一次 next()（waterfall 的 next 第二次调用会抛）');
		for await (const chunk of wrapped) yielded.push(chunk);
		nextCalls = 0;
		return yielded;
	};

	// 接线：salvage 开着才挂 llm/stream，关掉就完全不挂（零侵入）
	{
		const on = makeContext();
		apply(on.ctx, { salvage: true });
		assert.ok(on.handlers.has('llm/stream'), 'salvage 开启时必须挂 llm/stream');
		assert.ok(on.handlers.has('agent/request-error'), '重试那一路不能因为修补而丢');

		const off = makeContext();
		apply(off.ctx, { salvage: false });
		assert.ok(!off.handlers.has('llm/stream'), 'salvage:false 必须完全不挂（否则白扣一个 finish）');
	}

	// 成功流：一个 chunk 都不能变（连顺序都不能）
	{
		const { ctx, handlers } = makeContext();
		apply(ctx, {});
		const input = [...textPart, ...closedCall(1), ...usagePart, { type: 'finish', reason: { kind: 'stop' } }];
		const output = await drive(handlers.get('llm/stream'), input);
		assert.deepEqual(output, input, '正常结束的流必须逐 chunk 原样透传');
	}

	// 坏采样：补一个 block-end + 换成 tool-calls，前面所有 chunk 一字不动
	{
		const { ctx, handlers, warns } = makeContext();
		apply(ctx, {});
		const input = brokenStream();
		const output = await drive(handlers.get('llm/stream'), input);
		assert.equal(output.length, input.length + 1, '应把 error finish 换成 block-end + tool-calls（净 +1）');
		assert.deepEqual(output.slice(0, -2), input.slice(0, -1), '错误终态之前的 chunk 必须原样保留（用户看到的输出不变）');
		const close = output[output.length - 2];
		assert.equal(close.type, 'block-end');
		assert.equal(close.index, 2, '补的必须是那个没闭合的块');
		assert.equal(close.block.type, 'tool-call');
		assert.equal(close.block.id, GET_COMMENTS_FIXTURE.source, 'id 必须沿用适配器给的，不能另起一个');
		assert.equal(close.block.name, 'mcp__emlog__get_comments');
		assert.equal(close.block.arguments, '{"id": 1}', 'block-end 里放的必须是修补后的参数');
		assert.deepEqual(output[output.length - 1], { type: 'finish', reason: { kind: 'tool-calls' } });
		assert.equal(output.filter((chunk) => chunk.type === 'finish').length, 1, '终态只能有一个');
		assert.equal(warns.length, 1, '修补成功要留下一条 warn（logger 是唯一实时观测通道）');
		assert.match(warns[0][0], /就地修补/);
	}

	// 用户 2026-11-19 线上报的那一例，走完整条链路（监听 → 宿主组装）
	{
		const GREP_FIXTURE = {
			tool: 'grep',
			schema: {"type":"object","properties":{"pattern":{"type":"string"},"path":{"type":"string"},"include":{"type":"string"}},"required":["pattern"]},
			source: 'call_00_campus',
			args: '{"pattern": "campus|yq-tabs|院区", "path": "app"}{"pattern": "campus|yq-tabs", "path": "config"}',
		};
		const { ctx, handlers, warns } = makeContext();
		apply(ctx, {});
		const input = [
			{ type: 'block-start', index: 0, blockType: 'tool-call' },
			{ type: 'tool-call-delta', index: 0, id: GREP_FIXTURE.source, name: 'grep', argumentsDelta: GREP_FIXTURE.args },
			...usagePart,
			{ type: 'finish', reason: { kind: 'error', failure: { code: 'MALFORMED_RESPONSE', message: 'Tool call "grep": Unexpected non-whitespace character after JSON at position 47 (line 1 column 48)' } } },
		];
		const output = await drive(
			handlers.get('llm/stream'),
			input,
			{ tools: [{ name: 'grep', description: '', parameters: GREP_FIXTURE.schema }] },
		);
		const close = output.find((chunk) => chunk.type === 'block-end');
		assert.ok(close, '用户这例必须补出 block-end');
		assert.equal(close.block.arguments, GREP_FIXTURE.args.slice(0, 47), '补出来的参数就是报错位置 47 之前那一段');
		assert.deepEqual(JSON.parse(close.block.arguments), { pattern: 'campus|yq-tabs|院区', path: 'app' });
		assert.deepEqual(output.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } }, '终态要换成 tool-calls，这次调用才会真的执行');
		assert.equal(warns.length, 1, '线上这一例必须留下一条修补记录');

		// 再用宿主的 BlockAssembler 认一遍：下游拿到的确实是一次正常工具调用
		const BlockAssembler = await loadAssembler();
		if (BlockAssembler !== undefined) {
			const assembler = new BlockAssembler();
			for (const chunk of output) assembler.push(chunk);
			const blocks = assembler.blocks();
			const call = blocks.find((block) => block.type === 'tool-call');
			assert.equal(call.id, GREP_FIXTURE.source);
			assert.equal(call.name, 'grep');
			assert.deepEqual(JSON.parse(call.arguments), { pattern: 'campus|yq-tabs|院区', path: 'app' });
			assert.deepEqual(assembler.finish, { kind: 'tool-calls' }, '组装器看到的终态必须是正常结束');
		}
	}

	// 同一波线上报的 pwsh 一例，也走完整条链路
	{
		const PWSH_FIXTURE = {
			tool: 'pwsh',
			schema: {"type":"object","properties":{"command":{"type":"string"},"description":{"type":"string"}},"required":["command","description"]},
			source: 'call_00_gb54936e2e',
			args: '{"command": "$gb=[System.Text.Encoding]::GetEncoding(54936); $s=$gb.GetString([System.IO.File]::ReadAllBytes(\'local_docs\\\\DEV.s.md\')); $i=$s.LastIndexOf(\'2026-11-19 10:50\'); $s.Substring($i-40, 260)", "description": "Verify appended entry header readable"}{"command": "git status --short; echo \'--- diff stat ---\'; git diff --stat", "description": "Check git status for this batch"}',
		};
		const { ctx, handlers, warns } = makeContext();
		apply(ctx, {});
		const input = [
			{ type: 'block-start', index: 0, blockType: 'tool-call' },
			{ type: 'tool-call-delta', index: 0, id: PWSH_FIXTURE.source, name: 'pwsh', argumentsDelta: PWSH_FIXTURE.args },
			...usagePart,
			{ type: 'finish', reason: { kind: 'error', failure: { code: 'MALFORMED_RESPONSE', message: 'Tool call "pwsh": Unexpected non-whitespace character after JSON at position 256 (line 1 column 257)' } } },
		];
		const output = await drive(
			handlers.get('llm/stream'),
			input,
			{ tools: [{ name: 'pwsh', description: '', parameters: PWSH_FIXTURE.schema }] },
		);
		const close = output.find((chunk) => chunk.type === 'block-end');
		assert.ok(close, 'pwsh 这例必须补出 block-end');
		assert.equal(close.block.arguments.length, 256, '补出来的参数正好是报错位置 256 之前那一段');
		assert.deepEqual(JSON.parse(close.block.arguments), JSON.parse(PWSH_FIXTURE.args.slice(0, 256)), '补出来的是一条完整的「验证表头」调用');
		assert.deepEqual(output.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } });
		assert.equal(warns.length, 1);
	}

	// 各种「拿不准」都必须原样放行（交回重试）
	{
		const { ctx, handlers, warns } = makeContext();
		apply(ctx, {});
		const stream = handlers.get('llm/stream');
		const unchanged = [
			['aborted（用户点了停止，不是坏采样）', [...textPart, ...openCall(2, GET_COMMENTS_FIXTURE), { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'aborted' } } }]],
			['别的失败码（TRANSPORT 不该被修补）', [...textPart, ...openCall(2, GET_COMMENTS_FIXTURE), ...usagePart, { type: 'finish', reason: { kind: 'error', failure: { code: 'TRANSPORT', message: 'socket hang up' } } }]],
			['两个坏缓冲（无法判定该信哪个）', [...textPart, ...openCall(2, GET_COMMENTS_FIXTURE), ...openCall(3, READ_FIXTURE), ...usagePart, ...malformedFinish()]],
			['工具不在请求的工具表里（拿不到 schema）', [...textPart, ...openCall(2, { ...GET_COMMENTS_FIXTURE, tool: 'not_in_request' }), ...usagePart, ...malformedFinish()]],
			['坏缓冲没有 id（合成出来下游无法认领）', [...textPart, ...openCall(2, { ...GET_COMMENTS_FIXTURE, source: '' }), ...usagePart, ...malformedFinish()]],
			['坏缓冲没有工具名', [...textPart, ...openCall(2, { ...GET_COMMENTS_FIXTURE, tool: '' }), ...usagePart, ...malformedFinish()]],
			['参数修不回来（第一个值过不了 schema）', [...textPart, ...openCall(2, { ...GET_COMMENTS_FIXTURE, args: '{"id": "x"}{"count": 5}' }), ...usagePart, ...malformedFinish()]],
			['所有块都已闭合（没有可补的 close）', [...textPart, ...closedCall(1), ...closedCall(2, '{"file_path":"x.md"}'), ...usagePart, ...malformedFinish('read')]],
			['流结束但没有 finish（适配器协议没走完）', [...textPart, ...openCall(2, GET_COMMENTS_FIXTURE), ...usagePart]],
			['空流', []],
		];
		for (const [why, input] of unchanged) {
			const output = await drive(stream, input);
			assert.deepEqual(output, input, `应原样放行：${why}`);
		}
		assert.equal(warns.length, 0, '放行路径不该说自己修补过');
	}

	// 上游抛错不是坏采样：原样往上抛（且已经吐出去的 chunk 不能吞掉）
	{
		const { ctx, handlers } = makeContext();
		apply(ctx, {});
		const boom = new Error('adapter exploded');
		const source = (async function* () {
			yield { type: 'block-start', index: 0, blockType: 'text' };
			throw boom;
		})();
		const wrapped = handlers.get('llm/stream')({ provider: 'opendisign', model: 'x', tools }, () => source);
		const seen = [];
		await assert.rejects(async () => {
			for await (const chunk of wrapped) seen.push(chunk);
		}, (error) => error === boom, '必须抛原始错误，不能包装、不能吞掉');
		assert.equal(seen.length, 1, '抛错前已经产出的 chunk 应已交付');
	}

	// 流来源不是合法的 Chunk 也不该被插件搞挂（脏数据只影响判定，不影响透传）
	{
		const { ctx, handlers } = makeContext();
		apply(ctx, {});
		const junk = [null, undefined, 42, 'abc', { type: 'tool-call-delta' }, { type: 'block-end', index: 2, block: null }];
		const input = [...junk, { type: 'finish', reason: { kind: 'stop' } }];
		const output = await drive(handlers.get('llm/stream'), input);
		assert.deepEqual(output, input, '脏 chunk 必须原样透传');
	}
}

// ── 八、真实 cordis 瀑布：上面的假 ctx 只是契约，这一节拿真 Context 复核 ──────
//
// 第七节用的是手搓 ctx，只能证明「处理器按约定工作」。真正的风险在接缝本身：
// waterfall 把监听器排在 next() 之前、参数是 [...args, next]、以及「监听器直接返回
// 自己的流」到底合不合法。找得到 @deepseek-ai/cordis 就用真货跑一遍，找不到就明说跳过。
{
	const loadCordis = async () => {
		for (const spec of [
			'@deepseek-ai/cordis',
			'/home/dongasai/.npm/_npx/b86ed90107c62dab/node_modules/@deepseek-ai/cordis/lib/index.js',
		]) {
			try {
				const module = await import(spec);
				if (typeof module.Context === 'function') return module.Context;
			} catch {
				/* 下一个候选 */
			}
		}
		return undefined;
	};
	const Context = await loadCordis();
	if (Context === undefined) {
		console.log('probe: 跳过真实 cordis 瀑布复核（本机找不到 @deepseek-ai/cordis）');
	} else {
		const dir = mkdtempSync(join(tmpdir(), 'retry-guard-cordis-'));
		try {
			const ctx = new Context();
			apply(ctx, { mountFile: join(dir, 'mount'), decisionFile: join(dir, 'decisions.jsonl') });
			// 真瀑布要求事件名后跟参数、最后一个是 next；inner 就是「下层行为」
			const innerOf = (chunks) => async function* () {
				for (const chunk of chunks) yield chunk;
			};
			const driveReal = async (options, chunks) => {
				const output = [];
				for await (const chunk of ctx.waterfall(ctx, 'llm/stream', options, innerOf(chunks))) output.push(chunk);
				return output;
			};

			// 1) 正常流：真瀑布下也必须逐 chunk 原样返回（监听器只是返回 next() 的结果）
			const okStream = [
				{ type: 'block-start', index: 0, blockType: 'text' },
				{ type: 'text-delta', index: 0, text: '好' },
				{ type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } },
				{ type: 'finish', reason: { kind: 'stop' } },
			];
			assert.deepEqual(
				await driveReal({ provider: 'opendisign', model: 'm', tools: [] }, okStream),
				okStream,
				'真实瀑布下正常流必须原样透传（监听器不得改写）',
			);

			// 2) 坏采样：真瀑布下也必须补出 block-end + tool-calls
			const tools = [
				{ name: 'read', parameters: { type: 'object', properties: { file_path: { type: 'string' }, limit: { type: 'number' } }, required: ['file_path'] } },
			];
			const brokenStream = [
				{ type: 'block-start', index: 0, blockType: 'tool-call' },
				{ type: 'tool-call-delta', index: 0, id: 'call_00_real', name: 'read', argumentsDelta: '{"file_path": "a.py"}{"limit": 5}' },
				{ type: 'usage', usage: { inputTokens: 5, outputTokens: 6 } },
				{ type: 'finish', reason: { kind: 'error', failure: { code: 'MALFORMED_RESPONSE', message: 'Tool call "read": Unexpected non-whitespace character after JSON at position 22 (line 1 column 23)' } } },
			];
			const repaired = await driveReal({ provider: 'opendisign', model: 'm', tools }, brokenStream);
			assert.equal(repaired.length, brokenStream.length + 1, '修补只该多一个 block-end，别的不增不减');
			assert.deepEqual(repaired.slice(0, 3), brokenStream.slice(0, 3), '修补前的 chunk 必须一字不改');
			const close = repaired[3];
			assert.equal(close.type, 'block-end');
			assert.equal(close.index, 0);
			assert.equal(close.block.type, 'tool-call');
			assert.equal(close.block.id, 'call_00_real', 'id 必须沿用流里那个');
			assert.equal(close.block.arguments, '{"file_path": "a.py"}', '只留第一个完整值');
			assert.deepEqual(repaired[4], { type: 'finish', reason: { kind: 'tool-calls' } }, '终态必须换掉');

			// 3) 真 waterfall 回放给宿主的组装器：下游拿到真的是可执行的一次调用
			const BlockAssembler = await loadAssembler();
			if (BlockAssembler !== undefined) {
				const assembler = new BlockAssembler();
				for (const chunk of repaired) assembler.push(chunk);
				const blocks = assembler.blocks();
				assert.equal(blocks.length, 1);
				assert.equal(blocks[0].type, 'tool-call');
				assert.equal(blocks[0].id, 'call_00_real');
				assert.deepEqual(JSON.parse(blocks[0].arguments), { file_path: 'a.py' });
				assert.deepEqual(assembler.finish, { kind: 'tool-calls' });
			}

			// 4) 真实瀑布下台账与心跳都是真文件
			const rows = readFileSync(join(dir, 'decisions.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
			assert.equal(rows.length, 1, '真瀑布下也应只写一行 salvaged');
			assert.equal(rows[0].outcome, 'salvaged');
			assert.equal(rows[0].tool, 'read');
			assert.equal(rows[0].rule, 'glued');
			const heartbeat = JSON.parse(readFileSync(join(dir, 'mount'), 'utf8'));
			assert.equal(heartbeat.salvage, true, '心跳必须写明修补层是开的');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
}

// ── 九、salvaged 台账：修好了要能拿 grep 证明 ────────────────────────────────
{
	const GET_COMMENTS_FIXTURE = {
		tool: 'mcp__emlog__get_comments',
		schema: {"type":"object","properties":{"id":{"type":"number","description":"The ID of the article"},"page":{"type":"number","description":"Page number for paginated comments (requires backend pagination enabled)"}},"required":["id"],"additionalProperties":false,"$schema":"http://json-schema.org/draft-07/schema#"},
		source: 'call_00_e8txhzxy2ae2jrusoeqk4juj',
		args: '{"id": 1}{"count": 5}',
	};
	const tools = [{ name: GET_COMMENTS_FIXTURE.tool, description: '', parameters: GET_COMMENTS_FIXTURE.schema }];
	const failing = {
		type: 'finish',
		reason: { kind: 'error', failure: { code: 'MALFORMED_RESPONSE', message: 'Tool call "mcp__emlog__get_comments": Unexpected non-whitespace character after JSON at position 9 (line 1 column 10)' } },
	};
	const broken = [
		{ type: 'block-start', index: 0, blockType: 'tool-call' },
		{ type: 'tool-call-delta', index: 0, id: GET_COMMENTS_FIXTURE.source, name: GET_COMMENTS_FIXTURE.tool, argumentsDelta: GET_COMMENTS_FIXTURE.args },
		{ type: 'usage', usage: { inputTokens: 1200, outputTokens: 88 } },
		failing,
	];
	const OK_STREAM = [
		{ type: 'block-start', index: 0, blockType: 'text' },
		{ type: 'text-delta', index: 0, text: '好的' },
		{ type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } },
		{ type: 'finish', reason: { kind: 'stop' } },
	];

	const run = async (handler, chunks) => {
		const out = [];
		const source = (async function* () {
			for (const chunk of chunks) yield chunk;
		})();
		const wrapped = handler({ provider: 'opendisign', model: 'deepseek-v4.1-flash-eco', tools }, () => source);
		for await (const chunk of wrapped) out.push(chunk);
		return out;
	};

	const dir = mkdtempSync(join(tmpdir(), 'retry-guard-salvage-'));
	const decisionFile = join(dir, 'decisions.ndjson');
	const handlers = new Map();
	const warns = [];
	const ctx = {
		logger: { warn: (...args) => warns.push(args) },
		on: (type, handler) => handlers.set(type, handler),
		effect: () => {},
	};
	apply(ctx, { decisionFile });

	const output = await run(handlers.get('llm/stream'), broken);
	assert.deepEqual(output[output.length - 1], { type: 'finish', reason: { kind: 'tool-calls' } });

	const rows = readFileSync(decisionFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
	assert.equal(rows.length, 1, `透传和修补合起来应当只留 1 行台账，实际 ${rows.length}`);
	const row = rows[0];
	assert.equal(row.outcome, 'salvaged');
	assert.equal(row.code, 'MALFORMED_RESPONSE', '台账里的码要和重试那一路同名，才能对齐 journal');
	assert.equal(row.tool, 'mcp__emlog__get_comments', '必须记清是哪个工具的参数坏了');
	assert.equal(row.index, 0, '记块序号，便于回放定位');
	assert.equal(row.rule, 'glued', '记用了哪条规则');
	assert.equal(row.droppedValues, 1, '记丢了几个多余值');
	assert.equal(row.argumentsBytes, 9, '记修补后参数字节数');
	assert.equal(row.provider, 'opendisign');
	assert.equal(row.model, 'deepseek-v4.1-flash-eco');
	assert.equal(row.pid, process.pid);
	assert.ok(!Number.isNaN(Date.parse(row.at)), 'at 应是合法 ISO 时间');
	assert.match(row.message, /position 9/, '把原始错误文本留在台账里，方便归因');

	// 透传路径不写行（台账只记「真动手了」，不能拿它当流水账）
	await run(handlers.get('llm/stream'), OK_STREAM);
	assert.equal(readFileSync(decisionFile, 'utf8').trim().split('\n').length, 1, '没修补就不该有新行');

	// 台账写不进去不能反过来搞挂修补：选一个目录路径当文件
	{
		const brokenHandlers = new Map();
		apply(
			{
				logger: { warn: () => {} },
				on: (type, handler) => brokenHandlers.set(type, handler),
				effect: () => {},
			},
			{ decisionFile: dir },
		);
		const still = await run(brokenHandlers.get('llm/stream'), broken);
		assert.deepEqual(still[still.length - 1], { type: 'finish', reason: { kind: 'tool-calls' } }, '台账写失败时仍必须完成修补');
	}

	// 心跳里要能看出这一层是开着的：不然「修了没修」只能靠猜
	assert.equal(resolveConfig({ mountFile: '/tmp/x.mount', salvage: false }).salvage, false);

	rmSync(dir, { recursive: true, force: true });
}

// ── 八（续）、0.4.0 的 agent/request-finish ─────────────────────────────────
{
	const handlers = new Map();
	const naps = [];
	apply(
		{ logger: { warn: () => {} }, on: (type, handler) => handlers.set(type, handler), effect: () => {} },
		{ maxRetries: 1, initialDelayMs: 1000, maxDelayMs: 2000, jitterRatio: 0 },
		{ random: () => 0.5, sleep: async (delayMs) => { naps.push(delayMs); return true; } },
	);
	assert.ok(handlers.has('agent/request-finish'), '0.4.0 的失败请求事件也必须挂上');
	const finish = handlers.get('agent/request-finish');
	let nextCalled = 0;
	let out = await finish(
		{ turn: 1, step: 3, config: { provider: 'agentied' }, reason: { kind: 'stop' }, signal: new AbortController().signal },
		async () => {
			nextCalled += 1;
			return undefined;
		},
	);
	assert.equal(out, undefined, '成功结束的请求必须原样放行');
	assert.equal(nextCalled, 1);
	assert.deepEqual(naps, [], '成功结束不得触发重试');
	nextCalled = 0;
	out = await finish(
		{ turn: 1, step: 3, config: { provider: 'agentied' }, reason: { kind: 'error', failure: { code: 'PI_AI_ERROR', message: 'Concurrency limit exceeded for user, please retry later' } }, signal: new AbortController().signal },
		async () => {
			nextCalled += 1;
			return undefined;
		},
	);
	assert.deepEqual(J(out), J({ kind: 'retry' }), '失败请求应按 reason.failure 进入重试');
	assert.equal(nextCalled, 0);
	assert.deepEqual(naps, [1000], '重试仍走原有退避');
}

// ── 九、导出面 ───────────────────────────────────────────────────────────────
assert.equal(name, 'llm-retry-guard');
assert.equal(typeof apply, 'function');
assert.equal(typeof upstreamHandlesCode, 'function', '归属守卫是可复用纯函数，要能单独导出');

console.log('probe: llm-retry-guard 全部通过');
