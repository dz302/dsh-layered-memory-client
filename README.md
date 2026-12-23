# dsh-layered-memory-client

DeepSeek Harness（DSH）**纯本地**分层记忆工具插件。

- 记忆保存在**当前工程目录内**（默认 `<工程目录>/.dsh-memory/`），不同工程互不影响。
- **不向任何外部服务发送数据**：插件没有任何网络代码（不导入 `fetch`/`http`/`https`/`net`/`dns`，不读远端地址）。
- **只在显式调用工具时读取**：没有自动注入上下文、没有后台轮询、插件自身不调用任何 LLM。
- 兼容 DSH `^0.3.0-rc.4`（在 0.3.0-rc.4 上测试）。零运行时依赖（只用 Node 内置模块）。

> v0.3.0 与 v0.2.0 的本地 `memory.jsonl` 向后兼容：旧条目读取时自动补齐默认元数据，旧索引自动重建。

## 设计边界：DSH 管会话，插件管跨会话工程记忆

- **DSH**：当前会话的工作记忆、会话日志与会话内 compaction（压缩）。
- **本插件**：跨会话的结构化工程记忆，落在工程目录的本地文件里；只在工具被调用时读写。
- **方式 A（默认）**：由 DSH 里的 Agent 在需要时调用 `layered_memory_record_summary`（固定字段摘要）和 `layered_memory_add_facts`（逐条事实抽取）提交结构化记忆；插件负责校验格式、存盘、三维排序与预算召回。插件不额外调用模型，不产生新的数据出境路径。
- 插件会校验字段格式/枚举/范围，但**无法验证语义真伪**：是否“只抽用户明确陈述”取决于调用方 Agent 的遵循程度。

## 安装

- 在 DSH 的插件管理页点击 **Add plugin**（添加插件），填入 Git 地址：
  `https://github.com/dz302/dsh-layered-memory-client`
- 或从 [Releases](https://github.com/dz302/dsh-layered-memory-client/releases) 下载 `dsh-layered-memory-client-0.3.0.tgz`，把 tgz 的下载地址或本地绝对路径填入添加插件对话框。
- 也可先克隆，再把仓库目录的绝对路径填进去：

  ```bash
  git clone https://github.com/dz302/dsh-layered-memory-client.git
  ```

安装即可用（自动写入默认关闭）。如需调整，在 DSH profile 的 `cordis.patch.yml` 中为 `layered-memory` 行添加 `config`：

```yaml
- id: layered-memory
  name: dsh-layered-memory-client
  config:
    storageDir: .dsh-memory       # 可选，必须位于工程目录内的相对子目录
    contextTokenBudget: 2400       # 可选，context 默认 token 预算（200–12000），默认 2400
    autoWrite: false               # 可选，默认 false；true 才本地自动写入完成的轮次
    autoWriteMinChars: 20          # 可选，默认 20；0 表示不限制
```

## 记忆存在哪里

由当前 DSH 会话的工作目录决定：

```
<工程目录>/
└── .dsh-memory/            # 可用 storageDir 改名为工程内其它相对子目录
    ├── .gitignore          # 内容为 *，尽量防止记忆被误提交到 git
    ├── memory.jsonl        # 唯一的事实来源：每行一条 JSON 记忆（append-only）
    └── index.json          # 由 memory.jsonl 生成的检索缓存（version 2），可随时删除/重建
```

- **不同工程互相隔离**：`<工程A>/.dsh-memory/` 与 `<工程B>/.dsh-memory/` 是两份独立文件。
- 工程目录来自当前 DSH 会话的 `workingDirectory` 服务；工具在绑定的执行主机上使用 `exec.host.cwd`。没有工程工作目录的会话调用工具会报错，不会回退到全局目录。
- `storageDir` 必须是工程目录内的相对子路径；绝对路径、`..` 逃逸、指向工程根目录都会被拒绝。
- 可以手工编辑 `memory.jsonl`：合法行会被下一次读取自动发现（`index.json` 按源文件签名自动重建）；无效行会被跳过并在 `status`/`reindex` 的 `invalidLines` 中报告，不会被删除或改写。
- `reindex` 不会删除或改写任何记忆；删除某个工程的 `.dsh-memory/` 即删除该工程记忆。

## 元数据与数据格式

`memory.jsonl` 每行一个 JSON 对象，v0.3.0 的字段：

| 字段 | 说明 |
| --- | --- |
| `id` | 唯一 id（`mem_...`）；`layered_memory_get` 用它读全文 |
| `kind` | `state`/`decision`/`handoff`/`glossary`/`note`/`turn`/`fact`/`summary` |
| `title` / `content` | 标题与正文（写入前做脱敏） |
| `tags` | 字符串数组 |
| `createdAt` | ISO 时间戳 |
| `source` | `tool` / `auto-turn` / `facts-tool` / `summary-tool` / `file` |
| `confidence` | `explicit`（明确陈述）/ `inferred`（推断）/ `pending`（待确认）；旧条目与自动写入默认为 `pending`，工具写入默认 `explicit` |
| `importance` | 0–1，默认 0.5（摘要 0.7，否定约束 1） |
| `scope` | 自由文本作用域（如项目/方案名） |
| `isNegative` | 是否否定约束；为 true 的条目会在 context 中永远置顶保留，不参与相似度淘汰 |
| `status` / `supersededBy` | `active` / `superseded` / `archived`；`supersededBy` 由追加式 `supersedes` 推导 |
| `sourceRef` | 来源引用（消息 ID / seq / 原文短引）；工具调用默认记录当前 `session:<id>@seq:<n>` |
| `supersedes` | 本条目取代的旧 id 数组（append-only，不重写旧行） |
| `sessionId` / `sessionSeq` | 工具调用时自动采集的会话位置（用于回溯；若 Agent 提供了更精确的 `source_ref` 则同时保留） |
| `summary` | 仅 `kind: summary`：结构化固定字段（camelCase 存储） |

`memory.jsonl` 示例：

```json
{"id":"mem_mxxxxx_1a2b3c4d","kind":"fact","title":"冷却水入口温度上限为 32 °C","content":"冷却水入口温度上限为 32 °C","tags":[],"createdAt":"2026-12-23T07:00:00.000Z","source":"facts-tool","confidence":"explicit","importance":0.8,"scope":"冷却系统","isNegative":false,"status":"active","sourceRef":"msg-1","sessionId":"sess-1","sessionSeq":42}
```

`kind: summary` 的 `summary` 固定五个字段（存入前脱敏，且每条要点带 `sourceRef`）：

```
taskGoal            { text, sourceRef? }
confirmedParams     [{ name, value, unit, source, sourceRef? }]
negativeConstraints [{ text, sourceRef?, importance? }]
openQuestions       [{ text, sourceRef? }]
nextSteps           [{ text, sourceRef? }]
```

- 已确认参数必须带 `unit` 与 `source`（无量纲要写“无”或“1”）；值以字符串保存以保留精度。
- 摘要正文 `content` 由这五个字段生成，供关键词检索使用；结构化 `summary` 可通过 `get` 读取。
- 否定约束既可以是带 `isNegative: true` 的独立条目（`add` / `add_facts`），也可以是摘要的 `negativeConstraints` 字段；两者都会在 `context` 中置顶。
- v0.2.0 的旧条目没有这些字段时：`confidence` 默认为 `tool` 来源 `explicit`/其它 `pending`，`importance` 默认 0.5（否定/摘要更高），`status` 默认 `active`。
- `index.json` 缓存版本已升到 2；v0.2.0 的旧缓存会自动重建为新格式。

## 提供的工具（8 个）

所有工具都只操作当前工程目录下的本地文件；`status` / `search` / `context` / `get` 只是读，不会创建目录或文件。

| 工具 | 作用 |
| --- | --- |
| `layered_memory_status` | 查看工程、存储目录、条目数、active/superseded 数量、各 `kind` 与 `confidence` 数量、无效行数、源文件字节数、索引是否存在/是否最新、`autoWrite` 与 `contextTokenBudget`。只读。 |
| `layered_memory_search` | 本地关键词检索（中英文）。参数：`q`（必填）、`k`（1–50，默认 8）、`kind`（可选）、`include_superseded`（可选，默认 false）。评分见下文；返回每条命中及其评分分解。长内容截断，全文用 `get`。 |
| `layered_memory_context` | 按 token 预算组装当前工程的分层上下文。参数：`task`（必填）、`token_budget`（可选，200–12000，默认取配置）。组成见下文；否定约束永远置顶保留。 |
| `layered_memory_get` | 按 `id` 读取当前工程一条记忆的完整内容（全文、不截断），含元数据、`summary` 与状态。 |
| `layered_memory_add` | 写入一条记忆。必填 `title`/`content`；可选 `kind`（`state`/`decision`/`handoff`/`glossary`/`note`，默认 `note`）、`tags`、`confidence`、`importance`（0–1）、`scope`、`is_negative`、`source_ref`。 |
| `layered_memory_add_facts` | 批量写入 1–50 条从对话抽取的事实（每条独立成条、`kind: 'fact'`）。每条：`text`（必填）、`confidence`（默认 explicit）、`importance`、`scope`、`is_negative`、`source_ref`、`supersedes`（旧 id 数组）；也可给整批默认 `scope`/`source_ref`。 |
| `layered_memory_record_summary` | 记录固定五字段的结构化阶段摘要（`task_goal`、`confirmed_params`、`negative_constraints`、`open_questions`、`next_steps` 全部必填，空数组也可以）。每条要点可带 `source_ref`；已确认参数必须带 `unit`/`source`。可选 `title`/`tags`（默认 `summary`）/`scope`/`source_ref`/`importance`（默认 0.7）。 |
| `layered_memory_reindex` | 从 `memory.jsonl` 重建 `index.json` 检索缓存。不会删除或改写 `memory.jsonl`。 |

### 检索评分（`search` 与 `context` 的 facts/related 都使用）

```
score = 0.5 × relevance + 0.3 × importance + 0.2 × recency
```

- `relevance`：在当前候选集内归一化的关键词相关度（标题命中权重高于标签/正文；中英文都支持，中文按单字+二元组）。
- `importance`：条目的 `importance` 字段（0–1）。
- `recency`：按创建时间指数衰减，半衰期 90 天，**下限 0.2**（旧但重要的约束不会只因旧被排到末尾）。
- 默认只考虑 `status: active` 的条目；`include_superseded: true` 才包含被取代的旧条目。没有任何关键词相关的条目不会返回。
- 每条命中返回 `score` 与 `scoreBreakdown: { relevance, importance, recency }`。权重固定为上述值（v0.3.0 暂不可配置）。

### `context` 的组装顺序与预算

1. **否定约束（置顶、永远保留）**：所有 active 且 `isNegative: true` 的独立条目，加上所有 active 摘要的 `negativeConstraints`（按文本去重；同文本优先保留独立条目）。不参与相似度筛选与淘汰。
2. **最新结构化摘要**：最近 2 条 active `summary`（截止到预算能容纳的部分）。
3. **旧分类桶**：最新 `state`（最多 3）、`decision`（最多 5）、`handoff`（最多 2），排除否定条目。
4. **相关事实**：active `fact`（排除否定条目），按三维评分取与 `task` 相关的前 5。
5. **其它相关记忆**：`note`/`glossary`/`turn` 等，按三维评分取与 `task` 相关的前 5。

- token 数按**近似估算**：CJK 字符约 1 token/字，其余约 4 字符/token；返回 `budget: { maxTokens, usedTokens, remainingTokens, pinnedTokens, pinnedOverBudget, omitted }`。
- 超出预算的条目会被省略或截断；但否定约束永远保留（如果否定约束本身超过预算，`pinnedOverBudget` 为 true，其余部分全部省略）。
- 返回的条目 `content` 最多约 600 字符（摘要对象除外），完整内容用 `layered_memory_get(id)` 读取。

## 自动写入（默认关闭）

`autoWrite: true` 时，仅对**正常完成**（`turn/end` 的 `reason.kind === 'completed'`）的轮次，把脱敏后的用户消息与助手最终文本合并成一条 `kind: 'turn'`、`tags: ['auto', 'turn']`、`source: 'auto-turn'`、`confidence: 'pending'` 的原始记忆，追加到该会话所在工程的 `memory.jsonl`。

- 同一轮多条用户消息、多个助手步骤按顺序保留。
- `aborted` / `error` / `interrupted` / `blocked` / `forked` / `max-tokens` 不写入。
- `subagent` / `side` 会话不写入；普通会话与 `rewind` 会写入。
- 正文少于 `autoWriteMinChars` 不写入；每条消息最多 6000 字符，合并后最多约 12000 字符。
- 插件卸载/重载时会等待已经发出的本地写入完成。
- 自动写入只是原始轮次记录（`confidence: pending`），不是事实或摘要；要抽结构化记忆请由 Agent 显式调用 `record_summary` / `add_facts`。

## 安全与隐私

- 插件的全部文件读写都限定在当前工程的存储子目录内；不会扫描其它工程，也不会向外部发布任何数据。
- 只有显式调用 `layered_memory_context` / `layered_memory_search` / `layered_memory_get` 才会读取记忆；没有自动读取或自动上下文注入；插件不会调用模型。
- 记忆文件是**明文**且未加密，位于工程目录下就可能被其它工具、备份或云同步读取；`.dsh-memory/.gitignore` 只用于降低误提交 git 的风险，不防其它读取。请不要把敏感信息写入记忆内容。
- `sourceRef` / `sessionId` / `sessionSeq` 可能包含来源消息短引或会话位置，请同样视为敏感元数据。
- 脱敏是**尽力而为的正则过滤，不是保证**：手动 `layered_memory_add` 的 `title` / `content` / `tags`、`layered_memory_add_facts` 的文本、`layered_memory_record_summary` 的所有字段文本、以及自动写入的文本都会过滤。覆盖常见 `sk-`/`rk-`/`pk-` 密钥、GitHub token（`ghp_` 等及 `github_pat_`）、AWS `AKIA...`、JWT、`Bearer` token、`password`/`token`/`api_key`/`secret` 英文赋值、`密码`/`口令`/`令牌`/`密钥` 中文赋值、手机号、身份证号、PEM 私钥块；**不覆盖**任意自定义格式、口语化描述、邮箱、附件/图片内容等。
- 插件本身不保存任何额外的本地数据库或日志；记忆就是工程目录里的 `memory.jsonl` / `index.json`（以及一个 `.gitignore`）。DSH 自身的会话日志由 DSH 管理，与本插件无关。
- 如果工程目录被同步/提交/打包，`.dsh-memory/` 也会随之传播（除非被忽略）；分享工程前请检查并清理该目录。

## 开发与验证

- 主文件：`lib/index.js`（零运行时依赖，仅 `node:fs/promises`、`node:crypto`、`node:path`）。
- 仓库自带 MIT [LICENSE](LICENSE)。
- 验证：离线行为测试（临时工程目录 + 真实文件落盘、工程隔离、结构化摘要/事实、三维评分、token 预算、否定约束置顶、supersede、旧数据兼容、脱敏、自动写入边界、并发写入）+ 真实 Cordis 4.2.1 + DSH 0.3.0-rc.4 ToolsService 集成测试（全流程 `fetch` 调用数为 0）。

## 尚未包含（后续迭代）

- 项目态参数/约束/方案的关系表（单位、版本追溯、方案对比的 SQL 视图）——当前用 `kind` + `scope` + `supersedes` 做轻量结构化存储；
- 独立的领域知识层（标准/公式/设备参数）；
- 经验沉淀层的任务结束自动抽取（目前可用 `add`/`add_facts` 手工写入经验）；
- 向量检索兜底（当前是本地关键词 + 三维评分）。
