# dsh-layered-memory-client

DeepSeek Harness（DSH）**纯本地**分层记忆工具插件。

- 记忆保存在**当前工程目录内**（默认 `<工程目录>/.dsh-memory/`），不同工程互不影响。
- **不向任何外部服务发送数据**：插件没有任何网络代码（不导入 `fetch`/`http`/`https`/`net`/`dns`，不读环境变量里的远端地址）。
- **只在显式调用工具时读取**：没有自动注入上下文、没有后台轮询。自动写入默认关闭，可按需开启（只写入本地工程目录）。
- 兼容 DSH `^0.3.0-rc.4`（在 0.3.0-rc.4 上测试）。零运行时依赖（只用 Node 内置模块）。

> v0.2.0 与 v0.1.x 不兼容：已移除 `baseUrl` / `username` / `password` / `projectId` 及所有 HTTP 行为，不再有登录或远端记忆服务。旧配置存在时会输出一条 warn 并忽略，不会发起网络请求。旧远端数据不会自动导入。

## 安装

- 在 DSH 的插件管理页点击 **Add plugin**（添加插件），填入 Git 地址：
  `https://github.com/dz302/dsh-layered-memory-client`
- 或从 [Releases](https://github.com/dz302/dsh-layered-memory-client/releases) 下载 `dsh-layered-memory-client-0.2.0.tgz`，把 tgz 的下载地址或本地绝对路径填入添加插件对话框。
- 也可先克隆，再把仓库目录的绝对路径填进去：

  ```bash
  git clone https://github.com/dz302/dsh-layered-memory-client.git
  ```

插件默认不需要任何配置，安装即可用（自动写入默认关闭）。如需调整，在 DSH profile 的 `cordis.patch.yml` 中为 `layered-memory` 行添加 `config`：

```yaml
- id: layered-memory
  name: dsh-layered-memory-client
  config:
    storageDir: .dsh-memory   # 可选，必须位于工程目录内的相对子目录
    autoWrite: false          # 可选，默认 false；true 才本地自动写入完成的轮次
    autoWriteMinChars: 20     # 可选，默认 20；0 表示不限制
```

## 记忆存在哪里

记忆跟着工程走，由当前 DSH 会话的工作目录决定：

```
<工程目录>/
└── .dsh-memory/            # 可用 storageDir 改名为工程内其它相对子目录
    ├── .gitignore          # 内容为 *，尽量防止记忆被误提交到 git
    ├── memory.jsonl        # 唯一的事实来源：每行一条 JSON 记忆
    └── index.json          # 由 memory.jsonl 生成的检索缓存，可随时删除/重建
```

- **不同工程互相隔离**：`<工程A>/.dsh-memory/` 与 `<工程B>/.dsh-memory/` 是两份独立文件；搜索、上下文、状态都只读当前会话的工程目录。
- `memory.jsonl` 每行一个 JSON 对象：`id`、`kind`、`title`、`content`、`tags`、`createdAt`、`source`。
- 可以手工编辑 `memory.jsonl`：合法行会被下一次读取自动发现（`index.json` 会按源文件变化自动重建）；无效行会被跳过并在 `status` / `reindex` 的 `invalidLines` 里报告，不会被删除或改写。
- 删除某个工程的记忆：删除该工程的 `.dsh-memory/` 目录即可（也可手动编辑文件）。`reindex` 不会删除任何记忆。
- `storageDir` 必须是工程目录内的相对子路径；绝对路径、`..` 逃逸、指向工程根目录都会被拒绝。

### 自动写入（默认关闭）

`autoWrite: true` 时，仅对**正常完成**（`turn/end` 的 `reason.kind === 'completed'`）的轮次，把脱敏后的用户消息与助手最终文本合并成一条 `kind: 'turn'`、`tags: ['auto', 'turn']`、`source: 'auto-turn'` 的记忆，追加到该会话所在工程的 `memory.jsonl`。

- 同一轮多条用户消息、多个助手步骤按顺序保留。
- `aborted` / `error` / `interrupted` / `blocked` / `forked` / `max-tokens` 不写入。
- `subagent` / `side` 会话不写入；普通会话与 `rewind` 会写入。
- 正文少于 `autoWriteMinChars` 不写入；每条消息最多 6000 字符，合并后最多约 12000 字符。
- 插件卸载/重载时会等待已经发出的本地写入完成。
- 自动写入同样只写本地文件，不联网；但会把整轮对话（脱敏后）留在工程目录里，仍建议谨慎开启或使用 `.gitignore` / 清理。

## 提供的工具

所有工具都只操作当前工程目录下的本地文件；`status` / `search` / `context` 只是读，不会创建目录或文件。

| 工具 | 作用 |
| --- | --- |
| `layered_memory_status` | 查看工程、存储目录、条目数、各 `kind` 数量、源文件字节数、索引是否存在/是否最新、`autoWrite` 是否开启。只读。 |
| `layered_memory_search` | 关键词检索本地记忆。参数：`q`（必填）、`k`（1–50，默认 8）、`kind`（可选，按类型过滤）。中英文均可；按相关度+新近排序。长内容只返回截断片段，完整条目用 `layered_memory_get`。 |
| `layered_memory_context` | 读取当前工程的分层上下文：最新 STATE（最多 3 条）、DECISIONS（最多 5 条）、HANDOFF（最多 2 条）以及与 `task` 最相关的 5 条记忆。片段会截断。不会自动调用，也不会自动注入提示词。 |
| `layered_memory_get` | 按 `id` 读取当前工程一条记忆的全文（不截断）。 |
| `layered_memory_add` | 在当前工程写入一条记忆。参数：`title`、`content`（必填）、`kind`（`state`/`decision`/`handoff`/`glossary`/`note`，默认 `note`）、`tags`（逗号/空格分隔）。 |
| `layered_memory_reindex` | 从 `memory.jsonl` 重建 `index.json` 检索缓存。不会删除或改写 `memory.jsonl`。 |

说明：DSH 会话的工程目录来自 `workingDirectory` 服务（对绑定的执行主机使用 `exec.host.cwd`）；没有工程工作目录的会话调用这些工具会报错，不会回退到全局目录。

### 数据格式示例

`memory.jsonl` 中的一行（写入前会做脱敏）：

```json
{"id":"mem_mxxxxx_1a2b3c4d","kind":"decision","title":"API 命名约定","content":"接口字段统一使用 camelCase。","tags":["规范","API"],"createdAt":"2026-12-23T07:00:00.000Z","source":"tool"}
```

## 安全与隐私

- 插件的全部文件读写都限定在当前工程的存储子目录内；不会扫描其它工程，也不会向外部发布任何数据。
- 只有显式调用 `layered_memory_context` / `layered_memory_search` / `layered_memory_get` 才会读取记忆；没有自动读取或自动上下文注入。
- 记忆文件是**明文**且未加密，位于工程目录下就可能被其它工具、备份或云同步读取；`.dsh-memory/.gitignore` 只用于降低误提交 git 的风险，不防其它读取。请不要把敏感信息写入记忆内容。
- 脱敏是**尽力而为的正则过滤，不是保证**：手动 `layered_memory_add` 的 `title` / `content` / `tags` 与自动写入的文本都会过滤。覆盖常见 `sk-`/`rk-`/`pk-` 密钥、GitHub token（`ghp_` 等及 `github_pat_`）、AWS `AKIA...`、JWT、`Bearer` token、`password`/`token`/`api_key`/`secret` 英文赋值、`密码`/`口令`/`令牌`/`密钥` 中文赋值、手机号、身份证号、PEM 私钥块；**不覆盖**任意自定义格式、口语化描述、邮箱、附件/图片内容等。
- 插件本身不保存任何额外的本地数据库或日志；记忆就是工程目录里的 `memory.jsonl` / `index.json`（以及一个 `.gitignore`）。DSH 自身的会话日志由 DSH 管理，与本插件无关。
- 如果工程目录被同步/提交/打包，`.dsh-memory/` 也会随之传播（除非被忽略）；分享工程前请检查并清理该目录。

## 开发与验证

- 主文件：`lib/index.js`（零运行时依赖，仅 `node:fs/promises`、`node:crypto`、`node:path`）。
- 仓库自带 MIT [LICENSE](LICENSE)。
- 验证：离线行为测试（临时工程目录、真实文件落盘、工程隔离、脱敏、索引重建、自动写入边界、并发写入）与真实 Cordis 4.2.1 + DSH 0.3.0-rc.4 ToolsService 集成测试。
