# dsh-layered-memory-client

DeepSeek Harness（DSH）**纯本地**分层记忆工具插件。

- 记忆保存在**当前工程目录内**（默认 `<工程目录>/.dsh-memory/`），不同工程互不影响。
- **不向任何外部服务发送数据**：插件没有任何网络代码（不导入 `fetch`/`http`/`https`/`net`/`dns`，不读远端地址）。
- **只在显式调用工具时读取**：没有自动注入上下文、没有后台轮询、插件自身不调用任何 LLM。
- 兼容 DSH `^0.4.0-rc.1`（在 0.4.0-rc.1 上测试）；需要 Node `>=22.5`（使用内置 `node:sqlite`）。运行时依赖仅 `@deepseek-ai/schemastery`（用于官方 Config schema）与 Node 内置模块。



## 设计边界：DSH 管会话，插件管跨会话工程记忆

- **DSH**：当前会话的工作记忆、会话日志与会话内 compaction（压缩）。
- **本插件**：跨会话的结构化工程记忆，落在工程目录的本地文件里；只在工具被调用时读写。
- **方式 A（默认）**：由 DSH 里的 Agent 在需要时调用 `layered_memory_record_summary`（固定字段摘要）和 `layered_memory_add_facts`（逐条事实抽取）提交结构化记忆；插件负责校验格式、存盘、三维排序与预算召回。插件不额外调用模型，不产生新的数据出境路径。
- 插件会校验字段格式/枚举/范围，但**无法验证语义真伪**：是否“只抽用户明确陈述”取决于调用方 Agent 的遵循程度。

## 安装

- 在 DSH 的插件管理页点击 **Add plugin**（添加插件），填入 Git 地址：
  `https://github.com/dz302/dsh-layered-memory-client`
- 或从 [Releases](https://github.com/dz302/dsh-layered-memory-client/releases) 下载 `dsh-layered-memory-client-0.5.0.tgz`，把 tgz 的下载地址或本地绝对路径填入添加插件对话框。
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
    relevanceWeight: 0.5           # 可选：相关性权重（默认 0.5）
    importanceWeight: 0.3          # 可选：重要性权重（默认 0.3）
    recencyWeight: 0.2             # 可选：时近性权重（默认 0.2）
    recencyHalfLifeDays: 90        # 可选：时近性指数衰减半衰期，默认 90 天
    recencyFloor: 0.2              # 可选：时近性下限，默认 0.2
```

这些配置由导出的 Schemastery `Config` schema 校验并填入默认值（符合 DSH 官方插件配置约定）。

## UI 开关：自动写入

v0.5.0 增加了浏览器端配置页（`client.js`）：在 DSH 的插件管理页打开 `分层记忆工具` / `dsh-layered-memory-client` 包，点组件 `layered-memory` 的 **Configure / 配置**，会看到一个与宿主设置同样式的开关：

- 标题：**自动写入完成的轮次**（English: *Auto-write completed turns*）
- 描述会随开关状态切换，说明开启后只把正常完成的轮次保存到当前工程 `.dsh-memory/memory.jsonl`、仅本地、不是结构化事实
- 点击开关通过 DSH 的配置表单（`plugins.row.config` slot + `form.mutate`）保存到当前 DSH profile 的 `cordis.patch.yml`；`autoWrite` 字段声明为 **volatile**，因此修改立即生效，不需要重载插件或重启
- 插件读取配置时使用 `autoWrite.get()`，所以状态栏 `layered_memory_status.autoWrite` 和自动写入行为都会立即跟随开关
- 若更高层配置覆盖了该字段或当前 profile 只读，开关会禁用并显示原因
- 仅 `autoWrite` 是 volatile 字段并出现在这个表单里；`storageDir`、`contextTokenBudget`、评分权重等其它配置仍在 `cordis.patch.yml` 中编辑
- 关闭开关后不会自动写入；若在一轮中途关闭，该轮的挂起状态会在 `turn/end` 时丢弃

该 UI 只在 DSH 0.4+（带 `plugins.row.config` 配置页和 volatile 表单的版本）中显示。客户端模块遵循 DSH 的 `dsh.client` 清单（`platform: web`、`immediately: true`、依赖 `@deepseek-ai/dsh-client-locale` 与 `@deepseek-ai/dsh-client-ui-plugin-manager`），样式只使用 `--dsw-alias-*` 主题 token，不直接依赖 `@deepseek-ai/dsh-client-ui-primitives`。

## 记忆存在哪里

由当前 DSH 会话的工作目录决定：

```
<工程目录>/
└── .dsh-memory/            # 可用 storageDir 改名为工程内其它相对子目录
    ├── .gitignore          # 内容为 *，尽量防止记忆被误提交到 git
    ├── memory.jsonl        # 唯一的事实来源：每行一条 JSON 记忆（append-only）
    ├── index.json          # 由 memory.jsonl 生成的检索缓存（version 2），可随时删除/重建
    └── project.sqlite      # 项目态结构化表（project/params/constraints/schemes/scheme_params + 2 个视图）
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
| `kind` | `state`/`decision`/`handoff`/`glossary`/`note`/`turn`/`fact`/`summary`/`experience` |
| `title` / `content` | 标题与正文（写入前做脱敏） |
| `tags` | 字符串数组 |
| `createdAt` | ISO 时间戳 |
| `source` | `tool` / `auto-turn` / `facts-tool` / `summary-tool` / `experience-tool` / `file` |
| `confidence` | `explicit`（明确陈述）/ `inferred`（推断）/ `pending`（待确认）；旧条目与自动写入默认为 `pending`，工具写入默认 `explicit` |
| `importance` | 0–1，默认 0.5（摘要 0.7，经验 0.8，否定约束 1） |
| `scope` | 自由文本作用域（如项目/方案名） |
| `isNegative` | 是否否定约束；为 true 的条目会在 context 中永远置顶保留，不参与相似度淘汰 |
| `status` / `supersededBy` | `active` / `superseded` / `archived`；`supersededBy` 由追加式 `supersedes` 推导 |
| `sourceRef` | 来源引用（消息 ID / seq / 原文短引）；工具调用默认记录当前 `session:<id>@seq:<n>` |
| `supersedes` | 本条目取代的旧 id 数组（append-only，不重写旧行） |
| `sessionId` / `sessionSeq` | 工具调用时自动采集的会话位置（用于回溯；若 Agent 提供了更精确的 `source_ref` 则同时保留） |
| `summary` | 仅 `kind: summary`：结构化固定字段（camelCase 存储） |
| `experience` | 仅 `kind: experience`：`{ situation, symptom, cause, lesson }` 结构化经验 |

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

## 提供的工具（15 个）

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
| `layered_memory_record_experience` | 经验沉淀：把一次任务中踩过的坑写成结构化经验（`kind: 'experience'`）。必填 `situation`（适用场景）、`symptom`（问题/症状）、`lesson`（教训/必须加的校验）；可选 `cause`、`title`、`scope`、`tags`（默认 `experience`）、`confidence`、`importance`（默认 0.8）、`source_ref`。任务结束时由 Agent 显式调用；不会自动调用模型抽取。普通 `search`/`context`/`get` 可直接检索它。 |
| `layered_memory_reindex` | 从 `memory.jsonl` 重建 `index.json` 检索缓存。不会删除或改写 `memory.jsonl`。 |
| `layered_memory_project_state` | 只读查看项目态 SQLite 表：`projectInfo`（名称/阶段）、当前有效参数（含单位/来源/版本）、active 约束、方案摘要（含方案参数）。可选 `key` 查某参数、`include_history` 查看参数历史（含被取代的旧版本）。无数据库时返回 `exists: false`，不创建文件。 |
| `layered_memory_project_set` | 设置 `project` 表里的项目 `name` / `phase`（至少传一个字段）。 |
| `layered_memory_param_set` | 在 `params` 表设置参数新版本（`key`/`value` 必填，`unit`/`source` 新参数必填；更新时可继承旧值）。旧版本保留并标记 `status: 'superseded'` + `superseded_by`；每次更新 `version + 1`。 |
| `layered_memory_constraint_save` | 在 `constraints` 表新增或按 `id` 更新约束：`expression` 必填，`is_negative` 标记否定约束，`type`（constraint/limit/relationship/acceptance/other）、`source`、`active`、`tags` 可选。 |
| `layered_memory_scheme_save` | 在 `schemes` / `scheme_params` 表保存方案：`name` 必填，可选 `id`、`status`（draft/candidate/selected/rejected/archived）、`conditions`、`params: [{ key, value, unit?, source? }]`。省略 `unit`/`source` 时继承该参数当前有效版本；传 `params` 会替换方案参数集，不传则保持。 |
| `layered_memory_scheme_compare` | 方案对比：可选 `scheme_ids`、`keys`。返回 `schemes` 列表与按参数 key 对齐的 `comparison` 矩阵（`values` 以 schemeId 为键，另含 `units`/`sources` 与 `unit`）；未知 scheme id 会报错。 |

### 检索评分（`search` 与 `context` 的 facts/related 都使用）

```
score = 0.5 × relevance + 0.3 × importance + 0.2 × recency
```

- `relevance`：在当前候选集内归一化的关键词相关度（标题命中权重高于标签/正文；中英文都支持，中文按单字+二元组）。
- `importance`：条目的 `importance` 字段（0–1）。
- `recency`：按创建时间指数衰减，半衰期 90 天，**下限 0.2**（旧但重要的约束不会只因旧被排到末尾）。
- 默认只考虑 `status: active` 的条目；`include_superseded: true` 才包含被取代的旧条目。没有任何关键词相关的条目不会返回。
- 每条命中返回 `score` 与 `scoreBreakdown: { relevance, importance, recency }`。`score` 按当前生效权重计算。
- v0.4.0 起权重、半衰期、下限可通过配置 `relevanceWeight` / `importanceWeight` / `recencyWeight` / `recencyHalfLifeDays` / `recencyFloor` 调整；搜索结果的 `weights` 与 `scoringConfig`、`status.scoring` 会回报当前生效值。

### `context` 的组装顺序与预算

1. **否定约束（置顶、永远保留）**：所有 active 且 `isNegative: true` 的独立条目，加上所有 active 摘要的 `negativeConstraints`（按文本去重；同文本优先保留独立条目）。不参与相似度筛选与淘汰。
2. **最新结构化摘要**：最近 2 条 active `summary`（截止到预算能容纳的部分）。
3. **旧分类桶**：最新 `state`（最多 3）、`decision`（最多 5）、`handoff`（最多 2），排除否定条目。
4. **相关事实**：active `fact`（排除否定条目），按三维评分取与 `task` 相关的前 5。
5. **其它相关记忆**：`note`/`glossary`/`turn`/`experience` 等，按三维评分取与 `task` 相关的前 5。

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
- 插件不在工程目录之外保存额外数据；记忆就是工程目录里的 `memory.jsonl` / `index.json` / `project.sqlite`（以及一个 `.gitignore` 和可选的 `.sqlite-wal`/`.sqlite-shm` 运行文件）。DSH 自身的会话日志由 DSH 管理，与本插件无关。
- 如果工程目录被同步/提交/打包，`.dsh-memory/` 也会随之传播（除非被忽略）；分享工程前请检查并清理该目录。

## 开发与验证

- 主文件：`lib/index.js`（运行时依赖仅 `@deepseek-ai/schemastery` 与 Node 内置模块 `node:fs/promises`、`node:fs`、`node:crypto`、`node:path`、`node:sqlite`；没有任何网络模块）。
- 仓库自带 MIT [LICENSE](LICENSE)。
- 验证（v0.5.0，DSH 0.4.0-rc.1）：39 项离线行为测试通过（含 volatile `autoWrite` 实时开关、Config schema、可配置评分、SQLite 五表/视图、参数版本、约束、方案对比、经验层等）；8 项真实 Cordis 4.2.1 + DSH ToolsService 集成测试通过；8 项浏览器端 `client.js` React 组件测试通过（开关渲染、无障碍 `role="switch"`、`form.mutate` 的 `path: ['autoWrite']`、保存失败/只读状态、仅使用 `--dsw-alias-*` token）；工具 schema / manifest / 无网络检查通过；全流程 `fetch` 调用数为 0。

## 与 DSH 官方开发文档的对应关系

- 插件形式：`name` / `inject` / `apply` 函数式 Host 插件，符合官方 *Your first plugin*；依赖通过 `inject = ['tools', 'workingDirectory']` 声明；资源用 `ctx.on` / `ctx.effect` 注册并在卸载时自动清理。
- 配置：导出 Schemastery `Config` schema（像官方 *Plugin configuration* 一样校验并在加载时填默认值）；README 中的可调项都可通过 `cordis.patch.yml` 设置。
- 工具：通过 `ctx.tools.register` 注册，使用 dsh-tools 支持的 `ToolDefinition` 契约（`parameters` / `output.schema` / `output.render` / `timeoutMs` / `host: 'bound'` / `isConcurrencySafe` / `execute(args, exec)`）。与官方教程示例的差别：本插件用原生 `ToolDefinition` 对象 + 自有递归校验，而不是从 `@deepseek-ai/dsh-tools` 导入 `defineTool`；行为等价并已通过 dsh-tools 运行时 schema 校验与真实 ToolsService 集成测试（这样可保持对 DSH 包的无 peer 依赖）。
- UI 插件：`client.js` 通过 `window.__ModuleLoader__.load` 注册浏览器模块，`dsh.client` 声明 `platform: web` 与 client 依赖，用 `ctx.slots.inject('plugins.row.config', ...)` 注册配置页；`autoWrite` 使用 Schemastery `.volatile()`，自定义页面同时通过可选 `ctx.inject(['settings'])` 调用 `settings.configure({ auto: false })` 避免自动生成重复表单。
- 打包/部署：`package.json` 声明 `dsh.bundle.patch`，`cordis.patch.yml` 按 `id`/`name` 插入插件行，`files` 包含全部运行时文件，提供 `locale/*.json` + `icon.svg`，`engines.dsh` 与运行版本匹配；纯 JavaScript 预构建、无需 `prepare` 构建脚本（GitHub/本地目录安装即可），并已在 GitHub Release 与 npm 发布。
- 纯本地约束：没有 `fetch` / `http` / `https` / `net` / `dns` 或模型调用；仅 `@deepseek-ai/schemastery` 与 Node 内置模块。

## 尚未包含（后续迭代）

- 独立的领域知识层（标准/公式/设备参数）——目前可用 `scope`/`tags`/`glossary`/`note` 手工记录，尚无独立库表与检索入口；
- 经验沉淀/摘要的**自动**模型抽取——按方式 A，由 Agent 在任务结束时显式调用 `record_experience` / `record_summary` / `add_facts`；插件不自行调用模型；
- 向量检索兜底——当前是本地关键词 + 配置化三维评分；`search` 支持中英文关键词/短语相关，但不做语义 embedding；
- 项目态约束（SQLite `constraints`）目前通过 `layered_memory_project_state` 读取，尚未自动合入 `context` 的置顶否定约束列表（JSONL 中 `isNegative` 的 facts / 摘要否定约束已置顶）。
