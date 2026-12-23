# dsh-layered-memory-client

DeepSeek Harness（DSH）工具插件：连接一个分层混合记忆 HTTP API（STATE / DECISIONS / HANDOFF + 检索），并可选地在每轮完成后自动写入 `turn` 记忆。

兼容 DSH `^0.3.0-rc.4`（在 0.3.0-rc.4 上验证）。本包只包含插件代码与资源，**不包含 memory.db、项目文件、凭据或任何本地数据**。

## 安装

需要 DSH `^0.3.0-rc.4`（Node >= 18）。

- 在 DSH 的插件管理页点击 **Add plugin**（添加插件），填入 Git 地址：
  `https://github.com/dz302/dsh-layered-memory-client`
  （也可以填 Release 中 tgz 的下载地址，或下载后填本地绝对路径）。
- 也可以先克隆，再把仓库目录的绝对路径填进去：

  ```bash
  git clone https://github.com/dz302/dsh-layered-memory-client.git
  ```

安装后在 DSH profile 的 `cordis.patch.yml` 中为 `layered-memory` 行配置下方“配置”一节的字段。

## 提供的工具

- `layered_memory_context` — 获取分层上下文（STATE + DECISIONS + HANDOFF + 任务相关记忆）
- `layered_memory_search` — 混合检索项目记忆
- `layered_memory_add` — 写入一条项目记忆
- `layered_memory_status` — 查看记忆库状态
- `layered_memory_reindex` — 重建记忆索引

所有工具都是纯 HTTP 调用（`host: 'independent'`），不依赖会话运行在哪台执行主机；参数在执行前做基本校验。工具请求会转发 DSH 的取消/超时信号到 `fetch`，超时后真实中断请求。

## 自动写

默认 `autoWrite: true`，但只有解析出合法 `projectId`（非负整数）才会启用；缺失、空白或非法值会禁用自动写并输出一条 warn 日志。

- 监听会话的 `session/event`：合并一轮内所有 `user/message`（仅 `source.kind === 'user'`）和 `assistant/message` 的 text 块。
- 仅在 `turn/end` 且 `reason.kind === 'completed'` 时写入一条：
  `kind: 'turn'`、`tags: 'auto,turn'`、`source: 'auto-turn'`。
- `aborted` / `error` / `interrupted` / `blocked` / `forked` / `max-tokens` 等非正常结束的轮次不会写入。
- 同一轮的多条用户消息、多个助手步骤按出现顺序拼接，不再相互覆盖。
- 子代理（`subagent`）与旁路（`side`）会话不自动写入；普通会话与 `rewind` 会话会写入。
- 自动写入不阻塞对话；失败后最多尝试 3 次（间隔 500ms、1500ms），最终失败会 warn。插件卸载/重载时会等待已经发出的写入完成。
- 自动读不开启，读取需显式调用 `layered_memory_context` / `layered_memory_search`。
- 自动写入会把脱敏后的用户与助手文本发送到远端记忆服务：每条消息最多 6000 字符，合并后最多约 12000 字符。**如果不希望对话内容离开本机，请设置 `autoWrite: false`。**

## 配置

在 DSH profile 的 `cordis.patch.yml` 中为 `layered-memory` 行提供配置：

```yaml
- id: layered-memory
  name: dsh-layered-memory-client
  config:
    baseUrl: http://your-memory-service:port
    username: your-user
    password: your-password
    projectId: your-project-id
    autoWrite: true
    autoWriteMinChars: 20
```

| 配置项 | 说明 |
| --- | --- |
| `baseUrl` | 记忆服务根地址；也可用环境变量 `DSH_MEMORY_BASE_URL` |
| `username` / `password` | 登录凭据；也可用 `DSH_MEMORY_USERNAME` / `DSH_MEMORY_PASSWORD`；优先建议用环境变量而非明文配置 |
| `projectId` | 项目 id（非负整数或纯数字字符串）；搜索/上下文的默认项目，自动写入的前提 |
| `autoWrite` | 默认 `true`；`false` / `'false'` / `0` / `'0'` 关闭 |
| `autoWriteMinChars` | 自动写入的最小正文字符数，默认 `20`；`0` 表示不限制；非法值回退为 `20` |

不要在本包中写入真实生产凭据。

## 服务端接口约定

记忆服务需要提供：

    POST /api/auth/login
    GET  /api/agent-memory/status
    GET  /api/agent-memory/search?q=&project_id=&k=
    GET  /api/agent-memory/context?task=&project_id=
    POST /api/agent-memory/add
    POST /api/agent-memory/reindex

登录接口返回 JSON `{ "token": "..." }`，后续请求使用 `Authorization: Bearer <token>`。其余接口可返回任意顶层 JSON 值（对象/数组/字符串等）；`{ "ok": false, "error": "..." }` 视为失败并抛出 `error`。访问令牌过期（401）时插件会重新登录并重试一次。

## 安全说明

- 脱敏是**尽力而为的正则过滤，不是保证**：手动 `layered_memory_add` 的 `title` / `content` / `tags` 与自动写入的文本都会过滤。
- 覆盖的常见格式：`sk-` / `rk-` / `pk-` 密钥、GitHub token（`ghp_` 等及 `github_pat_`）、AWS `AKIA...`、JWT、`Bearer` token、`password` / `token` / `api_key` / `secret` 等英文赋值、`密码` / `口令` / `令牌` / `密钥` 中文赋值、手机号、身份证号、PEM 私钥块。
- **不覆盖**任意自定义格式的秘密、口语化描述、邮箱、附件/图片内容等。请不要把敏感信息写入记忆内容。
- 插件本身不在本地落盘任何记忆或对话；只按配置调用远端记忆服务。自动写入会把脱敏后的当轮用户与助手最终文本发送到 `baseUrl` 指定的远端服务，服务端如何存储与保留数据由该服务决定。
