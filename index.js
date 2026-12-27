/**
 * @module @dongasai/dsh-llm-retry-guard
 *
 * **兜底重试：给「本会终止整轮、但其实再试一次就好」的失败补上退避重试。**
 *
 * 本插件接三类上游漏判：
 *
 *   1. **按失败码**（内置 `MALFORMED_RESPONSE`）：
 *      适配器在流里直接抛的「这一次采样坏了」，码不在 `dsh-llm-retry` 的
 *      `retryableCodes` 表里，于是整轮终止。典型现场：模型把两次工具调用的
 *      参数 JSON 粘成一个（`{...}{...}`，解析报
 *      `Unexpected non-whitespace character after JSON`）→ `MALFORMED_RESPONSE`。
 *      这不是请求体的问题，同一条请求重发一次通常就正常。
 *   2. **按文本：并发/过载词表** —— 网关把并发限流报成一句带不出码的纯文本。
 *   3. **按文本：上游流中断词表**（v0.5.0 新增）—— 传输层把流掐断，适配器
 *      归不出类、落到兜底码 `PI_AI_ERROR`，而该码同样不在任何默认码表里。
 *      现场文本：`[code=upstream_stream_interrupted] The response was interrupted.
 *      Please retry.`（`~/.dsh/sessions/--data2-game-rts-BevyDemo2--/
 *      session-f20f452c-…`，provider `newapi-wending`，台账 `passed-through`、
 *      `attempt:0`、journal 里该 step 的 `llm/retry` 事件数 = 0）。
 *
 * 两类码命中（1）与文本命中（2、3）的默认预算都比全局更保守（见「按码预算」），
 * 因为重发未必救得回来。
 *
 * 确定性失败（`404`、`UNSUPPORTED_*`、`context length`、`deferred`、`pending`）
 * 一律不碰，保持核心的终态判定。
 *
 * ## 一、为什么需要它
 *
 * 上游网关把并发限流报成纯文本，pi-ai 适配器只按**错误文本**归类
 * （`@deepseek-ai/dsh-llm-pi-ai` 的 `classifyPiAiError`）：
 *
 *   - `429: {"message":"Upstream rate limit exceeded..."}` → `RATE_LIMIT`（会重试）
 *   - `Concurrency limit exceeded for user, please retry later` → 一个关键词都不中，
 *     落到兜底 `PI_AI_ERROR`
 *
 * 而 `@deepseek-ai/dsh-llm-retry` 只重试 provider 自己的
 * `retryableCodes`（默认 `EMPTY_RESPONSE / RATE_LIMIT / SERVER / TIMEOUT / TRANSPORT`），
 * `PI_AI_ERROR` 不在表里 → 一次都不重试，整轮直接失败。实测日志：
 *
 *   assistant/attempt finish {failure:{code:"PI_AI_ERROR", message:"Concurrency limit exceeded..."}}
 *   turn/end {kind:"error"}
 *   同一会话里 llm/retry 事件数 = 0
 *
 * 并发限流本身是**等一下再来**就好的瞬态错误，语义上等价 429，只是措辞没被覆盖。
 *
 * ### 一（续）、流中断为什么也落到同一个坑（v0.5.0 补）
 *
 * `classifyPiAiError` 的分支顺序是 AUTH → QUOTA → RATE_LIMIT → INVALID_REQUEST →
 * SERVER(`\b5\d\d\b`) → TIMEOUT → TRANSPORT（关键词是
 * `stream ended (before|without)` / `network` / `ECONN` / `other side closed` …）。
 * **没有「流被中断」这一支**，所以下面这些真实文本全部落到兜底 `PI_AI_ERROR`：
 *
 *   - `[code=upstream_stream_interrupted] The response was interrupted. Please retry.`
 *     （newapi-wending，2026-12-07T12:37，turn 5 step 28）
 *   - `Upstream response stream was interrupted`（agentied）
 *   - `Upstream HTTP/2 stream failed`（dsh_tool_discovery 会话）
 *   - `model returned malformed tool_call output; please retry`（tms / agentied）
 *   - `[code=upstream_error] The request could not be completed.`（opendisign）
 *
 * 五条的共同点：都是**上游把连接掐了**、请求体没问题，重发一次就好；而
 * `PI_AI_ERROR` 不在 `dsh-llm-retry` 的默认 `retryableCodes` 里 → `return next()`
 * → 整轮失败。实测 census（663 个会话文件、159 次失败）里 `PI_AI_ERROR` 占 23 次，
 * 台账里全是 `passed-through`。这就是「报错直接停了、一次都没重试」的来源。
 *
 * pi-ai 自己其实**有**一套可重试措辞表（`@earendil-works/pi-ai/dist/utils/retry.js`
 * 的 `RETRYABLE_PROVIDER_ERROR_PATTERN`，含 `stream was interrupted`、
 * `http/?2 stream failed`、`unable to forward upstream` 等），但 dsh 的适配器
 * 一次都没调用它（`grep isRetryableAssistantError` 在 `dsh-llm-pi-ai` 里 0 命中）。
 * 上游这个缺口本插件没法从根上补（见「二」），只能在文本层接住。
 *
 * ## 二、为什么是插件，而不是改依赖
 *
 * 改 `node_modules` 里的 `classifyPiAiError` 有效但会被升级覆盖（dsh 跑在
 * `~/.npm/_npx/<hash>/`，换版本就是新目录）。而 agent loop 在失败处派发
 * `agent/request-error` 瀑布，**payload 里带着完整 failure**，返回
 * `{ kind: 'retry' }` 就重试本步（dsh-agent-loop `dispatch.waterfall` 后
 * `if (action?.kind !== 'retry') throw ...; continue`）。这是公开扩展点，
 * 本包代码住在 profile 里，dsh 升级不动它。
 *
 * ## 三、与 dsh-llm-retry 的分工（不重复、不突破预算）
 *
 * 刻意**不**碰 `dsh-llm-retry` 已负责的部分：
 *
 *   - `rate limit` / `429` / `5xx` / `timeout` 这些已被它归类成
 *     `RATE_LIMIT` / `SERVER` / `TIMEOUT` 并按 provider 配置的 `maxRetries`
 *     （例如 20 次、退避到 220s）花预算；本插件再兜一层会突破预算。
 *   - 本插件只接管它**根本不会碰**的三类：码不在它的 `retryableCodes` 里（如
 *     `MALFORMED_RESPONSE`），文本里只有并发/过载措辞，或文本里只有流中断措辞
 *     （后两类都被适配器归到 `PI_AI_ERROR`）。
 *
 * 归属靠**两条机制**保证，缺一条就会两层各退避一次：
 *
 *   - 码表层面：`shouldRetry` 先问「本次请求生效的 `retryPolicy` 自己会不会重试
 *     这个码」（`upstreamHandlesCode`）。会 → 直接让路。这条是 2026-12-07 补的，
 *     起因是台账里有反例：`503 {"message":"system cpu overloaded (…)"}` 的码是
 *     `SERVER`（在 `dsh-llm-retry` 默认表里），文本里又有 `overloaded`（在本插件
 *     词表里），于是两层各退避一次、共同啃 provider 的 20 次预算（pid 96162 留下
 *     两行 `SERVER` `retry`）。光靠「词表里不放 5xx 措辞」挡不住这种交叉。
 *   - 词表层面：流中断词表**刻意不含**上游已经归好码的措辞（下面这些）。第一层
 *     已经兜住交叉，这一层是第二道闸，也避免在没拿到 `retryPolicy` 的调用路径上
 *     重复退避：
 *
 *         - `Stream ended without finish_reason` / `terminated: read ECONNRESET` →
 *           `TRANSPORT`（dsh-llm-retry 的预算）
 *         - `pi-ai stream idle timeout` → `TIMEOUT`
 *         - `Streaming response failed: [502]` / `[429]` → `SERVER` / `RATE_LIMIT`
 *         - `403 … An active subscription is required` → `AUTH`
 *
 * 探针第二节把这几条当「必须不命中」逐条钉住。
 *
 * ## 四、顺序无关
 *
 * dsh-llm-retry 的 normal 分支在码不在表里时 `return next()`，所以：
 *
 *   - 本插件排在内层（后注册）→ 它的 `return next()` 走到我们，我们返回 retry；
 *   - 本插件排在外层（先注册）→ 我们直接短路，返回 retry。
 *
 * 两个方向都成立，因此不依赖 cordis 行的加载顺序（该顺序本身也没有语义保证）。
 *
 * ## 五、记账与审计
 *
 * 计数按 `turn:step` 重置，只在内存里（重试最长 60s，不需要跨重启）。
 * 不往 session 写插件记录：失败的 `assistant/attempt` 事件本身已经留在 journal 里
 * （几次失败 attempt 之后成功，就是这次兜底重试的可审计证据）。
 *
 * 但 journal 只能证明「重试过并且救回来了」，证明不了「重试过但用满预算」与
 * 「根本没进钩子」的区别 —— 两者在界面上都只表现为「爆一次然后整轮失败」。
 * 所以配了 `decisionFile` 时，每次决策额外追加一行 NDJSON 台账
 * （`retry` / `budget-exhausted` / `passed-through` / `skipped-aborted`），
 * 带 turn:step、失败码、第几次、预算、退避毫秒数。事后 `tail` 一下就能定性。
 *
 * 两个自证通道都写不进去也不影响重试主路径：全部包在 try/catch 里。
 *
 * ## 六、为什么还要「就地修补」（2026-11-17 补的，2026-11-18 按新普查重算）
 *
 * 重试是**赌**，不是**修**。把 `~/.dsh/sessions` 里所有 `assistant/attempt`
 * 拉出来按「会话语义下的 turn:step」分组（3642 次 attempt、763 步是多 attempt）后得到：
 *
 *   - 含 `MALFORMED_RESPONSE` 的步：**41**（多 attempt 的步里）
 *   - 其中被后续 attempt 救回来的：**0**
 *
 * 也就是说 `MALFORMED_RESPONSE` 的兜底重试成功率为 **0/41** —— 每次只是白烧
 * 3s+6s+12s+24s = 36–54s（含 ±20% 抖动）然后照旧整轮失败。原因是「粘连」是**确定性**的：
 * 两次工具调用的参数被拼进同一段文本，换一次采样时模型往往会**用同样方式**
 * 再粘一次（同一条请求、同一个 prompt、同样的工具表）。
 *
 * 而多数坏样本本身**可修**。221 个坏缓冲的形态普查（每次坏 attempt 都恰好一个坏缓冲）：
 *
 *   - **201** 个是「两个完整 JSON 值粘连」（`{"id":1}{"count":5}`）：取第一个值
 *     再按该工具的 schema 严格校验，**201/201 全过**。另外核过「把两个值合起来」
 *     能多救几个：**0 个** —— 合并只增加风险，不增加覆盖，所以规则就是「只取
 *     第一个值」，第二个值整段丢弃（它常常来自**另一个工具**，属于跨工具污染）；
 *   - **6** 个是「字符串被写坏后没闭合」（模型把 `</mcp__emlog__update_article>`、
 *     `<tags>`、DSML 残片写进了参数文本）：只在尾部补引号、按扫描记下的括号
 *     类型补右括号，**6/6 可解析且过 schema**；
 *   - **11** 个是「JSON 中途被换成 XML 参数语法」（模型先写
 *     `{"id": 20`，接着吐 `</parameter><parameter name="title">…` 或 DSML 残片）：
 *     **当前不修**。要修就得把模型的 XML 参数列表反解成对象，涉及转义/嵌套/
 *     半截标签等 5 种子形态，风险远高于收益（占 221 个里的 5%），先明确留作为
 *     已知缺口，等有独立测量再上（见 README「已知未修」）。
 *   - **3** 个是「尾部能补成合法 JSON、但缺必填字段」（1 个 `bash` 缺
 *     `description`、2 个 emlog 工具缺 `title`）：被 schema 拒，按设计放行。
 *
 * 明确**不修**的形状（宁可修不好，也不要修错）：上面那 11 个 XML 形态与 3 个缺字段的，以及
 * 断在逗号/冒号后面、多出右括号、括号类型对不上、第一个值过不了 schema、
 * 没有 id、没有工具名、坏缓冲不止一个。这些一律原样放行，交回
 * `agent/request-error` 的重试。
 *
 * 关键约束来自协议本身，不是猜的：
 *
 *   - 每次坏 attempt 里**恰好一个**工具缓冲是坏的（221/221 次都是 `open=1`、
 *     其余工具的 `block-end` 早已到达），所以修补只需要合成**一个** `block-end`；
 *   - `finish` 永远是最后一个 chunk，错误 `finish` 之后流就结束了；
 *   - `BlockAssembler` 对没 `block-end` 的块会用累积 delta 现场拼
 *     （`assemble()`），所以只要在错误 `finish` 之前补上
 *     `block-end{index, block:{type:'tool-call', id, name, arguments}}`
 *     再把 `finish` 换成 `{kind:'tool-calls'}`，下游拿到就是一次正常的工具调用。
 *
 * 三条边界，都是为了「修不好时与不加本层完全等价」：
 *
 *   1. 只在 `finish.kind === 'error' && failure.code === 'MALFORMED_RESPONSE'`
 *      时动手（`aborted` 一律不碰）；
 *   2. 修补结果必须 `JSON.parse` 成**普通对象**且**过该工具的 schema**
 *      （`required` 齐、`additionalProperties: false` 时不许多键）；
 *   3. 任何一步异常/拿不准 → 原样把收到的 chunk 继续往下吐，让
 *      `agent/request-error` 的重试照旧生效。
 *
 * 修补失败也不致命：参数最终由 `@deepseek-ai/dsh-tools` 的 `parseArguments`
 * 解析，schema 不过会变成可恢复的 `toolErrorResult`，不会重新把整轮打死。
 */

import { appendFileSync, writeFileSync } from 'node:fs';

/** Cordis 插件名。 */
export const name = 'llm-retry-guard';

/**
 * 默认配置。全部可在 profile 的 cordis.patch.yml 里覆盖；
 * 一个都不配也能用（这是默认路径）。
 */
const DEFAULT_MAX_RETRIES = 5;
const DEFAULT_INITIAL_DELAY_MS = 3000;
const DEFAULT_MAX_DELAY_MS = 60000;
const DEFAULT_JITTER_RATIO = 0.2;

/**
 * 默认兜底重试的失败码。
 *
 * `MALFORMED_RESPONSE`：适配器在流里直接抛，最常见的是「一次采样把两次工具调用
 * 的参数粘成一个 JSON」（`{...}{...}`，解析时报
 * `Unexpected non-whitespace character after JSON`）。这不是请求体的问题，
 * 是这一次采样本身坏了 —— 同一条请求重发通常就正常，重试的性价比最高。
 *
 * 只放这一个：`STREAM_CLOSED`、`INVALID_RESPONSE` 等同样是瞬态，但要么更少见、
 * 要么可能长期复现（适配器/网关的稳定 bug），重试只是白等，留给使用方自己加。
 */
const DEFAULT_TRANSIENT_CODES = Object.freeze(['MALFORMED_RESPONSE']);

/**
 * 瞬态码的默认预算：补 4 次（约 3s + 6s + 12s + 24s ≈ 45s）。
 *
 * 早先给的是 2 次（≈9s），理由是「连续两次还坏就是稳定复现」。真实 journal 把这个
 * 假设否掉了：2026-11-12 的 `--data-dongasai-mcp-server-synology--` 会话里有 4 个
 * step 命中该码、共 9 次坏采样；2 次预算只救回 2 个 step（1/6 直到第 2 次重试才成功，
 * 2/5 第 1 次重试就成功），另 2 个（1/7、2/9）各自用满 2 次重试仍失败。
 * 也就是说坏采样会成串出现，但串里有**恢复位**——不是同一请求稳定复现。
 * 重采样每多一次都在真实地加机会。
 *
 * 45 秒上限是对两端的折中：把「整轮失败、用户得重说一遍」的概率压下去，
 * 又不至于让结构性失败干等一分多钟。想更耐心就自己配 `maxRetriesByCode`。
 */
const DEFAULT_CODE_BUDGETS = Object.freeze({ MALFORMED_RESPONSE: 4 });

/**
 * 内置的可重试文本表。
 *
 * 分两族，都只锚定「重发一次就可能成功」的语义，故意不含 rate limit、429、
 * 5xx、timeout、invalid request、context length —— 那些各有归属
 * （dsh-llm-retry 的码表，或确定性的终态错误）。
 *
 * 族一：并发 / 过载（网关把限流报成一句话）。
 * 族二：上游流中断（适配器把它归成 `PI_AI_ERROR`，而 `PI_AI_ERROR` 不在任何
 * 默认码表里 —— 见文件头的根因分析；这几条正则全部对着真实 journal 措辞写的）。
 */
const DEFAULT_PATTERNS = Object.freeze([
	// 族一：Concurrency limit exceeded for user / for account / per user
	/\bconcurren(?:cy|t)\b[^\n]{0,40}?\blimit\b/i,
	/\bconcurrent[\s_-]+(?:requests?|sessions?|jobs?|calls?)\b/i,
	/\btoo many concurrent\b/i,
	/\b(?:max(?:imum)?[\s_-]+)?parallel(?:ism)?[\s_-]+limit\b/i,
	// 族一：过载 —— 网关常见的「模型过载，请稍后」类措辞
	/\boverloaded\b/i,
	/\bserver (?:is )?busy\b/i,
	/\bqueue (?:is )?full\b/i,
	// 族二：流中断 —— `[code=upstream_stream_interrupted] The response was interrupted. Please retry.`
	// （newapi-wending，session-f20f452c，PI_AI_ERROR，0 次重试）
	/\bstream[\s_-]+(?:was[\s_-]+)?interrupted\b/i,
	/\bresponse[\s_-]+(?:was[\s_-]+)?interrupted\b/i,
	// 族二：`Upstream HTTP/2 stream failed`（dsh_tool_discovery，PI_AI_ERROR，0 次重试）
	/\bhttp\/?2[\s_-]+(?:stream|sse)[\s_-]+(?:fail(?:ed|ure)?|reset|closed|aborted|error)/i,
	// 族二：`model returned malformed tool_call output; please retry`
	// （tms / agentied，PI_AI_ERROR，0 次重试 —— 与 MALFORMED_RESPONSE 同因不同码）
	/\bmalformed[\s_-]+tool[\s_-]?call[\s_-]+output\b/i,
	// 族二：`[code=upstream_error] The request could not be completed.`
	// （opendisign，PI_AI_ERROR，0 次重试）
	/[[]code[=:][\s_-]*upstream[\s_-]*(?:sse[\s_-]*)?(?:stream[\s_-]*interrupted|error)[\]]/i,
]);

const MAX_SAFE_DELAY_MS = 60 * 60 * 1000;

/**
 * 挂载心跳：把「这一行真的挂上去了」写成文件。
 *
 * 必需性来自 harness 现状：`ctx.logger` 只有内存 exporter，不落盘、不进界面
 * （1000 条缓冲无人读），所以插件自证的 info 行在 GUI 和磁盘上都看不到。
 * 配了 `mountFile` 时，每次 apply() 覆写一行 JSON（时间、包版本、生效参数），
 * 于是「文件在且时间是刚才」就是装载成功的证据，「文件不在」就是没挂上。
 *
 * @param {string} path - 心跳文件绝对路径。
 * @param {string} payload - 已序列化的一行内容。
 * @returns {void} 写失败不抛（自证通道不能反过来搞挂插件）。
 */
function writeMountHeartbeat(path, payload) {
	try {
		writeFileSync(path, `${payload}\n`, { mode: 0o644 });
	} catch {
		/* 心跳只是自证，不影响重试主路径 */
	}
}

/**
 * 追加一行决策台账（NDJSON）。
 *
 * 存在的理由和心跳一样：`ctx.logger.warn` 只进内存缓冲，用户在界面上只看到
 * 「爆了一次 MALFORMED_RESPONSE 然后整轮失败」，**分不清**是没进钩子、还是进了
 * 钩子但预算用完 —— 2026-11-12 那次判断分歧就是这么来的。台账把每次决策
 * （重试 / 预算用完 / 判据不命中）连同 turn:step、失败码、第几次一起落盘，
 * 事后 `grep` 就能回答「到底重试了没有」。
 *
 * @param {string} path - 台账文件绝对路径。
 * @param {object} entry - 一行台账内容（会被 JSON 序列化）。
 * @returns {void} 写失败不抛（台账不能反过来搞挂插件）。
 */
function appendDecision(path, entry) {
	try {
		appendFileSync(path, `${JSON.stringify(entry)}\n`, { mode: 0o644 });
	} catch {
		/* 台账只是审计通道，不影响重试主路径 */
	}
}

/**
 * 校验并冻结配置。非法值在挂载时就抛，避免运行期静默降级。
 * @param {unknown} config - cordis 行传入的配置对象。
 * @returns {{maxRetries:number,initialDelayMs:number,maxDelayMs:number,jitterRatio:number,retryCodes:readonly string[],extraCodes:readonly string[],maxRetriesByCode:Record<string,number>,patterns:readonly RegExp[],extraPatterns:readonly RegExp[],mountFile:string|undefined,decisionFile:string|undefined}} 冻结后的配置。
 */
export function resolveConfig(config = {}) {
	if (config === undefined || config === null) config = {};
	if (typeof config !== 'object' || Array.isArray(config)) throw new TypeError('llm-retry-guard: config 必须是对象');

	const known = new Set(['maxRetries', 'initialDelayMs', 'maxDelayMs', 'jitterRatio', 'retryCodes', 'maxRetriesByCode', 'extraPatterns', 'mountFile', 'decisionFile', 'salvage']);
	for (const key of Object.keys(config)) {
		if (!known.has(key)) throw new Error(`llm-retry-guard: 未知配置项 "${key}"（可用：${[...known].join(', ')}）`);
	}

	const maxRetries = config.maxRetries ?? DEFAULT_MAX_RETRIES;
	if (!Number.isSafeInteger(maxRetries) || maxRetries < 0) throw new Error('llm-retry-guard: maxRetries 必须是非负安全整数');

	const initialDelayMs = config.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
	const maxDelayMs = config.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
	if (!Number.isFinite(initialDelayMs) || initialDelayMs <= 0 || initialDelayMs > MAX_SAFE_DELAY_MS) {
		throw new Error(`llm-retry-guard: initialDelayMs 必须是 (0, ${MAX_SAFE_DELAY_MS}] 内的有限数`);
	}
	if (!Number.isFinite(maxDelayMs) || maxDelayMs <= 0 || maxDelayMs > MAX_SAFE_DELAY_MS) {
		throw new Error(`llm-retry-guard: maxDelayMs 必须是 (0, ${MAX_SAFE_DELAY_MS}] 内的有限数`);
	}
	if (initialDelayMs > maxDelayMs) throw new Error('llm-retry-guard: initialDelayMs 不能大于 maxDelayMs');

	const jitterRatio = config.jitterRatio ?? DEFAULT_JITTER_RATIO;
	if (!Number.isFinite(jitterRatio) || jitterRatio < 0 || jitterRatio > 1) throw new Error('llm-retry-guard: jitterRatio 必须在 [0, 1] 内');

	const extraCodes = normalizeStringList(config.retryCodes, 'retryCodes');
	const maxRetriesByCode = normalizeCodeBudgets(config.maxRetriesByCode, maxRetries);
	const extraPatterns = normalizePatternList(config.extraPatterns, 'extraPatterns');
	const mountFile = normalizeMountFile(config.mountFile);
	const decisionFile = normalizeDecisionFile(config.decisionFile);
	const salvage = normalizeSalvage(config.salvage);

	// 生效码表 = 内置瞬态码 ∪ 使用方点名的码。内置那批默认带窄预算（见 DEFAULT_CODE_BUDGETS）。
	const retryCodes = Object.freeze([...new Set([...DEFAULT_TRANSIENT_CODES, ...extraCodes])]);

	// 内置预算只能更保守：全局 maxRetries 调小到 1 时，MALFORMED_RESPONSE 的 2 次也要跟着收窄，
	// 否则「按码预算不得超过全局」这条不变式在默认路径上就被破坏了。
	const budgets = { ...DEFAULT_CODE_BUDGETS, ...maxRetriesByCode };
	for (const code of Object.keys(budgets)) budgets[code] = Math.min(budgets[code], maxRetries);

	return Object.freeze({
		maxRetries,
		initialDelayMs,
		maxDelayMs,
		jitterRatio,
		retryCodes,
		extraCodes: Object.freeze(extraCodes),
		maxRetriesByCode: Object.freeze(budgets),
		patterns: Object.freeze([...DEFAULT_PATTERNS, ...extraPatterns]),
		extraPatterns: Object.freeze(extraPatterns),
		mountFile,
		decisionFile,
		salvage,
	});
}

/**
 * 就地修补开关：默认开。
 *
 * 默认开而不是默认关，理由和重试默认开一样：它是「本来整轮必死」路径上的
 * 加法，修不好时行为与不装本层完全一致。关掉给一条明确的退路（`salvage: false`），
 * 万一某个 provider 的参数文本里有本函数无法正确判定的形态，一行配置就能回到
 * 纯重试。
 *
 * @param {unknown} value - 配置里的 salvage。
 * @returns {boolean} 是否启用就地修补。
 */
function normalizeSalvage(value) {
	if (value === undefined) return true;
	if (typeof value !== 'boolean') throw new Error('llm-retry-guard: salvage 必须是布尔值（默认 true）');
	return value;
}

/**
 * 按失败码覆盖重试预算：`{ INVALID_REQUEST: 2 }` 表示这个码只试 2 次，
 * 其余码仍用全局 maxRetries。
 *
 * 存在的理由：结构性失败（请求体里有网关不认的东西）重发必然还是同一个错，
 * 给它和并发限流同等的耐心只是白等；但偶发 400 又值得试一两次。两种需求
 * 用同一个全局预算表达不了，所以按码分开。
 *
 * @param {unknown} value - 配置里的 maxRetriesByCode。
 * @param {number} maxRetries - 全局预算，用作上限（按码只能更保守，不能更激进）。
 * @returns {Record<string, number>} 归一化后的码→预算表。
 */
function normalizeCodeBudgets(value, maxRetries) {
	if (value === undefined) return {};
	if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('llm-retry-guard: maxRetriesByCode 必须是「失败码 → 次数」对象');
	const out = {};
	for (const [code, budget] of Object.entries(value)) {
		if (typeof code !== 'string' || code.length === 0) throw new Error('llm-retry-guard: maxRetriesByCode 的键必须是非空失败码');
		if (!Number.isSafeInteger(budget) || budget < 0) throw new Error(`llm-retry-guard: maxRetriesByCode["${code}"] 必须是非负安全整数`);
		if (budget > maxRetries) throw new Error(`llm-retry-guard: maxRetriesByCode["${code}"] = ${budget} 超过全局 maxRetries = ${maxRetries}（按码只能更保守）`);
		out[code] = budget;
	}
	return out;
}

/**
 * 挂载心跳文件：`false`/缺省 = 不写；字符串 = 写到该路径。
 * @param {unknown} value - 配置里的 mountFile。
 * @returns {string | undefined} 归一化后的路径。
 */
function normalizeMountFile(value) {
	if (value === undefined || value === false) return undefined;
	if (typeof value !== 'string' || value.length === 0) throw new Error('llm-retry-guard: mountFile 必须是非空字符串路径（或 false 关闭）');
	return value;
}

/**
 * 决策台账文件：`false`/缺省 = 不写；字符串 = 追加到该路径。
 * @param {unknown} value - 配置里的 decisionFile。
 * @returns {string | undefined} 归一化后的路径。
 */
function normalizeDecisionFile(value) {
	if (value === undefined || value === false) return undefined;
	if (typeof value !== 'string' || value.length === 0) throw new Error('llm-retry-guard: decisionFile 必须是非空字符串路径（或 false 关闭）');
	return value;
}

function normalizeStringList(value, field) {
	if (value === undefined) return [];
	if (!Array.isArray(value)) throw new Error(`llm-retry-guard: ${field} 必须是字符串数组`);
	const out = [];
	for (const item of value) {
		if (typeof item !== 'string' || item.length === 0) throw new Error(`llm-retry-guard: ${field} 只能含非空字符串`);
		if (!out.includes(item)) out.push(item);
	}
	return out;
}

function normalizePatternList(value, field) {
	if (value === undefined) return [];
	if (!Array.isArray(value)) throw new Error(`llm-retry-guard: ${field} 必须是字符串（正则源码）数组`);
	const out = [];
	for (const source of value) {
		if (typeof source !== 'string' || source.length === 0) throw new Error(`llm-retry-guard: ${field} 只能含非空字符串`);
		try {
			out.push(new RegExp(source, 'i'));
		} catch (error) {
			throw new Error(`llm-retry-guard: ${field} 里的 "${source}" 不是合法正则：${error.message}`);
		}
	}
	return out;
}

/**
 * 上游（`@deepseek-ai/dsh-llm-retry`）自己会不会重试这个失败。
 *
 * 判据用的是**这一次请求实际生效的** `retryPolicy`（`agent/request-error`
 * payload 里就带着它），不是猜的默认值：
 *
 *   - `mode: 'always'` ⇒ 任何失败它都重试，谁都不许再插一手；
 *   - `mode: 'normal'` ⇒ 看它的 `retryableCodes` 里有没有这个码。
 *
 * 为什么必须问这一句：`503 {"message":"system cpu overloaded (…)"}` 的码是
 * `SERVER`（`dsh-llm-retry` 的默认表里有），文本里又有 `overloaded`（本插件词表
 * 里有）。不查归属的话两层各退避一次，provider 的 20 次预算被走成两套 ——
 * 台账 pid 96162 就有两行这样的 `SERVER` `retry` 作反例。
 *
 * `policy` 缺失（provider 没配 `retryPolicy`）时算「无人负责」：那时
 * `dsh-llm-retry` 拿不到策略，直接 `return next()`，文本命中是唯一的机会。
 *
 * @param {{mode?:string,retryableCodes?:readonly string[]}|undefined} policy - 实际生效的 provider 重试策略。
 * @param {string} code - 失败码。
 * @returns {boolean} 上游是否已经负责这个失败（负责 ⇒ 本插件让路）。
 */
export function upstreamHandlesCode(policy, code) {
	if (policy === undefined || policy === null || typeof policy !== 'object') return false;
	if (policy.mode === 'always') return true;
	if (policy.mode !== 'normal') return false;
	const codes = policy.retryableCodes;
	if (!Array.isArray(codes) || codes.length === 0) return false;
	return code.length > 0 && codes.includes(code);
}

/**
 * 一次失败该不该由本插件兜底重试。
 *
 * 命中规则，按这个顺序判（顺序本身就是语义）：
 *
 *   1. 失败码在生效码表里（内置瞬态码 ∪ 使用方点名）⇒ 重试。显式点名是最强意图，
 *      连「上游已负责」也盖过 —— 那是使用方自己愿意背的债。
 *   2. 码不在码表、但**上游策略自己会重试这个码** ⇒ 放行，把预算留给它。
 *      否则文本命中会让两层对同一个失败各退避一次。`503 system cpu overloaded`
 *      就是这么被误重试的。
 *   3. 剩下的才看文本词表（内置两族 ∪ `extraPatterns`）。
 *
 * 三条都不成立 → 交回 next()（保持核心的终态判定）。
 *
 * @param {{code?:string,message?:string}} failure - agent loop 的 failure。
 * @param {{retryCodes:readonly string[],patterns:readonly RegExp[]}} settings - resolveConfig 的结果。
 * @param {{mode?:string,retryableCodes?:readonly string[]}} [upstreamPolicy] - 本次请求生效的 provider 重试策略。
 * @returns {boolean} 是否兜底重试。
 */
export function shouldRetry(failure, settings, upstreamPolicy) {
	if (failure === undefined || failure === null || typeof failure !== 'object') return false;
	const code = typeof failure.code === 'string' ? failure.code : '';
	if (code.length > 0 && settings.retryCodes.includes(code)) return true;
	// 上游已经负责这个码 ⇒ 让路，避免两层叠加突破 provider 预算。
	if (upstreamHandlesCode(upstreamPolicy, code)) return false;
	const message = typeof failure.message === 'string' ? failure.message : '';
	if (message.length === 0) return false;
	return settings.patterns.some((pattern) => pattern.test(message));
}

/**
 * 这次失败用哪个预算。
 *
 * 顺序很重要：**只有**在生效码表里的码才吃按码预算。否则 `maxRetriesByCode` 里
 * 残留的键（例如配过 `INVALID_REQUEST` 之后又删了 `retryCodes`）会给一个
 * 本来不重试的失败算出 0 次以外的预算，读起来像生效了其实没生效。
 * @param {{code?:string}} failure - agent loop 的 failure。
 * @param {{retryCodes:readonly string[],maxRetriesByCode:Record<string,number>,maxRetries:number}} settings - resolveConfig 的结果。
 * @returns {number} 该失败允许的兜底次数。
 */
export function retryBudget(failure, settings) {
	const code = typeof failure?.code === 'string' ? failure.code : '';
	if (code.length > 0 && settings.retryCodes.includes(code) && settings.maxRetriesByCode[code] !== undefined) return settings.maxRetriesByCode[code];
	return settings.maxRetries;
}

/**
 * 指数退避 + 抖动，与 dsh-llm-retry 的口径一致（上限截断到 maxDelayMs）。
 * @param {{initialDelayMs:number,maxDelayMs:number,jitterRatio:number}} settings - 退避参数。
 * @param {number} retry - 第几次重试，从 1 开始。
 * @param {() => number} random - 0..1 随机源，探针注入确定值。
 * @returns {number} 等待毫秒数。
 */
export function backoffDelay(settings, retry, random) {
	const exponent = Math.min(Math.max(retry, 1) - 1, 30);
	const base = Math.min(settings.initialDelayMs * 2 ** exponent, settings.maxDelayMs);
	const jitter = 1 - settings.jitterRatio + 2 * settings.jitterRatio * random();
	return Math.min(Math.max(base * jitter, 0), settings.maxDelayMs);
}

/**
 * 可中断的等待。
 * @param {number} delayMs - 等待毫秒数。
 * @param {readonly AbortSignal[]} signals - 任一 abort 即提前返回 false。
 * @returns {Promise<boolean>} 休息完成为 true，被 abort 打断为 false。
 */
export function sleep(delayMs, signals) {
	return new Promise((resolve) => {
		let settled = false;
		const finish = (completed) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			for (const signal of signals) signal.removeEventListener('abort', onAbort);
			resolve(completed);
		};
		const onAbort = () => finish(false);
		const timer = setTimeout(() => finish(true), delayMs);
		for (const signal of signals) signal.addEventListener('abort', onAbort, { once: true });
		if (signals.some((signal) => signal.aborted)) onAbort();
	});
}

/**
 * 参数修补的输入上限：超过这个长度直接放弃。
 *
 * 修补是在「本来就要死」的路径上做，代价必须可预期。221 个真实样本最长 6031 字符，
 * 上限给到这个量级的 33 倍已经远超需要，同时挡住「异常长输入 + 无界扫描」。
 */
const MAX_SALVAGE_INPUT = 200_000;

/** 粘连样本里最多认几个完整 JSON 值（真实样本恒为 2；多留几个只为容错）。 */
const MAX_SALVAGE_VALUES = 4;

const BACKSLASH = String.fromCharCode(92);
const QUOTE = '"';

/** 只有这种才叫「参数对象」；数组/字符串/null 一律不算。 */
function isPlainObject(value) {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 扫一遍文本，报告结束时停在什么状态：还在字符串里？少几个右括号？
 *
 * 这是「未闭合」判据的全部依据，所以只用 O(n) 的状态机，不做正则
 * （正则在超长单行上会退化）。
 *
 * `closers` 记的是「按顺序补上去就能配平」的括号序列：`{"keys": ["a",` 需要先
 * `]` 再 `}`。只记数量是不够的 —— 补错括号类型会让 JSON.parse 失败，白丢一次
 * 修补机会。
 *
 * @param {string} text - 参数文本。
 * @returns {{inString:boolean,depth:number,closers:string[],stray:boolean}} `depth` 为 0 表示容器已配平。
 */
function scanJsonTail(text) {
	let inString = false;
	let escaped = false;
	let stray = false;
	const stack = [];
	for (const ch of text) {
		if (inString) {
			if (escaped) {
				escaped = false;
				continue;
			}
			if (ch === BACKSLASH) {
				escaped = true;
				continue;
			}
			if (ch === QUOTE) inString = false;
			continue;
		}
		if (ch === QUOTE) inString = true;
		else if (ch === '{') stack.push('}');
		else if (ch === '[') stack.push(']');
		else if (ch === '}' || ch === ']') {
			const want = stack.pop();
			// 收尾括号对不上（或压根没有可配的）⇒ 这段文本坏在别处，不该硬补。
			if (want === undefined || want !== ch) stray = true;
		}
	}
	// 从最内层开始关：栈顶就是先要补的那个。
	return { inString, depth: stack.length, closers: stack.reverse(), stray };
}

/**
 * 把停在半截的 JSON 补成完整 JSON：补引号、补右括号。
 *
 * 不做任何「猜内容」的改写 —— 只在尾部追加 `"` 与若干个 `}`，模型写过的字节
 * 一个不动。这也是它比「按标签截断」安全的地方：正文里合法出现的 `<title>`
 * 之类 HTML 不会被误当成协议残片切掉。
 *
 * @param {string} text - 停在半截的参数文本。
 * @param {{inString:boolean,depth:number,closers:string[],stray:boolean}} tail - scanJsonTail 的结果。
 * @returns {string|undefined} 补齐后的文本；形状不可能补时返回 undefined。
 */
function closeJsonTail(text, tail) {
	if (tail.stray) return undefined;
	let out = text;
	if (out.endsWith(BACKSLASH)) {
		// 尾部悬着转义符：奇数个反斜杠才是悬着的，偶数个是内容本身。
		let count = 0;
		for (let i = out.length - 1; i >= 0 && out[i] === BACKSLASH; i -= 1) count += 1;
		if (count % 2 === 1) out = out.slice(0, -1);
	}
	if (tail.inString) out += QUOTE;
	// 补引号后字符串一定闭合，剩下的只是容器配平（按扫描时记下的括号类型补）。
	for (const closer of tail.closers) out += closer;
	return out;
}

/**
 * 从文本开头依次切出「完整的 JSON 值」，切不动就停下。
 *
 * 粘连样本的形态是 `{"id":1}{"count":5}`：第一个值本身是合法的，第二个是
 * 多吐的。所以只要能确定第一个值的边界，就能把它捞回来。用括号配对扫，
 * 不用「逐个前缀 JSON.parse」（那是 O(n²)，上万字符的单行会卡死）。
 *
 * 只认以 `{` / `[` 开头的**容器**：`{"id":1}garbage` 这种「合法值 + 裸垃圾」
 * 不算能修补的形状（第二个东西本身不是完整 JSON 值，说明这不是「多吐了一个
 * 值」，而是模型写坏了别的地方）。
 *
 * @param {string} text - 参数文本。
 * @returns {{values:string[],rest:string}} 每个值是原文切片（保持原始字节）。
 */
function leadingJsonValues(text) {
	const values = [];
	let index = 0;
	while (index < text.length && values.length < MAX_SALVAGE_VALUES) {
		while (index < text.length && (text[index] === ' ' || text[index] === '\n' || text[index] === '\r' || text[index] === '\t')) index += 1;
		if (index >= text.length) break;
		const start = index;
		if (text[start] !== '{' && text[start] !== '[') break; // 不是容器 ⇒ 剩下的原样留给调用方判
		let end = -1;
		let depth = 0;
		let inString = false;
		let escaped = false;
		for (let i = start; i < text.length; i += 1) {
			const ch = text[i];
			if (inString) {
				if (escaped) escaped = false;
				else if (ch === BACKSLASH) escaped = true;
				else if (ch === QUOTE) inString = false;
				continue;
			}
			if (ch === QUOTE) inString = true;
			else if (ch === '{' || ch === '[') depth += 1;
			else if (ch === '}' || ch === ']') {
				depth -= 1;
				if (depth === 0) {
					end = i + 1;
					break;
				}
			}
		}
		if (end < 0) return { values, rest: text.slice(start) };
		values.push(text.slice(start, end));
		index = end;
	}
	return { values, rest: text.slice(index) };
}

/**
 * 用工具自己的 `parameters` schema 校验修补结果。
 *
 * 这不是通用 JSON Schema 实现，只是**够用来判真假**的那部分关键字集合：
 * 一次采样坏掉时唯一的指望就是「捞回来的东西和模型本来想传的一致」，而
 * 判据只能是 schema。实测 284 个工具的 schema 里没有 `$ref`、没有 `allOf`，
 * 只有 type/enum/required/properties/additionalProperties/items 加少量
 * anyOf/oneOf，所以这个子集不是偷懒而是取证结果。
 *
 * @param {object} schema - 工具的 JSON Schema（draft-07 子集）。
 * @param {unknown} value - 修补出来的参数对象。
 * @param {string} [path] - 报错路径前缀。
 * @param {number} [depth] - 递归深度上限，防止异常 schema 打爆栈。
 * @returns {string[]} 问题列表；空数组表示通过。
 */
function validateAgainstSchema(schema, value, path = '$', depth = 0) {
	const problems = [];
	if (schema === true || schema === undefined || schema === null || typeof schema !== 'object') return problems;
	if (depth > 16) return problems;
	if (Array.isArray(schema.allOf)) for (const item of schema.allOf) problems.push(...validateAgainstSchema(item, value, path, depth + 1));
	if (Array.isArray(schema.anyOf) && !schema.anyOf.some((item) => validateAgainstSchema(item, value, path, depth + 1).length === 0)) {
		problems.push(`${path}: 不满足 anyOf`);
	}
	if (Array.isArray(schema.oneOf) && schema.oneOf.filter((item) => validateAgainstSchema(item, value, path, depth + 1).length === 0).length !== 1) {
		problems.push(`${path}: 不满足 oneOf`);
	}
	if (Object.hasOwn(schema, 'const') && JSON.stringify(schema.const) !== JSON.stringify(value)) problems.push(`${path}: 不等于 const`);
	if (schema.type !== undefined) {
		const types = Array.isArray(schema.type) ? schema.type : [schema.type];
		const actual = value === null
			? 'null'
			: Array.isArray(value)
				? 'array'
				: typeof value === 'number'
					? (Number.isInteger(value) ? 'integer' : 'number')
					: typeof value;
		if (!types.includes(actual) && !(types.includes('number') && actual === 'integer')) problems.push(`${path}: 类型是 ${actual}`);
	}
	if (Array.isArray(schema.enum) && !schema.enum.some((item) => JSON.stringify(item) === JSON.stringify(value))) problems.push(`${path}: 不在 enum 里`);
	if (isPlainObject(value)) {
		const properties = isPlainObject(schema.properties) ? schema.properties : {};
		for (const key of Array.isArray(schema.required) ? schema.required : []) {
			if (!Object.hasOwn(value, key)) problems.push(`${path}: 缺必填 "${key}"`);
		}
		for (const [key, item] of Object.entries(value)) {
			if (Object.hasOwn(properties, key)) problems.push(...validateAgainstSchema(properties[key], item, `${path}.${key}`, depth + 1));
			else if (schema.additionalProperties === false) problems.push(`${path}: 多出 "${key}"`);
			else if (typeof schema.additionalProperties === 'object') problems.push(...validateAgainstSchema(schema.additionalProperties, item, `${path}.${key}`, depth + 1));
		}
	}
	if (Array.isArray(value) && typeof schema.items === 'object' && schema.items !== null) {
		for (let i = 0; i < value.length; i += 1) problems.push(...validateAgainstSchema(schema.items, value[i], `${path}[${i}]`, depth + 1));
	}
	if (typeof value === 'string') {
		if (Number.isSafeInteger(schema.minLength) && value.length < schema.minLength) problems.push(`${path}: 短于 minLength`);
		if (Number.isSafeInteger(schema.maxLength) && value.length > schema.maxLength) problems.push(`${path}: 长于 maxLength`);
	}
	if (Array.isArray(value)) {
		if (Number.isSafeInteger(schema.minItems) && value.length < schema.minItems) problems.push(`${path}: 少于 minItems`);
		if (Number.isSafeInteger(schema.maxItems) && value.length > schema.maxItems) problems.push(`${path}: 多于 maxItems`);
	}
	return problems;
}

/**
 * 把一段坏掉的工具参数文本修成一个**过 schema 的 JSON 对象**。
 *
 * 纯函数：不读写外部状态、不抛异常（任何异常都折成 `undefined`），因此可以被
 * 探针直接对着真实坏样本反复跑。两条规则都来自 221 个真实坏缓冲的形态普查
 * （见模块头「六、为什么还要就地修补」）：
 *
 *   - `unterminated`：结尾停在字符串/容器里（可修样本里 6 个，全是 emlog 的长正文
 *     被写进了参数文本）→ 补引号补括号；
 *   - `glued`：开头是 ≥2 个**完整** JSON 值（201 个样本）→ 取第一个值。
 *
 * 两条都不成立、或修补结果过不了 schema → `undefined`，调用方原样放行原始错误
 * （重试照旧生效）。**宁可修不好，也不要修错**。
 *
 * @param {string} raw - 适配器累积出来的工具参数文本（已知 `JSON.parse` 失败）。
 * @param {object} schema - 该工具在请求里的 `parameters` schema。
 * @returns {{rule:string,arguments:string,value:object,droppedValues:number}|undefined} 修补结果。
 */
export function salvageToolArguments(raw, schema) {
	if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_SALVAGE_INPUT) return undefined;
	if (!isPlainObject(schema)) return undefined;
	try {
		const tail = scanJsonTail(raw);
		if (tail.inString || tail.depth > 0) {
			const closed = closeJsonTail(raw, tail);
			if (closed === undefined) return undefined;
			const value = JSON.parse(closed);
			if (!isPlainObject(value)) return undefined;
			if (validateAgainstSchema(schema, value).length > 0) return undefined;
			return Object.freeze({ rule: 'unterminated', arguments: closed, value, droppedValues: 0 });
		}
		const { values, rest } = leadingJsonValues(raw);
		if (rest.trim().length > 0 || values.length < 2) return undefined;
		const value = JSON.parse(values[0]);
		if (!isPlainObject(value)) return undefined;
		if (validateAgainstSchema(schema, value).length > 0) return undefined;
		return Object.freeze({ rule: 'glued', arguments: values[0], value, droppedValues: values.length - 1 });
	} catch {
		return undefined;
	}
}

/**
 * 在请求的工具表里按名字找 schema。
 * @param {readonly object[]} tools - `GenerateOptions.tools`（ToolSchema 列表，但这里只读 name/parameters）。
 * @param {string} name - 工具名。
 * @returns {object|undefined} `parameters` schema。
 */
function findToolSchema(tools, name) {
	if (!Array.isArray(tools)) return undefined;
	for (const tool of tools) {
		if (tool?.name === name && isPlainObject(tool.parameters)) return tool.parameters;
	}
	return undefined;
}

/**
 * 判断这一次坏掉的流能不能就地修补，能就给出要补的那一个 `block-end`。
 *
 * 「恰好一个坏缓冲」不是假设而是约束（221 次实测无例外）：其他工具的
 * `block-end` 早就到了，坏的这一个补一个 close 就齐了。
 *
 * @param {Map<number,{id:string,name:string,args:string}>} buffers - 未闭合的工具缓冲。
 * @param {readonly object[]} tools - 请求里的工具表。
 * @returns {{index:number,entry:object,repair:object}|undefined} 修补计划。
 */
function planSalvage(buffers, tools) {
	if (buffers.size === 0) return undefined;
	const broken = [];
	for (const [index, entry] of buffers) {
		if (typeof entry.args !== 'string' || entry.args.length === 0) continue;
		try {
			JSON.parse(entry.args);
		} catch {
			broken.push([index, entry]);
		}
	}
	if (broken.length !== 1) return undefined;
	const [index, entry] = broken[0];
	// 没有 id 或没有工具名就没法合成一个**能被下游认领**的工具调用（id 是调用身份的
	// 唯一凭据，空 id 在并行工具批里会互相撞车），宁可退回重试。
	if (entry.name.length === 0 || entry.id.length === 0) return undefined;
	const schema = findToolSchema(tools, entry.name);
	if (schema === undefined) return undefined;
	const repair = salvageToolArguments(entry.args, schema);
	if (repair === undefined) return undefined;
	return { index, entry, repair };
}

/**
 * `llm/stream` 监听体：透传 chunk，只在「确认坏了且修得好」时补一个 `block-end`。
 *
 * 时序契约（来自适配器协议，不是猜的）：
 *
 *   - `finish` 永远是最后一个 chunk —— 所以先把 `finish` 扣住，等流结束再定；
 *   - 坏参数藏在**未闭合**的 `tool-call-delta` 里，`BlockAssembler` 对没有
 *     `block-end` 的块会用累积 delta 现场拼 —— 所以补 `block-end` 就够了，
 *     前面所有 delta / 文本块一个都不用动（用户看到的输出完全不变）；
 *   - 补完把错误 `finish` 换成 `{kind:'tool-calls'}`，下游拿到的就是一次
 *     正常的工具调用，不再进 `agent/request-error`。
 *
 * 任何一步「拿不准」都退化成**原样放行**：原始 error `finish` 照旧交回核心，
 * 于是 `agent/request-error` 的兜底重试还是原样生效。这一层只做加法。
 *
 * @param {AsyncIterable<object>} source - `next()` 拿到的下游流。
 * @param {object} options - `llm/stream` 的请求对象（只读）。
 * @param {(detail:object)=>void} note - 修补成功时的记账回调。
 * @returns {AsyncGenerator<object>} 透传 + 可能的修补流。
 */
async function* salvageStream(source, options, note) {
	const tools = options?.tools;
	const provider = options?.provider;
	const model = options?.model;
	const buffers = new Map();
	const closed = new Set();
	let terminal;
	try {
		for await (const chunk of source) {
			if (chunk !== null && typeof chunk === 'object') {
				const index = chunk.index;
				switch (chunk.type) {
					case 'tool-call-delta': {
						if (typeof index === 'number' && !closed.has(index)) {
							const entry = buffers.get(index) ?? { id: '', name: '', args: '' };
							if (typeof chunk.id === 'string' && chunk.id.length > 0) entry.id = chunk.id;
							if (typeof chunk.name === 'string' && chunk.name.length > 0) entry.name = chunk.name;
							if (typeof chunk.argumentsDelta === 'string') entry.args += chunk.argumentsDelta;
							buffers.set(index, entry);
						}
						break;
					}
					case 'block-end': {
						// 与 BlockAssembler 同口径：已经关闭的块再来的 delta 一律忽略，
						// 否则你会把「后来的垃圾」当成待修补的参数。
						if (typeof index === 'number' && chunk.block?.type === 'tool-call') {
							closed.add(index);
							buffers.delete(index);
						}
						break;
					}
					case 'finish': {
						terminal = chunk;
						continue; // 扣住终态，等流结束再决定吐原始的还是修补后的
					}
					default: break;
				}
			}
			yield chunk;
		}
	} catch (error) {
		// 下游（适配器以外）抛的错误不是「坏采样」，不修补，原样往上交。
		throw error;
	}
	if (terminal === undefined) return;
	let plan;
	try {
		if (terminal.reason?.kind === 'error' && terminal.reason.failure?.code === 'MALFORMED_RESPONSE') plan = planSalvage(buffers, tools);
	} catch {
		plan = undefined;
	}
	if (plan === undefined) {
		yield terminal;
		return;
	}
	yield {
		type: 'block-end',
		index: plan.index,
		block: {
			type: 'tool-call',
			id: plan.entry.id,
			name: plan.entry.name,
			arguments: plan.repair.arguments,
		},
	};
	yield { type: 'finish', reason: { kind: 'tool-calls' } };
	try {
		note({
			provider,
			model,
			tool: plan.entry.name,
			index: plan.index,
			rule: plan.repair.rule,
			droppedValues: plan.repair.droppedValues,
			argumentsBytes: plan.repair.arguments.length,
			message: terminal.reason.failure.message,
		});
	} catch {
		/* 记账失败不影响已经修补好的流 */
	}
}

/** 日志里把长错误文本截断，避免一次 warn 刷半屏 HTML。 */
function briefly(message) {
	const text = typeof message === 'string' ? message.replace(/\s+/g, ' ').trim() : '';
	return text.length <= 160 ? text : `${text.slice(0, 160)}…`;
}

/**
 * 挂载兜底重试。
 * @param {object} ctx - cordis 上下文。
 * @param {object} [config] - cordis 行配置，见 resolveConfig。
 * @param {{random?:() => number, sleep?:typeof sleep}} [internals] - 探针注入的时钟与随机源。
 * @returns {void}
 */
export function apply(ctx, config = {}, internals = {}) {
	const settings = resolveConfig(config);
	const random = internals.random ?? Math.random;
	const nap = internals.sleep ?? sleep;
	const lifetime = new AbortController();

	/** 上一次兜底重试的步（`turn:step`）与已用次数；换步即清零。 */
	let stepKey;
	let attempts = 0;

	async function recover(payload, next) {
		const { turn, step, provider, failure, retryPolicy, signal } = payload ?? {};
		const code = typeof failure?.code === 'string' ? failure.code : '';
		const record = (outcome, detail) => {
			if (settings.decisionFile === undefined) return;
			appendDecision(settings.decisionFile, {
				at: new Date().toISOString(),
				pid: process.pid,
				turn,
				step,
				provider,
				code,
				outcome,
				attempt: attempts,
				budget: detail?.budget,
				delayMs: detail?.delayMs,
				aborted: detail?.aborted,
				upstream: detail?.upstream,
				message: briefly(failure?.message),
			});
		};

		if (signal?.aborted || lifetime.signal.aborted) {
			record('skipped-aborted');
			return next();
		}
		if (!shouldRetry(failure, settings, retryPolicy)) {
			stepKey = undefined;
			attempts = 0;
			record('passed-through', { upstream: upstreamHandlesCode(retryPolicy, code) });
			return next();
		}

		const key = `${turn}:${step}`;
		if (key !== stepKey) {
			stepKey = key;
			attempts = 0;
		}
		const budget = retryBudget(failure, settings);
		if (attempts >= budget) {
			record('budget-exhausted', { budget });
			return next();
		}

		attempts += 1;
		const delayMs = backoffDelay(settings, attempts, random);
		ctx.logger?.warn(
			'llm-retry-guard: provider "%s" 第 %d/%d 次兜底重试（%dms 后重发）：%s',
			provider,
			attempts,
			budget,
			Math.round(delayMs),
			briefly(failure.message),
		);
		record('retry', { budget, delayMs: Math.round(delayMs) });

		const completed = await nap(delayMs, [signal, lifetime.signal].filter((item) => item !== undefined));
		// 中途取消：把决策交回核心，让它按原始失败收尾（不再吞掉状态）。
		if (!completed) {
			record('skipped-aborted', { budget, aborted: true });
			return undefined;
		}
		return { kind: 'retry' };
	}

	ctx.on('agent/request-error', (payload, next) => recover(payload, next));

	// DSH 0.4.0-rc.1 把失败请求的 waterfall 改名为 `agent/request-finish`，并把
	// failure 放进 `reason.failure`、provider 放进 `config.provider`；成功请求也会走这个
	// 事件。两个事件都挂以兼容 0.3.x 与 0.4.x：非错误/中止的结束必须原样 next()，
	// 否则会无条件重发请求。
	ctx.on('agent/request-finish', (payload, next) => {
		const reason = payload?.reason;
		if (reason?.kind !== 'error' && reason?.kind !== 'aborted') return next();
		return recover({ ...payload, provider: payload?.config?.provider, failure: reason.failure }, next);
	});

	// 就地修补：挂在 `llm/stream` 上，比重试更内层 —— 修好了就根本不会走到
	// `agent/request-error`（0.4.0 起为 `agent/request-finish`）。turn/step 在这一层拿不到（那是 `agent/pre-step` 的
	// payload），所以台账行里只记 provider/model/tool，靠时间戳对齐 journal。
	if (settings.salvage) {
		ctx.on('llm/stream', (options, next) => salvageStream(next(), options, (detail) => {
			ctx.logger?.warn(
				'llm-retry-guard: 就地修补了一次坏采样（%s / %s / 规则 %s / 丢弃 %d 个多余值）：%s',
				detail.provider,
				detail.tool,
				detail.rule,
				detail.droppedValues,
				briefly(detail.message),
			);
			if (settings.decisionFile === undefined) return;
			appendDecision(settings.decisionFile, {
				at: new Date().toISOString(),
				pid: process.pid,
				provider: detail.provider,
				model: detail.model,
				code: 'MALFORMED_RESPONSE',
				outcome: 'salvaged',
				tool: detail.tool,
				index: detail.index,
				rule: detail.rule,
				droppedValues: detail.droppedValues,
				argumentsBytes: detail.argumentsBytes,
				message: briefly(detail.message),
			});
		}));
	}

	ctx.effect(() => () => lifetime.abort(new Error('llm-retry-guard plugin disposed')), 'llm-retry-guard: abort the pending backoff');

	// 自证：logger 只有内存 exporter（不落盘、不进界面），所以配置了 mountFile 时
	// 用一行 JSON 心跳代替日志。文件在且时间是刚才 ⇒ 这一行确实挂上并跑过 apply()。
	if (settings.mountFile !== undefined) {
		writeMountHeartbeat(
			settings.mountFile,
			JSON.stringify({
				at: new Date().toISOString(),
				pid: process.pid,
				name,
				maxRetries: settings.maxRetries,
				initialDelayMs: settings.initialDelayMs,
				maxDelayMs: settings.maxDelayMs,
				jitterRatio: settings.jitterRatio,
				extraPatterns: settings.extraPatterns.length,
				retryCodes: settings.retryCodes,
				maxRetriesByCode: settings.maxRetriesByCode,
				salvage: settings.salvage,
				decisionFile: settings.decisionFile,
			}),
		);
	}
}
