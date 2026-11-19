# @dongasai/dsh-llm-retry-guard

**兜底重试 + 就地修补：让「本会终止整轮」的失败既不白等，也不白死。**

上游把失败报成 `dsh-llm-retry` 不认识的样子时（码不在它的 `retryableCodes` 表里，
或干脆只有一句文本），dsh 原来**一次都不重试**，整轮直接失败。本插件分两层接住：

| 层 | 触发 | 做什么 | 默认 |
| --- | --- | --- | --- |
| 就地修补（`llm/stream`） | 采样把工具参数写成坏 JSON，`finish` 报 `MALFORMED_RESPONSE`，且**修得好** | 直接补一个 `block-end` 把这次调用救活，不重试、不等待 | 开 |
| 兜底重试（`agent/request-error`） | 上面没修（或别的瞬态失败） | 按退避重跑本步 | 见下表 |

重试层默认接两类：

| 类型 | 判定 | 默认预算 |
| --- | --- | --- |
| 采样坏掉的工具参数 JSON（`MALFORMED_RESPONSE`） | 按失败码 | 补 4 次（≈3s + 6s + 12s + 24s ≈ 45s） |
| 并发/过载措辞（`Concurrency limit exceeded…`） | 按文本 | 补 5 次（3s→60s） |

为什么要有第一层：**重试对 `MALFORMED_RESPONSE` 的实测治愈率是 0/41**（见
「实测基线」）。这码不是概率性的，是确定性的 —— 同一条请求、同一个工具表，
模型会**用同样的方式再粘一次**。所以先把已经到手的坏参数修好，比多等 45 秒强。

## 症状与根因

### 一、`MALFORMED_RESPONSE`：模型把两次工具调用粘成一个 JSON

真实现场（2026-11-11，本插件工作区的 journal）：

```
assistant/attempt finish {kind:"error", failure:{code:"MALFORMED_RESPONSE",
  message:'Tool call "bash": Unexpected non-whitespace character after JSON at position 165

Received arguments:
{"command": "ls", "description": "…"}{"command": "pwd", "description": "…"}'}}
turn/end          {kind:"error", ...}          ← 整轮结束，用户得自己再说一遍「继续」
```

根因在采集侧：适配器把流式 `toolcall_delta` 攒成 `arguments` 后 `JSON.parse`，
两个调用被拼进同一个 arguments 就解析失败，`toStreamChunks` 直接
`throw new LlmError(..., "MALFORMED_RESPONSE")`。**这不是请求体的问题** ——
但也不像早先以为的「重发一次就正常」：全量普查里 40 个含该码的步，**没有一个**
被后续重采样救回来（见「实测基线二」）。

关键的一点：参数文本其实**已经完整地到达了**（`toolcall_delta` 一段段都吐完了），
`toolcall_end` 只是发现 `argumentsError` 后**不发 `block-end`** 就直接抛。
所以坏掉的是一个**有信息在手、只差收尾**的东西 —— 这正是修补层能成立的根据。

三步链路，任何一步不通就没有兜底：

| 步 | 位置 | 行为 |
| --- | --- | --- |
| 1 | 模型采样 | 两次 `toolcall` 粘进同一个 arguments 缓冲区 |
| 2 | `@deepseek-ai/dsh-llm-pi-ai` 的 `toStreamChunks` | 解析失败 → 不发 `block-end`、抛 `MALFORMED_RESPONSE` |
| 3 | `@deepseek-ai/dsh-llm-retry` | 只重试 provider 的 `retryableCodes`（默认 `EMPTY_RESPONSE/RATE_LIMIT/SERVER/TIMEOUT/TRANSPORT`）；`MALFORMED_RESPONSE` 不在表里 → 直接 `next()`，放弃 |
| 4 | 本插件的修补层 | 在 `llm/stream` 上接住：坏参数修得回来就补 `block-end`，这次调用照旧执行 |
| 5 | 本插件的重试层 | 修不回来才退避重跑本步（`agent/request-error`） |

### 二、并发限流的措辞识别不出来

另一类同源问题：网关返回 `Concurrency limit exceeded for user, please retry later`，
`classifyPiAiError` **只按错误文本**归类，这句一个关键词都不中 → 兜底码
`PI_AI_ERROR` → 同样不在码表里 → 一次都不重试。

同一会话里 `502` / `504` / `429` / `TRANSPORT` 都正常退避过，**只有这两类漏网** ——
说明不是重试没开，是这两个失败没被分类。

## 为什么是插件而不是改依赖

dsh 跑在 `~/.npm/_npx/<hash>/`，改那里的 `classifyPiAiError` 或 `toStreamChunks`
会在换版本时随目录一起废掉。`agent/request-error` 是公开扩展点，payload 里带着完整
`failure`，返回 `{ kind: 'retry' }` 即重试本步（`dsh-agent-loop` 派发后
`if (action?.kind !== 'retry') throw ...; continue`）。本插件住在 profile 里，dsh 升级不动它。

**为什么修补层挂在 `llm/stream` 而不是又去改 `toStreamChunks`**：
`llm/stream` 是同一类公开扩展点（`streamWithRegistration` 里的 waterfall），
监听器可以直接返回自己的流、接管下游。`prepareCall` 返回的 `stream(request)`
也走这条瀑布，所以**两条请求路径一个钩子全覆盖**。
而且这一层拿到的就是**适配器已经产出的 chunk**（文本 delta、deltas、usage 都在手），
补一个 `block-end` 就够了，用户看到的输出一个字都不用改。

**为什么按码比按文本稳**：`MALFORMED_RESPONSE` 的 message 里带着模型吐出的原文，
措辞随模型和工具名变化；按码判定只依赖契约，适配器一升级改文案也不会漏。

## 装

本包 `private: true`、未发布，只能按本地路径装：

```bash
# 源码目录（本文件所在目录）
/data/ai/dsh/dsh_llm_retry_guard
```

- **Web 界面**：侧栏 → 插件 → 添加插件 → 填上面的绝对路径 → 安装 → **立即启用**。
- **命令行/等价写法**：profile 的 `package.json` 加
  `"@dongasai/dsh-llm-retry-guard": "link:/data/ai/dsh/dsh_llm_retry_guard"`，
  `dsh.profile.bundles` 里加 `@dongasai/dsh-llm-retry-guard`，然后在该目录 `pnpm install`。

**不用手写 cordis 行**：`package.json` 声明了 `dsh.bundle.patch`，生效行来自本包自带的
[cordis.patch.yml](cordis.patch.yml)。改配置就改那里（profile 层的 `cordis.patch.yml`
按 id `llm-retry-guard` 覆盖同一行）。

## 配置

全部有默认值，`config` 写哪项覆盖哪项：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `maxRetries` | `5` | 同一步最多兜底几次；用完交回核心（按原错误失败） |
| `initialDelayMs` | `3000` | 首次退避 |
| `maxDelayMs` | `60000` | 退避上限 |
| `jitterRatio` | `0.2` | 抖动比例，0 表示不抖 |
| `extraPatterns` | `[]` | 追加文本模式（正则源码，不区分大小写），叠加在内置词表之上 |
| `retryCodes` | `[]` | **追加**按失败码兜底（并进生效码表）。内置已含 `MALFORMED_RESPONSE`，这项是给它之外的码用的；填 `PI_AI_ERROR` 会连 `deferred`/`ended pending` 这类确定性错误一起重试，不建议 |
| `maxRetriesByCode` | `{}` | 按失败码覆盖重试次数，如 `{ INVALID_REQUEST: 2 }`。只能比全局 `maxRetries` 更保守（验证会拒掉更大的值）；内置 `{ MALFORMED_RESPONSE: 4 }`，全局调小到 1/0 时它也自动跟着收窄 |
| `salvage` | `true` | 就地修补：坏采样的工具参数能修好时直接补 `block-end` 救活本步，不重试。`false` 关闭（只留重试层） |
| `mountFile` | 不写 | 挂载心跳文件路径；配了就每次 `apply()` 覆写一行 JSON，用来证明这一行真的挂上去了（见「验证」）。`false` 关闭 |
| `decisionFile` | 不写 | 决策台账（NDJSON）路径；配了就把每次决策追加一行（`retry` / `budget-exhausted` / `passed-through` / `skipped-aborted`），带 `turn`/`step`/`code`/`attempt`/`budget`/`delayMs`。用来回答「到底重试了没有」（见「行为证据」）。`false` 关闭 |

生效码表 = 内置 `{ MALFORMED_RESPONSE }` ∪ 你填的 `retryCodes`。**按码命中不看文本**，
所以适配器改文案也不会漏；反过来，码没命中时才会走文本词表。

内置词表（不区分大小写）：`concurrency limit…`、`concurrent requests/sessions/jobs/calls`、
`too many concurrent`、`(max) parallel(ism) limit`、`overloaded`、`server busy`、`queue full`。

**刻意不含** `rate limit` / `429` / `5xx` / `timeout`：那些已由 `dsh-llm-retry` 归类并花
该 provider 自己配的预算（例如 `agentied` 是 20 次、退避到 220s）。再兜一层会突破预算，
所以两类失败严格不重叠。

**`400 invalid request` 想重试也可以，但它不是默认项**（结构性居多）。要开就由使用方点名：

```yaml
- id: llm-retry-guard
  config:
    retryCodes: [INVALID_REQUEST]
    maxRetriesByCode: { INVALID_REQUEST: 2 }   # 只试 2 次（≈3s + 6s），不是全局的 5 次
```

理由：400 多数是**结构性**的（请求体里有网关不认的东西：跨模型历史、`developer` 角色、
动态加进来的工具 schema），同一份请求重发还是同一个 400；只有少数是网关瞬时抽风。
两类用同一个预算表达不了，所以按码给窄预算——偶发能救回来，结构性的只多花约 9 秒就照原样失败。

**为什么 `MALFORMED_RESPONSE` 给 4 次而不是全局的 5 次**：实测（见「实测基线二」）
这个码的重试治愈率是 **0/41**，每次只是白烧 45 秒再整轮失败。给 4 次是给「修补层没救到、
而这次恰好是概率性毛刺」留的余量，不是主力手段 —— 主力是上面的就地修补。
真觉得该更耐心，就把 `maxRetriesByCode.MALFORMED_RESPONSE` 调高；想更快失败就调成 0（只剩修补层）。

## 边界

- 只管**模型请求**这一步；工具、压缩、子代理失败不走这里。
- 重试走的是 `dsh-agent-loop` 的 `step()` 内层循环（`continue`），`firstAttempt` 此时已是
  `false`，所以**不会重复追加用户消息**；同一份请求体原样重发，只是重新采样。
- `MALFORMED_RESPONSE` 实测是**确定性**的：40 个含该失败的步里，被后续重采样救回来的是 **0**。
  所以这一层的主力是就地修补；重试只作后备（4 次 ≈ 45 秒）。
- 修补层**只做加法**：只在 `finish.kind === 'error' && code === 'MALFORMED_RESPONSE'` 且修得好时动手，
  其余一切情况（含 `aborted`、坏缓冲不止一个、没有工具名/id、结果过不了 schema）原样放行，
  与不装本层完全等价。修不好时参数会走到 `parseArguments` → schema 报错 → 可恢复的
  `toolErrorResult`，不会重新打死整轮。
- `INVALID_REQUEST` 覆盖的不只 400：「payload too large / 413 / request body too large」也被该适配器归到同一个码，
  所以开了 `retryCodes: [INVALID_REQUEST]` 之后，超大请求体也会被无用地试 2 次（约 9 秒）再照原样失败。
- `maxRetriesByCode` 里残留但不生效的键不会影响判定：只有码本身在生效码表里才吃按码预算
  （否则删了 `retryCodes` 却留着 `INVALID_REQUEST: 2`，会让人误以为它还生效）。
- 计数在内存、按 `turn:step` 清零，不跨进程持久化（单次重试最长 60s，无必要）。
- 自证只有心跳文件：`ctx.logger` 在本 harness 里不落盘（内存缓冲无人读），所以别指望启动日志。
- 不往 session 写插件记录：失败的 `assistant/attempt` 事件已经留在 journal 里，
  「几次失败 attempt 之后成功」本身就是这次兜底的可审计证据。
- 用户点停止 / 会话取消：等待期收到 abort 时**不**再重试，把决策交回核心按原失败收尾。
- 不与 `dsh-llm-retry` 抢同一个失败：顺序无关（它 `return next()` 时我们接管；我们先注册则直接短路），
  因为判定条件（码表 / 文本）互不重叠。

## 验证

```bash
node probe/probe.mjs            # 回归探针：纯函数 + 两个接缝的行为，零外部依赖、不起 dsh
node probe/census.mjs          # 取证脚本：全库扫坏缓冲，算重试治愈率与形态分布
node probe/census.mjs --schemas <schema表>   # 再加上「修补结果过工具 schema」的统计
node probe/replay.mjs          # 全链路回放：每个真实坏样本走「插件 → 真 cordis 瀑布 → 宿主 Accumulator → 宿主 Assembler」
```

`probe/replay.mjs` 是这轮最硬的证据来源，两个脚本的分工：

| 脚本 | 回答的问题 | 依赖 |
| --- | --- | --- |
| `probe/probe.mjs` | 每条规则/边界对不对（含 20 个「必须拒绝」的形状） | 零依赖 |
| `probe/census.mjs` | 坏样本长什么样、重试到底救不救得回 | 只读 journal |
| `probe/replay.mjs` | 真实样本走完整条链路后，下游拿到的是不是一次能用的调用 | 需要本机 dsh checkout（否则报错退出，不假装通过） |

`replay.mjs` 的验收标准：**判据说能修就必须真修好**（恰好一个 `tool-call`、`id`/`name` 与流一致、
`arguments` 可 `JSON.parse` 成对象、必填字段齐、终态 `{kind:'tool-calls'}`、该块恰好 1 个 `block-end`）；
**判据说不能修就必须一格不动地放行**（终态仍是 `error`）。判据不是另写一份，而是直接调用
`index.js` 导出的 `salvageToolArguments` —— 这样核对的是「插件行为」与「它自己的判据」一致。
工具 schema 从同一批 journal 的 `request/header` 事件现取。

```
$ node probe/replay.mjs
replay: 220 个真实坏 attempt 走完「插件修补 → 宿主 Accumulator → 宿主 Assembler」
replay: schema 16/16 个工具用真实校验，其余宽松 {type:object}
replay: 修补形态 {"trimmed":201,"none":13,"closed":6}
replay: 已知未修（按边界原样放行，不算回归） 13
replay: 失败 0
replay: 全部通过（修补 207/207，已知未修 13 个按设计放行）
```

探针覆盖：

- **配置**：默认值、未知键拒收、非法值、正则非法、`retryCodes` 去重、`salvage` 布尔校验；
- **重试判据**：`MALFORMED_RESPONSE` 按码命中；相邻码（`INVALID_RESPONSE`/`STREAM_CLOSED`/
  `UNSUPPORTED_*`/`ABORTED`/`CONTEXT_WINDOW_EXCEEDED`）不命中；残留预算键不吃；
  真实三种并发文本命中；`404`/`deferred`/`pending`/`rate limit`/`502`/`504` **不**命中；
- **退避**：单调、封顶、抖动区间、可中断（进来就 abort / 等待期 abort）；
- **处理器**：`retry` 决策形状、按 `turn:step` 计数与清零、超限回退；
- **修补纯函数**：对着**真实坏样本**（逐字节取自 journal）判真假 —— 粘连取第一个值、
  未闭合补引号补括号（含括号类型顺序、悬着反斜杠）、20 个「应该拒绝」的形状（断在逗号/
  冒号后、多出右括号、括号对不上、schema 不过、超长输入…）、纯函数契约（不抛、可重放）；
- **`llm/stream` 监听**：正常流逐 chunk 原样透传；坏采样补**恰好一个** `block-end` 换成
  `{kind:'tool-calls'}`、前面 chunk 一字不动；10 种「拿不准」全部原样放行
  （`aborted`、别的码、两个坏缓冲、工具不在表里、缺 id/名、修不回来、没有可补的块、
  流没 finish、空流）；上游抛错原样抛且已吐出的 chunk 不丢；
- **台账**：`salvaged` 行的字段、透传不写行、台账写失败仍完成修补；
- **交叉验证**：把修补结果喂给宿主真实的 `BlockAssembler`，确认 `blocks()` / `finish` /
  `usage` 都是下游会认的样子（本机找不到 `@deepseek-ai/dsh-llm` 时这一段会明说跳过）。

**探针本身也被变异测过**：把关键判据挨个改坏（取最后一个值、去掉 schema 校验、允许空 id、
允许两个坏缓冲、`aborted` 也动手、括号全补成 `}`、丢弃长度上限、不扣住 `finish`、
`salvage:false` 仍挂线、不检查污染尾部），每一种都会让探针失败。

### 装载自证：心跳文件

harness 的 `ctx.logger` 只有内存 exporter（1000 条缓冲，不落盘、不进界面），所以插件自己打日志
在 GUI 和磁盘上都看不见。改用一行心跳：配置 `mountFile` 后每次 `apply()` 覆写它。

```yaml
# profile 的 cordis.patch.yml，按 id 覆盖本插件那一行
- id: llm-retry-guard
  config:
    mountFile: /home/dongasai/.dsh/storages/llm-retry-guard.mount
```

```bash
cat /home/dongasai/.dsh/storages/llm-retry-guard.mount
# {"at":"2026-11-11T01:16:58.367Z","pid":1133861,"name":"llm-retry-guard",
#  "maxRetries":5,"initialDelayMs":3000,"maxDelayMs":60000,"jitterRatio":0.2,
#  "extraPatterns":0,"retryCodes":["MALFORMED_RESPONSE"],
#  "maxRetriesByCode":{"MALFORMED_RESPONSE":4}}
```

时间是刚才、`pid` 是当前 dsh 进程 ⇒ 这一行确实装上了并且跑过 `apply()`。
文件不存在 ⇒ 没启用/没装进 profile/加载报错。

**心跳只能证明「装上了」，证明不了「重试了」** —— 它只在 `apply()` 时写一次。
要证明重试，用下面的决策台账。

**改完 `index.js` 必须重启 dsh**：profile 的插件是 `link:` 进来的 ES 模块，Node 会缓存已加载的
模块实例，光改文件不会让运行中的进程换实现。判据是心跳文件里的 `at` 变新。

真的发生兜底时，日志里每次重试一条（`ctx.logger.warn`，仅在内存；要看就自己挂 exporter）：

```
llm-retry-guard: provider "opendisign" 第 1/4 次兜底重试（3000ms 后重发）：Tool call "bash": Unexpected non-whitespace character after JSON at position 165
```

### 行为证据一：决策台账（最直接）

配置 `decisionFile` 后，每次决策追加一行 NDJSON：

```bash
tail -3 /home/dongasai/.dsh/storages/llm-retry-guard.decisions.jsonl
# {"at":"2026-11-12T04:59:00.593Z","pid":78871,"turn":1,"step":7,"provider":"opendisign",
#  "code":"MALFORMED_RESPONSE","outcome":"retry","attempt":1,"budget":4,"delayMs":3000,...}
# {... "outcome":"retry","attempt":2,"budget":4,"delayMs":6000,...}
# {... "outcome":"budget-exhausted","attempt":2,"budget":4,...}
```

四种 `outcome` 的含义：

| outcome | 含义 | 下一步看什么 |
| --- | --- | --- |
| `retry` | 判定命中，退避后重发本步 | 记下 `attempt`/`budget`/`delayMs` |
| `budget-exhausted` | 命中但预算用完，交回核心失败 | 提高 `maxRetriesByCode` 或查上游 |
| `passed-through` | 判据不命中（码/文本都不匹配） | `code` 是什么，要不要加进 `retryCodes` |
| `skipped-aborted` | 用户取消，主动不重试 | 正常，不用管 |
| `salvaged` | **就地修补救活了**，没走重试 | 看 `tool`/`rule`/`droppedValues`/`argumentsBytes` |

`salvaged` 行是唯一能证明修补层真干活了的记录（这一层在 `llm/stream`，拿不到 `turn`/`step`，
所以只记 `provider`/`model`/`tool`/`index`/`rule`，靠 `at` 时间戳与 journal 对齐）：

```bash
grep '"outcome":"salvaged"' /home/dongasai/.dsh/storages/llm-retry-guard.decisions.jsonl | tail -2
# {"at":"2026-11-18T…","pid":4356,"provider":"opendisign","model":"deepseek-v4.1-flash-eco",
#  "code":"MALFORMED_RESPONSE","outcome":"salvaged","tool":"mcp__emlog__get_comments","index":2,
#  "rule":"glued","droppedValues":1,"argumentsBytes":9,"message":"Tool call … position 9 …"}
```

**没有台账行** = 根本没进这个钩子（插件没装/不是这一步的错误）。
这正好区分了「没重试」与「用满预算仍失败」—— 两者在界面上都是「爆一次错误然后整轮失败」。

### 行为证据二：journal

兜底重试不改核心事件流，所以「几次失败的 `assistant/attempt` 之后同一 turn 继续跑」也是它生效的证据：

```bash
zstd -dc ~/.dsh/sessions/<workspace>/<session>/session.v4.jsonl.zstd \
  | grep -c '"type":"assistant/attempt"'     # 失败 attempt 条数应大于 1
```

判这次是不是被本插件救的：`assistant/attempt` 条数 > 1，且 `turn/end` 的 `reason.kind` 不是 `error`。
失败的 attempt 里 `failure.code` 会是要接的那个码（如 `MALFORMED_RESPONSE`）。

注意两个容易误判的点：

- **`llm/retry` 事件数是 0 不代表没重试。** 那是内置 `dsh-llm-retry` 的事件，它不认识
  `MALFORMED_RESPONSE`；本插件走 `agent/request-error` 返回 `{kind:'retry'}`，不写任何 journal 事件。
- **看 attempt 的间隔也能印证**：3s→6s 退避（±20% 抖动）+ 一次采样耗时，实测间隔 6.8–10.2s。

### 实测基线一：早期样本（2026-11-12，预算仍是 2 次时）

| turn/step | 采样序列 | 结果 |
| --- | --- | --- |
| 1/6 | 失败 → 失败 → **成功** | 用到第 2 次重试才救回 |
| 1/7 | 失败 → 失败 → 失败 | 用满 2 次，整轮失败 |
| 2/5 | 失败 → **成功** | 第 1 次重试就救回 |
| 2/9 | 失败 → 失败 → 失败 | 用满 2 次，整轮失败 |

当时 4 个命中 step 救回 2 个，于是把默认预算从 2 提到 4。**这份样本后来被证伪了**：
同一会话里成功的那些 step 之后又出现了同码失败（详见基线二）。

### 实测基线二：全量普查（2026-11-18，`~/.dsh/sessions` 全库）

把所有 `assistant/attempt` 拉出来按 `turn:step` 分组后重算：

```bash
# 复算脚本（无依赖，直接在仓库根跑）
node probe/census.mjs
# attempt 总数 3604，多 attempt 的步 754，含 MALFORMED 的步 41，其中被后续 attempt 救回 0
```

| 指标 | 数值 |
| --- | --- |
| attempt 总数 | 3604 |
| 同一步有多次 attempt 的步 | 754 |
| 含 `MALFORMED_RESPONSE` 的步 | 41 |
| 其中被后续重采样**救回**的 | **0** |

**治愈率 0/41**。所以「多试几次总能碰上好的」这个假设不成立 —— 这个码是确定性的：
同一条请求 + 同一份工具表，模型会用同样的方式把参数再粘一次。

同一份普查还给出了坏缓冲的**形态分布**（220 个里 207 个落进两条可修规则，13 个是已知未修的 XML 形态）：

| 形态 | 个数 | 规则 |
| --- | --- | --- |
| 两个完整 JSON 值粘连（`{"id":1}{"count":5}`） | 201 | 取第一个值 → 201/201 过 schema |
| 尾部没闭合（模型把 `</…>`、DSML 残片写进参数） | 6 | 尾部补引号 + 按括号类型补右括号 → 6/6 过 schema |
| JSON 中途切成 XML 参数语法（`{"id": 20</parameter><parameter …`） | 13 | **未修**（已知缺口，见下） |
| 修不了（断在逗号/冒号后、括号对不上、缺 id/工具名、坏缓冲≥2） | 0（本批） | 原样放行 → 走重试 |

「把两个粘连的值**合并**」这个更激进的规则也实测过：能比「只取第一个值」多救 **0** 个，
所以没有采用 —— 合并只会增加污染风险（第二个值常常来自**另一个工具**，属于跨工具污染）。

结论：这个失败**不是靠重试解决的**，是靠修补解决的。重试保留作后备。

### 已知未修：JSON 中途切成 XML 参数语法

220 个坏缓冲里有 **13 个**是这种形状 —— 模型先按 JSON 写了个开头，中途改用 XML 标签：

```
{"id": 20</parameter>
<parameter name="title">[亞洲] 菜那セシル…
```

完整样本里能看到 5 种子形态：`<parameter>` 与 `</parameter>` 配对但不闭合 JSON、
`</parameter>` 前面没有起始标签、夹 `DSML` 残片、`{"id">20` 这种键就被写坏、
以及 XML 里套 JSON 引号（`string="true"` + 转义引号）。

**为什么不修**：要修就得把模型的 XML 参数列表反解成对象，涉及转义、嵌套、
半截标签、属性语法四种东西，任何一处判错都会**造出一个假参数**并让工具按错的参数执行 ——
比失败重试更糟。它占 220 个里的 6%，先明确留作已知缺口。

处理方式：按第三条边界**原样放行**，交回 `agent/request-error` 的重试（4 次预算）。
要修这一族，先得有独立测量（像 `probe/replay.mjs` 那样的全链路回放）证明
「反解后 100% 过 schema」，而不是先上线再看。

## 排错

| 现象 | 先看 |
| --- | --- |
| 完全不重试 | 先看 `mountFile` 心跳文件在不在、时间是不是刚才；不在就是这一行没启用/没装进 profile。在但没台账行 = 进了钩子但判据不命中 |
| 改了代码没变化 | 心跳 `at` 没变新 = 进程还在跑旧模块；重启 dsh |
| `MALFORMED_RESPONSE` 还是整轮失败 | 先查台账有没有 `salvaged` 行：有 = 修补救活了但工具自己报错（那是工具的事）；只有 `retry`/`budget-exhausted` = 修补层判「修不了」已原样放行，看失败文本里的形状是不是断在逗号/冒号后、或坏缓冲不止一个 |
| 修补了但结果不对 | 台账 `rule`/`droppedValues`：`glued` 会丢掉粘连的第二个值（它常来自另一个工具）；`tool` 字段能确认是哪个工具的参数被修了 |
| 报错 `Unexpected non-whitespace character after JSON at position N` | 先看 `Received arguments` 是不是「两个完整 JSON 值粘连」（`...}{...`）。是 → 规则一命中，`position N` 正好是第一个值的结尾；否 → 看 `position N` 处的字符，断在逗号/冒号/XML 标签就是不修的形状 |
| 重试了但还失败 | 是不是撞了别的终态错误（`404`/`invalid request`/`context length`），日志里 `failure.code` 是什么 |
| 等太久 | `maxRetries` 与 `maxDelayMs`；文本路 5 次 × 60s 最坏约 3 分钟 |
| 明明 `rate limit` 却没进本插件 | 正常：那是 `dsh-llm-retry` 的活，看它的 `llm/retry` 事件 |

## 文件地图

| 文件 | 内容 |
| --- | --- |
| [index.js](index.js) | 全部实现：配置校验、判据、退避、`agent/request-error` 处理器、`llm/stream` 修补层（文件头写为什么） |
| [cordis.patch.yml](cordis.patch.yml) | 生效行 + 带注释的配置样例 |
| [probe/probe.mjs](probe/probe.mjs) | 回归探针（`node probe/probe.mjs`）：真实坏样本 + `llm/stream` 透传/修补 + 台账 |
| [probe/census.mjs](probe/census.mjs) | 取证脚本（`node probe/census.mjs`）：全库扫坏缓冲、算重试治愈率、按形状分类 |
| [probe/replay.mjs](probe/replay.mjs) | 全链路回放（`node probe/replay.mjs`）：真实坏样本 → 真瀑布 → 宿主组装器 |
| package.json | 包名、`dsh.bundle.patch` 声明 |

## 上游

三处根因都在上游，本插件是本地兜底，对上游而言仍是可修的 bug：

1. `@deepseek-ai/dsh-llm-pi-ai` 的 `toStreamChunks` 在 `toolcall_end` 发现
   `argumentsError` 时**不发 `block-end`、只抛 `MALFORMED_RESPONSE`**。参数文本其实
   已经在流里一段段吐完了（`toolcall_delta` 全部到达），所以这一层的信息并没有丢 ——
   真正缺的是「谁负责把这段坏文本收尾」。上游的合理修法是：要么在抛出前尝试收尾
   （把问题显式化），要么把「参数坏但流完整」与「流本身坏了」分成两个码。
2. 同一个 `toStreamChunks` 的失败**没有进入任何默认重试表**：该码与
   `INVALID_REQUEST`（请求体问题）语义完全不同，却被当成不可重试的确定性失败。
3. `classifyPiAiError` 漏了并发限流这一类措辞（`0.2.2-alpha.2` 仍未覆盖，已核对）。

## 仓库

<https://github.com/dongasai/dsh-llm-retry-guard>（MIT）

```bash
git clone https://github.com/dongasai/dsh-llm-retry-guard.git
cd dsh-llm-retry-guard
node probe/probe.mjs      # 零依赖，不用装任何东西
node probe/replay.mjs     # 需要本机有 dsh checkout
```
