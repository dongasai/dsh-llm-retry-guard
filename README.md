# @dongasai/dsh-llm-retry-guard

**兜底重试 + 就地修补：让「本会终止整轮」的失败既不白等，也不白死。**

dsh 内置的 `@deepseek-ai/dsh-llm-retry` 只按**失败码**重试它认识的那几种
（默认 `EMPTY_RESPONSE` / `RATE_LIMIT` / `SERVER` / `TIMEOUT` / `TRANSPORT`，
5 次、500ms 起、10s 封顶）。三类真实失败漏在它之外，都会让整轮直接失败：

| 漏在哪 | 上游报什么 | 为什么不重试 |
| --- | --- | --- |
| 采样把工具参数写成坏 JSON | `MALFORMED_RESPONSE`（适配器在发 `block-end` 之前就抛） | 该码不在任何默认 `retryableCodes` 表里 |
| 网关把并发超限报成一句话 | `PI_AI_ERROR`（`Concurrency limit exceeded…`） | 适配器只按文本归类，一个关键词都不中 |
| 上游把流掐断 | `PI_AI_ERROR`（`upstream_stream_interrupted` / `HTTP/2 stream failed` / `upstream_error`） | 归类器不认「流中断」这类措辞，落到兜底码 `PI_AI_ERROR`；该码同样不在码表里 |

第三类是「报错直接停了、一次都没重试」最常见的现场：dsh 的 pi-ai 适配器没有
「流中断」分类分支，而 pi-ai 自己那套可重试措辞（`stream was interrupted`、
`http/2 stream failed`…，见 `pi-ai/dist/utils/retry.js`）在适配器里一次都没被调用过
（`grep` 0 次引用）。

本插件补这一半，分两层，默认全开：

| 层 | 挂在哪 | 什么时候动手 | 做什么 |
| --- | --- | --- | --- |
| 就地修补 | `llm/stream` | 参数坏、且**修得回来** | 补一个 `block-end` 把这次工具调用救活，不等待 |
| 兜底重试 | `agent/request-error`（0.4.0 起为 `agent/request-finish`） | 上面没修（或别的瞬态失败） | 退避后重跑本步，不改请求体 |

关键事实：修补对真实坏缓冲的覆盖率是 **207/221**，而重试对 `MALFORMED_RESPONSE`
的实测治愈率是 **0/41**（见[数据基线](#数据基线)）。所以主力是修补，重试只是后备。

**为什么不改 `node_modules` 里的分类器**：dsh 跑在 `~/.npm/_npx/<hash>/` 下，
改那里的文件会在换版本时随目录一起废掉；本插件住在 profile 里，升级不动它。
两条接缝（`agent/request-error`、`llm/stream`）都是公开扩展点，插件不碰网络凭据、
不改写请求体。DSH 0.4.0-rc.1 起失败请求事件改名为 `agent/request-finish`
（失败放在 `reason.failure`，provider 在 `config.provider`，成功请求也会走该事件）；
本插件同时监听两个事件，以兼容 0.3.x 与 0.4.x。

| 文档 | 只写 | 不写 |
| --- | --- | --- |
| 本文件 | **怎么用**：装、配、确认、协议、排错、验证、边界 | 设计取舍与推导过程 |
| [`index.js`](index.js) 文件头 | **为什么**：「一个 bundle 两半」的取舍、被否掉的方案、上游根因 | 装法与操作步骤 |
| [AGENTS.md](AGENTS.md) | 给 agent 的硬约束 | 用户用法 |

本仓库不另建 `IMPLEMENTATION.md`：设计取舍集中在文件头那 180 行里，
避免第三份文档跟着过期。

## 功能列表

**自动兜底层（对模型不可见）**

- 修好「两个完整 JSON 值粘连」的参数：取第一个值，按该工具 schema 校验后补
  `block-end`（真实样本 201/201 通过）。
- 修好「尾部没闭合」的参数：补引号、按扫描记录的括号类型补右括号（6/6 通过）。
- 修不好就**一格不动**地原样放行，行为与不装本插件完全一致。
- 对 `MALFORMED_RESPONSE` 兜底重试 4 次：3s → 6s → 12s → 24s（合计 36–54s，抖动 ±20%）。
- 认并发/过载措辞并兜底重试 5 次：3s → 6s → 12s → 24s → 48s（合计 74.4–111.6s）。
- 认上游流中断措辞（`stream … interrupted`、`http/2 stream failed`、`malformed tool_call output`、`[code=upstream_error]`）并同样兜底重试 5 次：
  这些失败的真码是 `PI_AI_ERROR`，`dsh-llm-retry` 的默认码表不认，不接就只能整轮失败。
- 按码命中不看文本，适配器改文案也不会漏；只有码没命中时才走文本词表。

**运维侧（自证与审计）**

- 心跳文件：每次 `apply()` 覆写一行 JSON，证明「这一行真的挂上了、跑过了」。
- 决策台账：每次决策追加一行 NDJSON，用来回答「到底重试了没有、修了没有」。
- 全部行为可配（预算、退避、抖动、追加码、追加正则、关掉修补层）。

**不提供什么**

- 不给模型任何工具，不在界面加面板、按钮或设置页。
- 不重试 `RATE_LIMIT` / `429` / `5xx` / `TIMEOUT` —— 那是 `dsh-llm-retry` 的预算。
- 不改写请求体、不改写错误文本、不重新归类上游错误。
- 不修「JSON 中途切成 XML 参数语法」的 11 个样本，以及 3 个缺必填字段的（见[已知边界](#已知边界)）。
- 不把粘连的两个值合并（实测多救 0 个，只增加跨工具污染）。

## 快速开始

### 1. 装插件

本包尚未发布到 npm，**没有 registry 装法**（不能写 `dsh plugin add <包名>`）。
只想用 → 方式一或方式二；边改边用 → 方式三。

#### 方式一：Web 界面（推荐）

DSH Web → 左侧栏**插件** → **添加插件** → 填入下面的 git 地址（或本仓库绝对路径）
→ **安装** → 装完点**立即启用**。

仓库地址：<https://github.com/dongasai/dsh-llm-retry-guard>

- 「添加插件」接受：插件包名（npm 包名）、Git 地址、压缩包、**本地绝对路径**
  （填相对路径会直接报 `a local path must be absolute`）。
- 装完不点**立即启用**，就只是「装着但没启用」，插件行不会挂载。
- 只有侧栏这个「插件」页能装和开关；**设置 → 内置插件**里的清单是只读的。

#### 方式二：命令行 · git 源（分发）

```bash
dsh plugin --profile web add github:dongasai/dsh-llm-retry-guard
# 或
dsh plugin --profile web add git+https://github.com/dongasai/dsh-llm-retry-guard.git
# 钉版本（锁到某个发布标签；不带 # 则跟 main 走，每次装到的都可能是新代码）
dsh plugin --profile web add github:dongasai/dsh-llm-retry-guard#v0.7.0
```

装进来的是**副本**：之后改本仓库代码不影响已装的副本（想边改边用走方式三）。

#### 方式三：命令行 · 本地目录（link，开发）

```bash
dsh plugin --profile web add link:<本仓库绝对路径>
```

装成 `link:` 依赖，代码改动立刻是「已装的那份」。

- 改 [`index.js`](index.js)：**要重启 dsh**。本包是纯 Host（没有 `client.js`），
  没有「刷新页面就生效」那半边。
- 「重启」指重启 dsh 进程：运行中的插件行是启动时合成的，profile 文件改了不会热换实现。

#### 四条通用坑

1. `--profile` **必填**（不写直接报 `required option '--profile <name>' not specified`）。
2. 只加依赖不入 `dsh.profile.bundles` = 装了不挂载。
3. git spec 必须带 `github:` 或 `git+`（`git@github.com:…` 这种 scp 写法会被 pnpm
   当路径，装成指向不存在目录的 `link:` 死链）。
4. 钉版本的 tag 必须真实存在：本仓库当前最新 tag 是 `v0.7.0`，对应 `package.json` 的
   `0.7.0`；不带 `#` 就跟 `main` 走。tag 名不存在（例如把 `v0.5.0` 写成 `0.2`）必然装不上。

#### 装完确认

```bash
dsh --profile web --dump-config | grep -A2 'id: llm-retry-guard'
```

期望看到（`config` 段只会出现你自己配的那几项）：

```yaml
- id: llm-retry-guard
  name: '@dongasai/dsh-llm-retry-guard'
```

没这一行 = 没进 `dsh.profile.bundles`，或包名解析失败。

**运行中的实例要重启才会加载它。**

### 2. 配

不用配就能用（默认路径：修补开 + 按码 4 次 + 按文本 5 次）。要自证就配两个文件：

```yaml
# profile 的 cordis.patch.yml，按 id 覆盖本插件那一行
- id: llm-retry-guard
  config:
    mountFile: ~/.dsh/storages/llm-retry-guard.mount
    decisionFile: ~/.dsh/storages/llm-retry-guard.decisions.jsonl
```

**不用手写 cordis 行**：`package.json` 声明了 `dsh.bundle.patch`，生效行来自本包自带的
[cordis.patch.yml](cordis.patch.yml)（`insert` 一行，id `llm-retry-guard`）。

| 情况 | 界面/文件显示 | 你要做什么 |
| --- | --- | --- |
| 只想确认装上了 | 无任何界面变化 | 配 `mountFile`，重启后看心跳 |
| 想事后查「到底重试了没有」 | 无任何界面变化 | 配 `decisionFile`，`grep` 对应 `code` |
| 某个 provider 自造措辞 | 台账里 `passed-through` | 加 `extraPatterns`（正则源码，大小写不敏感） |
| 400 也想重试 | 台账里 `passed-through`（码是 `INVALID_REQUEST`） | 显式 `retryCodes: [INVALID_REQUEST]` + `maxRetriesByCode: {INVALID_REQUEST: 2}` |

全部配置项与默认值：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `maxRetries` | `5` | 同一步最多兜底几次；用完交回核心（按原错误失败） |
| `initialDelayMs` | `3000` | 首次退避 |
| `maxDelayMs` | `60000` | 退避上限 |
| `jitterRatio` | `0.2` | 抖动比例，`0` 表示不抖 |
| `retryCodes` | `[]` | **追加**按失败码兜底（并进生效码表，内置已含 `MALFORMED_RESPONSE`）。别填 `ABORTED` / `CONTEXT_WINDOW_EXCEEDED` 这类确定性失败 |
| `maxRetriesByCode` | `{MALFORMED_RESPONSE:4}` | 按码覆盖预算；只能比全局 `maxRetries` 更保守（更大或负数会被 `resolveConfig` 拒掉），全局调小到 1 时它也自动收窄 |
| `extraPatterns` | `[]` | 追加文本模式（正则源码），叠加在内置词表之上 |
| `salvage` | `true` | 就地修补开关；`false` = 只留重试层 |
| `mountFile` | 不写 | 挂载心跳路径；`false` 关闭 |
| `decisionFile` | 不写 | 决策台账路径；`false` 关闭 |

内置文本词表（不区分大小写），共 12 条，分两族：

| 族 | 词表 | 来源 |
| --- | --- | --- |
| 并发 / 过载 | `concurrency limit…`、`concurrent requests/sessions/jobs/calls`、`too many concurrent`、`(max) parallel(ism) limit`、`overloaded`、`server busy`、`queue full` | 网关把限流报成一句话（`PI_AI_ERROR`） |
| 上游流中断 | `stream … interrupted`、`response … interrupted`、`http/2 stream failed/reset/closed/…`、`malformed tool_call output`、`[code=upstream_error]` / `[code=upstream_stream_interrupted]` | 适配器把流断/上游 5xx 归成 `PI_AI_ERROR`，该类码默认不在任何码表里 |

第二族就是「报错直接停了、一次都没重试」那类现场：`PI_AI_ERROR` 不在
`dsh-llm-retry` 的默认 `retryableCodes`（`EMPTY_RESPONSE` / `RATE_LIMIT` / `SERVER` /
`TIMEOUT` / `TRANSPORT`）里，码表命中不了，只能靠文本接住。五条措辞逐字来自
`~/.dsh/sessions` 的真实 journal（见[排错](#排错)与 `index.js` 文件头的根因小节）。

刻意**不**命中的相邻措辞：`Stream ended without finish_reason`、
`Upstream stream terminated unexpectedly before completion`、`read ECONNRESET`、
`stream idle timeout`、`Streaming response failed: [502]` —— 这些上游已经归成
`TRANSPORT` / `TIMEOUT` / `SERVER`，有 `dsh-llm-retry` 的预算。

**归属靠两道机制，不是靠「词表里少写几条」**。光靠词表挡不住交叉：真实台账里
`503 {"message":"system cpu overloaded (…)"}` 的码是 `SERVER`（`dsh-llm-retry`
的默认表里有），文本里又有 `overloaded`（本插件词表里有），两层就会各退避一次、
一起啃 provider 的 20 次预算（pid 96162 留下两行 `SERVER` `retry` 反例）。
所以 `shouldRetry` 多问一句：

```
码在自名单表里？            → 重试（显式点名最强，盖过下面所有判断）
上游 retryPolicy 会重试它？ → 放行，把预算留给 dsh-llm-retry
文本词表命中？              → 重试
都不成立                    → 原样放行
```

「上游会不会重试」不靠猜，读的是 `agent/request-error` payload 里**本次请求实际
生效的** `retryPolicy`（`mode: 'always'` ⇒ 一律让路；`mode: 'normal'` ⇒ 看
`retryableCodes`）。拿不到策略时算「没人负责」，文本判据照旧生效 —— 不能因为
问不到就放弃兜底。让路那一行在台账里写 `upstream: true`，事后能分清「判据没认
出来」和「上游已接手、本插件主动让路」。

**`MALFORMED_RESPONSE` 为什么只给 4 次**：它实测治愈率 0/41，每次只是白烧 36–54s
再整轮失败。4 次是给「修补没救到、而这次恰好是毛刺」留的余量，不是主力手段。
想更耐心就调高 `maxRetriesByCode.MALFORMED_RESPONSE`；想更快失败就调成 0（只剩修补层）。

### 3. 用

装好、重启后**不需要任何操作**：下一次采样把参数写坏时插件自己接住 ——
修得好就继续跑工具，修不好就退避重试。

### 4. 确认它真的在工作

```bash
cat ~/.dsh/storages/llm-retry-guard.mount
# {"at":"2026-11-18T16:12:32.956Z","pid":1023238,"name":"llm-retry-guard",
#  "maxRetries":5,"initialDelayMs":3000,"maxDelayMs":60000,"jitterRatio":0.2,
#  "extraPatterns":0,"retryCodes":["MALFORMED_RESPONSE","INVALID_REQUEST"],
#  "maxRetriesByCode":{"MALFORMED_RESPONSE":4,"INVALID_REQUEST":2},
#  "salvage":true,"decisionFile":"…/llm-retry-guard.decisions.jsonl"}
```

判据三条，缺一不可：

1. 文件存在；
2. `at` 是刚才、`pid` 是当前 dsh 进程号（改完代码重启后 `at` 必须变新）；
3. `salvage` 是 `true`（只表示这一层开着，不代表它干过活）。

上面这份是本机实际内容，`retryCodes` / `maxRetriesByCode` 里多出来的
`INVALID_REQUEST` 来自 profile 的显式点名，不是插件默认值。

**心跳只证明装上，证明不了动作** —— 要证明动作，看台账：

```bash
grep '"outcome":"salvaged"' ~/.dsh/storages/llm-retry-guard.decisions.jsonl | tail -1
# {"at":"2026-11-18T03:47:53.441Z","pid":597975,"provider":"opendisign",
#  "model":"deepseek-v4.1-flash-eco","code":"MALFORMED_RESPONSE","outcome":"salvaged",
#  "tool":"bash","index":0,"rule":"glued","droppedValues":1,"argumentsBytes":405,"message":"…"}
```

## 结构

| 文件 | 作用 |
| --- | --- |
| [`index.js`](index.js) | 全部实现：配置校验、判据、退避、`agent/request-error` 处理器、`llm/stream` 修补层；前 180 行文件头写为什么 |
| [`cordis.patch.yml`](cordis.patch.yml) | 装配行（`insert`，id `llm-retry-guard`）+ 带注释的配置样例 |
| [`probe/probe.mjs`](probe/probe.mjs) | 回归探针：纯函数 + 两条接缝的行为，零外部依赖 |
| [`probe/census.mjs`](probe/census.mjs) | 取证脚本：全库扫坏缓冲、算重试治愈率、按形态分类 |
| [`probe/replay.mjs`](probe/replay.mjs) | 全链路回放：真实坏样本 → 插件 → 真 cordis 瀑布 → 宿主组装器 |
| [`package.json`](package.json) | 包名、`exports`、`dsh.bundle.patch` 声明、三个 `scripts` |

**Host 面**：零运行期依赖（只用 `node:fs`），`ctx` 上只用三样东西 ——
`ctx.on`（注册两条接缝）、`ctx.logger.warn`（内存日志，不落盘）、
`ctx.effect`（卸载时打断正在等待的退避）。没有 `inject`、没有 `provide`、
没有可选服务，因此没有任何降级分支。

**扩展点占用**（两条都用 `ctx.on(name, listener)` 注册，不传第三参数）：

| 扩展点 | 注册物 | 条件 | order / priority / patterns |
| --- | --- | --- | --- |
| `agent/request-error` | 一个 waterfall 监听器 | 恒开 | 都没设：`prepend` 未传（追加到尾部）、无 `global`、无优先级、无 `patterns` |
| `llm/stream` | 一个 waterfall 监听器 | 仅 `salvage: true` | 同上；直接 `return` 自己的流，接管下游 |

因为是 waterfall 而非独占钩子，注册顺序不影响结论：`dsh-llm-retry` 在码不在表里时
`return next()`，走到谁都会得到 `{kind:'retry'}`。`salvage: false` 时**完全不注册**
`llm/stream`（否则会白扣住一个 `finish`）。

**不占**：没有 HTTP 路由、没有槽位、没有模型工具、没有设置页、没有 `client.js`
（浏览器半边不参与，刷新页面不会让任何改动生效）。

## 线上协议

本插件不开路由、不暴露任何端点。它的「协议」是两条接缝的报文形状。

### 接缝一：`agent/request-error`（0.4.0 起为 `agent/request-finish`，waterfall）

请求 payload（只读，由 `dsh-agent-loop` 派发）：

```json
{
  "turn": 4,
  "step": 23,
  "provider": "opendisign",
  "failure": { "code": "MALFORMED_RESPONSE", "message": "Tool call \"read\": …" },
  "retryPolicy": { "mode": "normal", "maxRetries": 5, "retryableCodes": ["…"], "backoff": {} },
  "signal": "AbortSignal"
}
```

插件只用 `turn` / `step` / `provider` / `failure` / `signal` 五个字段；
`retryPolicy` 是 `dsh-llm-retry` 用的，本插件只读不写，也不据此改预算。

返回值只有三种含义：

| 返回 | 含义 |
| --- | --- |
| `{ kind: 'retry' }` | 重试本步（`dsh-agent-loop` 走 `continue`，`firstAttempt` 已是 `false`，**不会重复追加用户消息**） |
| 调用 `next()` 后不返回自定义值 | 交回核心，按原错误失败 |
| abort 期间返回 `undefined` | 同上：把决策交回核心收尾 |

### 接缝二：`llm/stream`（waterfall）

输入是下游的 `AsyncIterable<chunk>`，输出是自己生成的流。插件只认四种 chunk，
其余原样透传：

| chunk | 插件怎么用 |
| --- | --- |
| `tool-call-delta` | 按 `index` 累积 `id` / `name` / `argumentsDelta`（已闭合的 index 不再收） |
| `block-end` | `block.type === 'tool-call'` 时标记该 index 已闭合、丢弃累积缓冲 |
| `finish` | 扣住不吐，等流结束再决定吐原始的，还是吐修补后的 |
| 其余（`block-start` / `text-delta` / `usage` …） | 原样透传 |

坏采样的流尾长这样（`tool-call-delta` 一段段都到了，但**没有** `block-end`）：

```json
{"type":"tool-call-delta","index":2,"id":"call_00_…","name":"mcp__emlog__get_comments","argumentsDelta":"{\"count\": 5}"}
{"type":"usage","usage":{"inputTokens":1200,"outputTokens":88}}
{"type":"finish","reason":{"kind":"error","failure":{"code":"MALFORMED_RESPONSE","message":"…position 9…"}}}
```

修得好时，最终只多一个 `block-end`、并把错误 `finish` 换掉：

```json
{"type":"block-end","index":2,"block":{"type":"tool-call","id":"call_00_…","name":"mcp__emlog__get_comments","arguments":"{\"id\": 1}"}}
{"type":"finish","reason":{"kind":"tool-calls"}}
```

放行（不修）的条件，任一条成立即原样透传：

| 条件 | 原因 |
| --- | --- |
| `finish.kind` 不是 `error`，或码不是 `MALFORMED_RESPONSE` | `aborted` 与别的码不归这一层 |
| 未闭合缓冲不只一个 / 一个都没有 | 协议实测恒为 1 个（221/221）；多于 1 个时无法确定该补哪块 |
| 缺 `id` 或工具名 | 合成的调用无法被下游认领，空 `id` 在并行工具批里会互相撞车 |
| 工具不在本次请求的 `tools` 里 | 没有 schema 可校验 |
| 两条规则都不成立，或结果过不了 schema | 宁可修不好，也不要修错 |
| 参数文本超 200,000 字符 | 挡住「异常长输入 + 无界扫描」 |

放行时抛出的错误原样抛给下游，已吐出的 chunk 一个不丢。

## 安全模型

1. **信任围栏**：只在进程内处理已经到达的 chunk。不发起新请求、不重发采样、
   不读网络凭据、不碰 `baseURL` / `apiKey`（请求对象只读，从不改写）。
2. **密钥不出 Host**：心跳与台账只写失败码、`tool`、`rule`、字节数，
   以及失败消息的前 160 字符（超长时补 `…`）；不写请求体、不写响应原文、不写文件内容。
3. **操作白名单**：修补只允许两个动作 —— 补**一个** `block-end`、
   把错误 `finish` 换成 `{kind:'tool-calls'}`。不删 chunk、不改已有 chunk、不重排顺序。
4. **不静默重试**：配了 `decisionFile` 时每个决策都落一行（含 `attempt` / `budget` /
   `delayMs`）；用户点停止（abort）期间**不**重试，直接交回核心。
5. **失败不改行为**：心跳/台账写失败只吞掉异常，不影响主路径；修补判据抛错一律
   退化成原样放行。

**这不是什么**：

- 不是权限隔离 —— 能改本机 profile 的人本来就能改插件代码；
- 不是错误分类修复 —— 上游把并发限流归成 `PI_AI_ERROR` 这件事没被纠正，
  本插件只是按文本接住它；
- 不是「所有错误都重试」—— `RATE_LIMIT` / `5xx` / `TIMEOUT` 由 `dsh-llm-retry`
  按 provider 预算处理，本插件刻意完全不碰，避免两层叠加突破预算。

## 与 Agent 的关系

- **不给模型任何工具**：本插件不注册 tool，模型看不到「修补」「重试」这类能力。
- **两条接缝对模型不可见**：被修补的那次工具调用，模型看到的就是一次正常返回；
  「刚才重试了 3 次」也不会写进上下文。
- **隔离规则**：插件不向 prompt 注入任何东西，不读会话内容，只处理流里的 chunk
  与失败对象；台账/心跳是给人看的旁路文件。
- **人机差异**：人能看到心跳、台账、界面上的错误横幅；模型只看到「成功」或「失败」。
  想分辨「没重试」与「重试到用满预算」，只能由人查台账。

## 排错

先看两件事：**心跳文件在不在**（决定装没装、跑没跑 `apply()`），
再 `grep` **台账里这个码的行**（决定进没进钩子、判据命中没有）。

| 现象 | 原因 | 处置 |
| --- | --- | --- |
| 完全不重试、也不修补 | 这一行没装进 profile / 没启用 | 侧栏**插件**页确认开关；`dsh --profile web --dump-config \| grep -A2 'id: llm-retry-guard'` |
| 心跳文件不在 | 同上，或加载时报错 | 看 `--dump-config` 里有没有这一行；没有就重装或补 `dsh.profile.bundles` |
| 心跳在、台账一行都没有 | 插件挂了但这次失败没进钩子 | 确认失败发生在**模型请求**这一步（工具/压缩/子代理失败不走这两条接缝） |
| 心跳在、只有 `passed-through` | 判据不命中：码不在生效码表、文本也不匹配 | 看该行 `code` 与 `message`，决定加 `retryCodes` 还是 `extraPatterns` |
| 台账 `passed-through` 且带 `upstream: true` | **不是命中失败**：这个码在上游 `retryPolicy` 的 `retryableCodes` 里，本插件主动让路给 `dsh-llm-retry` | 不用处置；想让本插件也接手就显式 `retryCodes` 点名（点名盖过让路） |
| 同一个失败像是被重试了两次、间隔也对不上 | 两层都在退避：码被上游接、文本又被本插件接 | v0.5.0 起已由 `upstream: true` 让路堵住；更早版本看台账里同一 `turn:step` 是不是既有 `llm/retry` 又有本插件的 `retry` |
| 报错是 `PI_AI_ERROR` + 「流中断」措辞（`The response was interrupted` / `HTTP/2 stream failed` / `upstream_error`）却没重试 | v0.5.0 之前的版本里内置词表没有这一族；升级前只能自己加 `extraPatterns` | 升到 ≥ v0.5.0（内置 5 条流中断正则：见配置节的词表），或临时 `extraPatterns: ['stream\\s+interrupted']` |
| 台账里有 `salvaged`，但工具仍报错 | 修补救活了调用，报错来自工具自己（schema/权限/路径） | 看该行 `tool` / `rule` / `droppedValues`；不是本插件的问题 |
| 修补了但参数不对 | `glued` 规则会丢掉粘连的第二个值（它常来自**另一个工具**） | 台账 `droppedValues` + `tool` 确认是哪个参数被修；必要时 `salvage: false` |
| 报错仍是 `Unexpected non-whitespace character after JSON at position N` | 形状不在两条规则内（断在逗号/冒号后、XML 中途、括号对不上、坏缓冲 ≥2） | 看 `Received arguments` 里 `position N` 处的字符：是 `}{` 就该被修，否则是已知未修形状 |
| 动了代码但行为没变 | Node 缓存了已加载的模块实例，进程还在跑旧实现 | 重启 dsh；判据是心跳 `at` 变新 |
| 装完就报 `restart-required` / `no-hmr` | 该 profile 没开 HMR，保存的变更要重启才应用 | 重启 dsh 实例 |
| 重试很久最后还是失败 | 撞上 `budget-exhausted`（预算用完），或另一个终态错误 | 台账看 `attempt` / `budget`；结构性错误（`invalid request` / `context length`）别加预算 |
| 等太久 | `maxRetries` 与 `maxDelayMs` 组合太大 | 文本路 5 次最多约 111.6s；按需调小 `maxRetries` 或 `maxDelayMs` |
| 明明 `rate limit` 却没进本插件 | 正常：那是 `dsh-llm-retry` 的活（默认 `retryableCodes` 含 `RATE_LIMIT`） | 看它的 `retryPolicy.retryableCodes` 与 `maxRetries` |
| `dsh plugin add link:…` 报 `a local path must be absolute` | 填了相对路径 | 换绝对路径 |
| git 装法钉的 tag 不存在 | tag 名拼错，或该版本还没打 | `git ls-remote --tags origin` 列出真实 tag；本仓库当前是 `v0.7.0` |
| 心跳 `pid` 不是当前 dsh | 多个 dsh 实例写同一个心跳路径 | 每个 profile 用各自的 `mountFile` |
| `--dump-config` 报 `EROFS` | 该 profile 目录不可写（它会写 `package.json.lock`） | 换有写权限的机器/用户，或用侧栏插件页看状态 |

环境干扰两条：`probe/census.mjs` 与 `probe/replay.mjs` 读 `~/.dsh/sessions`
（用 `zstd` 解压）、`replay` 还要找到本机 dsh checkout；在只读沙箱里跑，
写 `~/.dsh` 会 `EROFS`（只影响写，不影响读）。

## 怎么验证

分两层：命令行能验什么，界面上要勾什么。

### 命令行

| 命令 | 期望输出 | 依赖 |
| --- | --- | --- |
| `node probe/probe.mjs` | `probe: llm-retry-guard 全部通过` | 零依赖，不起 dsh |
| `npm run probe` / `census` / `replay` | 同上（等价入口） | 同上 |
| `node probe/census.mjs` | 见下「数据基线」的普查块（不带 schema 时 `unterminated` 记 9、`notSalvaged` 记 11） | 只读 journal + `zstd` |
| `node probe/census.mjs --schemas <schema表>` | 多出 `schemaChecked` / `schemaPassed` / `schemaRejected` | 另需 schema 表（格式 `[[工具名, schema], …]`） |
| `node probe/replay.mjs` | `全部通过（修补 207/207，已知未修 14 个按设计放行）` | 需要本机 dsh checkout，找不到**报错退出**，不假装通过 |
| `dsh --profile web --dump-config \| grep -A2 'id: llm-retry-guard'` | `- id:` + `name:` 两行 | 需要可写的 profile |
| `cat ~/.dsh/storages/llm-retry-guard.mount` | 一行 JSON，`at` 是刚才 | 配了 `mountFile` |
| `grep '"outcome":"salvaged"' <台账>` | 有行 = 修补层真干过活 | 配了 `decisionFile` |

探针覆盖（`probe/probe.mjs` 单个文件 **309 条断言**，17 个小节，分项之和 = 309；
「一条」= 一次 `assert.equal/deepEqual/ok/throws/match` 调用，可用
`grep -cE 'assert\.(equal|deepEqual|ok|throws|match)\(' probe/probe.mjs` 复核）：

| 段 | 覆盖点 | 断言数 |
| --- | --- | --- |
| 一、配置 | 默认值、内置词表 12 条且全为大小写不敏感正则、未知键拒收、非法值（负数/越界/`initialDelayMs > maxDelayMs`）、非法正则、`retryCodes` 去重、`salvage` 布尔校验、导出对象冻结 | 36 |
| 二、判据 | `MALFORMED_RESPONSE` 按码命中；三种真实并发文本命中；五条真实「上游流中断」措辞命中；相邻码与确定性码不命中；`404` / `deferred` / `pending` / `context length` / `rate limit` / `502` / `504` / `TRANSPORT` / `TIMEOUT` / `AUTH` 措辞不命中 | 31 |
| 二续一、归属守卫 | `upstreamHandlesCode` 七种形状（`always` / 命中 / 未命中 / 空码 / 缺码表 / 未知 `mode` / `undefined`）；`503 system cpu overloaded` 有策略时让路、无策略时仍接住；显式点名盖过让路；`PI_AI_ERROR` 不被误伤 | 16 |
| 二续、按码命中 | 只有生效码表里的码才吃按码预算；残留预算键不吃 | 11 |
| 三、退避 | 单调、封顶、抖动区间、`random` 注入 | 5 |
| 四、处理器 | `retry` 决策形状、按 `turn:step` 计数与清零、超限回退；流中断与归属让路**走完整处理器**（排退避 / 不排退避） | 25 |
| 四续、等待期 abort | 进来就 abort / 等到一半 abort → 都把决策交回核心 | 1 |
| 四续二、按码预算 | 400 只试 2 次、并发限流仍用全局 5 次 | 7 |
| 四续三、默认路径 | 无配置时 `MALFORMED_RESPONSE` 开箱即重试，且补 4 次 | 11 |
| 五、真实 sleep | 用真计时器验「等到点才返回」与「中途打断立刻返回」 | 4 |
| 五续、挂载心跳 | 一行 JSON 字段齐全、`false` 关闭、写失败不影响启动 | 13 |
| 五续二、台账 | `retry` / `budget-exhausted` / `passed-through` 行的字段；让路行带 `upstream: true`；写失败仍完成修补 | 18 |
| 六、修补纯函数 | 真实坏样本判真假、括号类型顺序、悬着反斜杠、纯函数契约（不抛 / 可重放） | 57（含 **21 个「必须拒绝」**） |
| 七、`llm/stream` 监听 | 正常流逐 chunk 透传；坏采样补**恰好一个** `block-end`；上游抛错原样抛 | 35（含 **10 种「必须放行」**） |
| 八、真实 cordis 瀑布 | 假 `ctx` 只是契约，这一节拿真 `Context` 复核注册与派发 | 19（找不到 `cordis` 时明说跳过） |
| 九、`salvaged` 台账 | 修好要能 `grep` 证明；字段齐全；`salvage: false` 不写 | 17 |
| 九、导出面 | `name` / `apply` / 七个纯函数可导出 | 3 |

探针自己也被变异测过：把关键判据挨个改坏（取最后一个值、去掉 schema 校验、允许空
`id`、允许两个坏缓冲、`aborted` 也动手、不扣住 `finish`、`salvage: false` 仍挂线、
不检查污染尾部…），每一种都会让探针失败。五条流中断正则逐条删掉、逐条改成
永不匹配的哨兵，同样每次都失败（不是一次性看个绿灯就算了）。

`probe/replay.mjs` 的验收标准：**判据说能修就必须真修好**（恰好一个 `tool-call`、
`id` / `name` 与流一致、`arguments` 可 `JSON.parse`、必填字段齐、终态 `{kind:'tool-calls'}`、
该块恰好 1 个 `block-end`）；**判据说不能修就必须一格不动**（终态仍是 `error`）。
判据不是另写一份，而是直接调 [`index.js`](index.js) 导出的 `salvageToolArguments`。

### 数据基线

2026-12-07 全库复算（`~/.dsh/sessions`，4453 次 `assistant/attempt`、665 个会话文件）：

```
$ node probe/census.mjs --schemas <schema表>
census: attempt 总数 4453，多 attempt 的步 901，含 MALFORMED 的步 41，其中被后续 attempt 救回 0
{
  "malformedAttempts": 221,
  "attemptsWithExactlyOneBadBuffer": 221,
  "otherBufferShapes": 0,
  "badBuffers": 221,
  "salvagedBy": { "glued": 201, "unterminated": 6 },
  "notSalvaged": 14,
  "missingId": 0,
  "missingName": 0,
  "schemaChecked": true,
  "schemaPassed": 207,
  "schemaRejected": 0
}
```

| 指标 | 数值 |
| --- | --- |
| 含 `MALFORMED_RESPONSE` 的坏 attempt | 221 |
| 每次坏 attempt 里恰好一个坏缓冲 | 221 / 221 |
| 两条规则修好并通过 schema | 207（`glued` 201 + `unterminated` 6） |
| 已知未修 | 14（XML 形态 11 + 缺必填字段被 schema 拒 3） |
| 含该码、且**有后续重采样**的步 | 41 |
| 其中被后续重采样**救回**的 | **0**（治愈率 0/41） |
| 含该码、但**只跑过一次**（重试层本来也无从救）的步 | 114 |

形态分布，分项之和 = 221：`glued` 201 + `unterminated` 6 + 未修 14。
未修的 14 个再分层：**11 个**是 XML 参数语法（模型先写 `{"id": 20`，接着吐
`</parameter><parameter name="title">…` 或 DSML 残片，判据直接不成立）；
**3 个**是尾部补成合法 JSON 了、但缺必填字段（1 个 `bash` 缺 `description`、
2 个 emlog 工具缺 `title`）被 schema 拒 —— 这两类都按设计原样放行。
坏缓冲最长 6031 字符、最短 18 字符（`MAX_SALVAGE_INPUT` 取 200,000，是实测上限的 33 倍）。
221 个坏缓冲分布在 16 个工具上，`bash` 占 117 个（53%）。

全链路回放（`node probe/replay.mjs`，221 个真实坏 attempt 逐个走完）：

```
replay: 221 个真实坏 attempt 走完「插件修补 → 宿主 Accumulator → 宿主 Assembler」
replay: schema 16/16 个工具用真实校验，其余宽松 {type:object}
replay: 修补形态 {"trimmed":201,"none":14,"closed":6}
replay: 已知未修（按边界原样放行，不算回归） 14
replay: 失败 0
replay: 全部通过（修补 207/207，已知未修 14 个按设计放行）
```

### 台账基线

台账是**活文件**，跑着的实例每决策一行、只增不减。下面是 **2026-12-07T15:06Z 的快照**
（`2026-11-14T17:32Z` → `2026-12-07T15:06Z`，1183 行、22 个 pid），分项之和 = 1183：

| outcome | 行数 | 分项（按码 / 按规则） |
| --- | --- | --- |
| `retry` | 112 | `MALFORMED_RESPONSE` 86、`INVALID_REQUEST` 23、`SERVER` 2、`RATE_LIMIT` 1 |
| `budget-exhausted` | 12 | `INVALID_REQUEST` 9、`MALFORMED_RESPONSE` 3 |
| `passed-through` | 1005 | `TIMEOUT` 369、`TRANSPORT` 357、`SERVER` 246、`RATE_LIMIT` 10、`CONTEXT_WINDOW_EXCEEDED` 7、`PI_AI_ERROR` 6、`QUOTA` 5、`AUTH` 3、`EMPTY_RESPONSE` 2 |
| `salvaged` | 54 | `glued` 45、`unterminated` 9 |
| `skipped-aborted` | 0 | 这期间没有在等待期被取消 |

112 行 `retry` 落在 66 个 `pid|turn:step` 上（59 个不同 `turn:step`），`attempt` 分布
1 次 72 行、2 次 25 行、3 次 9 行、4 次 6 行；`delayMs` 实测 2448–28692ms，
与「3s 起、每次翻倍、24s 封顶、±20% 抖动」一致。

1005 行 `passed-through` 说明「判据刻意不碰 `rate limit` / `5xx` / `timeout`」
不是纸面规则；54 行 `salvaged` 说明修补层在生产里确实动过手（覆盖 11 个工具，
最大一次 1500 字节）。

`retry` 里的那 **2 行 `SERVER`** 是归属守卫的直接来由，逐行可查：

```
2026-11-25T23:32:08.112Z newapi-wending attempt 1 503: {"message":"system cpu overloaded …
2026-11-25T23:32:11.665Z newapi-wending attempt 2 503: {"message":"system cpu overloaded …
```

`SERVER` 在 `dsh-llm-retry` 的默认 `retryableCodes` 里，本该由它退避；但文本里
有 `overloaded`，命中了本插件的并发/过载词表，于是两层对同一个失败各退避一次、
共同啃 provider 那 20 次预算。v0.5.0 起 `shouldRetry` 读 payload 里生效的
`retryPolicy`，这种交叉会直接让路（台账写 `upstream: true`），不再出现这两行。

**为什么是让路而不是「抢先重试」**：`dsh-llm-retry` 在码命中时会走 provider 的
`maxRetries`（本机配的是 20 次、退避到 220s），预算本来就宽；本插件再插一手只会
让它更晚撞上限，还会把 `providerRetryAfterMs` 之类的服务端指示绕过去。
本插件要补的是**它根本不碰**的那部分（码不在表里的失败），不是和它抢活干。

**这 6 行 `passed-through` 的 `PI_AI_ERROR` 就是 v0.5.0 要修的东西**，逐行可查：

```
2026-11-18T05:55:28Z opendisign      [code=upstream_error] The request could not be completed.
2026-11-20T07:26:23Z opencode-go-free Provider finish_reason: content_filter
2026-11-20T17:46:04Z opencode-go-free Provider finish_reason: content_filter
2026-11-20T21:31:14Z opencode-go-free Provider finish_reason: content_filter
2026-11-20T22:00:08Z opencode-go-free Provider finish_reason: content_filter
2026-12-07T12:37:05Z newapi-wending   [code=upstream_stream_interrupted] The response was interrupted. Please retry.
```

6 行里 4 行是 `content_filter`（**确定性**，不该重试，v0.5.0 之后仍然放行）；
另外 2 行（`upstream_error` 与 `upstream_stream_interrupted`）现在会命中文本词表。
最后那行就是用户报的那次失败：`attempt:0`、`outcome:passed-through`，同一
`turn:step` 的 journal 里 `llm/retry` 事件数 = 0。

### 界面侧清单

本插件没有任何界面元素，所以这一层勾的是「行为在 Web 里是不是对」：

- [ ] 重启 dsh 后 `cat` 心跳，`at` 变新、`pid` 等于当前进程号。
- [ ] 侧栏**插件**页能看到本插件卡片，开关是「已启用」。
- [ ] 插件详情里的长描述来自本文件（未声明 `meta.detail` 时回落到目录里的 README）。
- [ ] **设置 → 内置插件**清单里找不到本插件（该页只负责查看与状态，不负责装）。
- [ ] 界面上没有新增面板、按钮、设置页（本插件零 UI）。
- [ ] 触发一次粘连型坏采样：界面**不再**弹 `Unexpected non-whitespace character…`，
      工具直接按修好的参数执行。
- [ ] 该次之后台账出现 `salvaged` 行，`tool` 与刚才调用的工具一致。
- [ ] `droppedValues: 1` 时，确认第二个被丢的值确实来自另一次/另一个工具调用。
- [ ] `rule: "unterminated"` 的样本：执行结果里的参数与模型写的内容一致（只补了收尾）。
- [ ] 撞到 11 个 XML 形态 / 3 个缺必填字段之一：仍然失败，且台账里是 `retry` / `budget-exhausted`
      —— 这是已知边界，不是回归。
- [ ] 在等待期点**停止**：界面立刻结束，台账出现 `skipped-aborted`（或没有新的
      `retry` 行），不会在后台继续重发。
- [ ] 关掉插件（插件页开关）+ 重启：同样的坏采样恢复成「一次错误 + 整轮失败」。
- [ ] 配 `salvage: false` + 重启：`salvaged` 行消失，坏采样退回 `retry` 行。
- [ ] `salvage: false` 下工具参数错误由工具自己报（可恢复的 `toolErrorResult`），
      整轮不再直接死。
- [ ] 暗色/亮色主题切换：无任何变化（零 UI 元素）。
- [ ] 两个 dsh 实例并发时，各自的 `mountFile` 在各自 profile 里，`pid` 不串。

## 已知边界

1. **11 个 XML 形态未修**。模型先写 `{"id": 20`，中途改用
   `</parameter><parameter name="title">…`。原因：反解需要处理转义、嵌套、半截标签、
   属性语法四种东西，任何一处判错都会**造出一个假参数**并让工具按错的参数执行。
   代价：这 11 个（占 221 的 5%）只能走重试，而重试实测治愈率 0/41，等于必败。
   另有 3 个尾部能补成合法 JSON、但缺必填字段（1 个 `bash` 缺 `description`、
   2 个 emlog 工具缺 `title`）被 schema 拒，同样按设计放行。
2. **重试对 `MALFORMED_RESPONSE` 基本无用**。原因：它是确定性的 —— 同一条请求、
   同一份工具表，模型会用同样方式再粘一次。代价：默认 4 次意味着失败时要白等
   36–54s，只有修补层能真正救回。
3. **刻意不碰 `RATE_LIMIT` / `429` / `5xx` / `TIMEOUT`**。原因：这些已由
   `dsh-llm-retry` 花 provider 自己配的预算（默认 5 次、10s 封顶；本机 qoder 那行
   配到 20 次、220s 封顶）。代价：这类失败本插件完全不兜底，想追加只能改
   `dsh-llm-retry` 的配置或往 `retryCodes` 里点名。
4. **`INVALID_REQUEST` 不是默认项**。原因：400 多数是结构性的（请求体里有网关不认的
   东西），重发还是同一个 400；且该码也覆盖 `payload too large` / `413`。代价：显式点名
   后，超大请求体会被无用地试 2 次（约 9s）再照原样失败。
5. **放行即等价于不装**：修补只在「确认坏了且修得好」时动手。代价：判据保守，
   有些形状（断在逗号/冒号后、多坏缓冲）明明还有信息也不修，宁可交给重试。
6. **只处理「恰好一个坏缓冲」**。原因：多于一个时无法确定补哪块，硬修会造出重复调用。
   代价：这类样本直接放行；协议侧实测 221/221 都是 1 个，所以代价目前是 0。
7. **修补输入上限 200,000 字符**。原因：挡住异常长输入 + 无界扫描。代价：超限一律不修
   （实测最长 6031 字符，余量 33 倍）。
8. **计数在内存，按 `turn:step` 清零，不跨进程持久化**。原因：单次重试最长 60s，
   持久化没有收益。代价：重启后同一 step 的已用次数从 0 重新算。
9. **依赖上游实现细节**：`BlockAssembler` 会用累积 delta 现场拼没有 `block-end` 的块、
   `finish` 永远是最后一个 chunk、坏缓冲恰好一个。原因：这三条是从协议实测出来的，
   不是猜的。代价：上游若改成「不发 `finish` 就结束」或「多个坏缓冲」，这一层会退化成
   原样放行（不会更糟，但也不再救活）。
10. **自证只有文件**。原因：`ctx.logger` 在本 harness 里只有内存 exporter
    （1000 条缓冲、不落盘、不进界面），所以 `warn` 在 GUI 和磁盘上都看不到。
    代价：不配 `mountFile` / `decisionFile` 就没有任何本机证据，只能数 journal 里的
    `assistant/attempt`。
11. **写证据失败静默**：`appendDecision` / `writeMountHeartbeat` 的异常被吞掉。
    原因：审计通道不能反过来搞挂主路径。代价：磁盘满/权限错时少一条证据，且没有提示。
12. **没有 HMR 时改代码必须重启**。原因：profile 插件是 `link:` 的 ES 模块，
    Node 缓存模块实例。代价：改 [`index.js`](index.js) 后不重启，跑的还是旧实现，
    只能靠心跳 `at` 是否变新来分辨。
13. **流中断只按文本接住，不是分类修复**。原因：`PI_AI_ERROR` 这个兜底码没有分支可加，
    上游要补的是 `classifyPiAiError` 的「流中断」分支（或用 pi-ai 自己的
    `RETRYABLE_PROVIDER_ERROR_PATTERN`）。代价：网关换一种措辞（比如
    `stream disconnected before completion`、`ended the response before it was complete`）
    就漏掉了 —— 这几条已实测是安全的（语料 0 命中、语义确定可重发），但没有真实
    样本，所以**没**写进内置词表；遇到了用 `extraPatterns` 加。

## 相关文件

| 文件 | 关系 | 什么时候打开 |
| --- | --- | --- |
| [`index.js`](index.js) | 全部实现 + 为什么（前 180 行文件头） | 想改判据、查某个数字怎么来的、看被否掉的方案 |
| [`cordis.patch.yml`](cordis.patch.yml) | 装配行（id `llm-retry-guard`）+ 配置样例注释 | 想知道默认配置长什么样、想抄一份 config |
| [`probe/probe.mjs`](probe/probe.mjs) | 回归探针，309 条断言 | 改完判据先跑它；想加一个新形状的样本 |
| [`probe/census.mjs`](probe/census.mjs) | 形态普查 / 治愈率复算 | 怀疑数字过期、想重算 221 与 0/41 |
| [`probe/replay.mjs`](probe/replay.mjs) | 全链路回放（221 个真实样本） | 改修补规则后，证明「说能修的真的修好了」 |
| [`package.json`](package.json) | 包名、`exports`、`dsh.bundle.patch`、`scripts` | 换版本号、加脚本、看 `files` 白名单 |
| [AGENTS.md](AGENTS.md) | 给 agent 的约束 | 让 agent 改这个仓库之前 |
| [LICENSE](LICENSE) | MIT | 分发前确认许可 |

## 仓库

<https://github.com/dongasai/dsh-llm-retry-guard>（MIT，未发 npm）

```bash
git clone https://github.com/dongasai/dsh-llm-retry-guard.git
cd dsh-llm-retry-guard
node probe/probe.mjs      # 零依赖，不用装任何东西，309 条断言
node probe/replay.mjs     # 需要本机有 dsh checkout，否则非零退出
```
