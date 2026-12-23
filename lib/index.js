// dsh-layered-memory-client: generic client + optional turn-end auto-write
// for a layered memory HTTP API (contract: /api/agent-memory/*).

const DEFAULT_BASE = process.env.DSH_MEMORY_BASE_URL || '';
const DEFAULT_AUTO_MIN_CHARS = 20;
const TOOL_TIMEOUT_MS = 60000;
const AUTO_WRITE_ATTEMPTS = 3;
const AUTO_WRITE_RETRY_DELAYS_MS = [500, 1500];
// Subagent/side sessions are internal helper conversations; do not feed them
// into the project's long-term memory unless this set is explicitly changed.
const SKIPPED_SESSION_ORIGINS = new Set(['subagent', 'side']);

// Every memory API response is a parsed JSON value; keep the output contract
// open so a top-level array (e.g. search hits) is not rejected after the call.
const JSON_VALUE_SCHEMA = {
  oneOf: [
    { type: 'object' },
    { type: 'array' },
    { type: 'string' },
    { type: 'number' },
    { type: 'boolean' },
    { type: 'null' },
  ],
};

function jsonText(value) {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
}

// DSH hands raw parsed model arguments to a plain ToolDefinition.execute; it
// does not enforce the declared `parameters` schema there. Validate the small
// surface ourselves so a malformed call fails clearly instead of being sent.
function validateArgs(toolName, properties, required, args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error(toolName + ': arguments must be an object');
  }
  for (const key of required) {
    if (args[key] === undefined || args[key] === null) {
      throw new Error(toolName + ': missing required argument "' + key + '"');
    }
  }
  for (const [key, def] of Object.entries(properties)) {
    const value = args[key];
    // Optional fields may arrive as null from the model; treat them as omitted.
    if (value === undefined || value === null) continue;
    if (def.type === 'string') {
      if (typeof value !== 'string') throw new Error(toolName + ': "' + key + '" must be a string');
      if (required.includes(key) && value.trim() === '') {
        throw new Error(toolName + ': "' + key + '" must be a non-empty string');
      }
    } else if (def.type === 'integer') {
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        throw new Error(toolName + ': "' + key + '" must be an integer');
      }
    }
  }
}

function tool(name, description, properties, required, execute, safe = true) {
  return {
    name,
    description,
    parameters: { type: 'object', properties, required },
    output: {
      schema: JSON_VALUE_SCHEMA,
      render: (_args, value) => jsonText(value),
    },
    timeoutMs: TOOL_TIMEOUT_MS,
    // Pure HTTP client: the call does not depend on the session's execution host.
    host: 'independent',
    isConcurrencySafe: () => safe,
    async execute(args, exec) {
      const signal = exec?.signal;
      if (signal?.aborted) throw new Error(name + ' cancelled');
      const input = args === undefined || args === null ? {} : args;
      validateArgs(name, properties, required, input);
      return execute(input, signal);
    },
  };
}

function textOf(content) {
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
    .trim();
}

// Best-effort redaction. This is a safety net, not a guarantee: do not put
// secrets into memory content in the first place.
function redact(text) {
  return String(text ?? '')
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, '[已过滤:私钥]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, '[已过滤:令牌]')
    .replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{8,}/g, '[已过滤:API密钥]')
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g, '[已过滤:令牌]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[已过滤:令牌]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[已过滤:访问密钥]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[已过滤:令牌]')
    .replace(/\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret|token|password|passwd|pwd|authorization)\b\s*[:=：]\s*[^\s,，。;；]+/gi, '[已过滤:凭据]')
    .replace(/(?:密码|口令|令牌|密钥)\s*[:=：]\s*[^\s,，。;；]+/g, '[已过滤:凭据]')
    .replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, '[已过滤:手机号]')
    .replace(/(?<!\d)\d{17}[\dXx](?!\d)/g, '[已过滤:身份证号]');
}

function parseProjectId(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (!/^\d+$/.test(text)) return null;
    const parsed = Number(text);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

function parseBoolean(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (value === false || value === 0 || value === 'false' || value === '0') return false;
  if (value === true || value === 1 || value === 'true' || value === '1') return true;
  return fallback;
}

function parseMinChars(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_AUTO_MIN_CHARS;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : DEFAULT_AUTO_MIN_CHARS;
}

function appendText(previous, next) {
  return previous ? previous + '\n\n' + next : next;
}

function localStamp(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) +
    ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
}

export const name = 'layered-memory';
export const inject = ['tools'];

export function apply(ctx, config = {}) {
  const base = String(config.baseUrl || DEFAULT_BASE).replace(/\/+$/, '');
  const user = String(config.username || process.env.DSH_MEMORY_USERNAME || '');
  const pass = String(config.password || process.env.DSH_MEMORY_PASSWORD || '');
  const autoWrite = parseBoolean(config.autoWrite, true);
  const autoProjectId = parseProjectId(config.projectId);
  const autoMinChars = parseMinChars(config.autoWriteMinChars);
  let token = '';

  async function login(signal) {
    if (!base) throw new Error('memory API base URL not configured (baseUrl or DSH_MEMORY_BASE_URL)');
    if (!user || !pass) throw new Error('memory credentials not configured (username/password, or DSH_MEMORY_USERNAME/DSH_MEMORY_PASSWORD)');
    const r = await fetch(base + '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: user, password: pass }),
      signal,
    });
    if (!r.ok) throw new Error('memory login HTTP ' + r.status);
    const d = await r.json();
    if (!d.token) throw new Error('memory login returned no token');
    token = d.token;
  }

  async function api(path, opts = {}, signal) {
    if (!token) await login(signal);
    const doFetch = () => {
      const headers = Object.assign({}, opts.headers || {}, { Authorization: 'Bearer ' + token });
      return fetch(base + path, Object.assign({}, opts, { headers, signal }));
    };
    let r = await doFetch();
    if (r.status === 401) {
      try { await r.body?.cancel(); } catch { /* body already consumed or unavailable */ }
      token = '';
      await login(signal);
      r = await doFetch();
    }
    const text = await r.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { ok: false, error: text }; }
    if (!r.ok || (data && typeof data === 'object' && data.ok === false)) {
      throw new Error(data?.error || data?.message || 'memory HTTP ' + r.status);
    }
    return data;
  }

  const status = tool(
    'layered_memory_status',
    '查看分层混合记忆库状态（条目、向量、文件、模式）。',
    {}, [], async (_a, signal) => api('/api/agent-memory/status', {}, signal), true);

  const search = tool(
    'layered_memory_search',
    '混合检索项目记忆：FTS5 关键词 + 轻量向量；用于找历史决策、交接、踩坑和文档片段。',
    {
      q: { type: 'string', description: '检索问题或关键词'},
      project_id: { type: 'integer', description: '项目 id；不传则使用配置' },
      k: { type: 'integer', description: '返回条数，默认 8' },
    }, ['q'], async (a, signal) => {
      const pid = a.project_id ?? autoProjectId;
      return api('/api/agent-memory/search?q=' + encodeURIComponent(a.q) +
        (pid != null ? '&project_id=' + encodeURIComponent(pid) : '') +
        '&k=' + encodeURIComponent(a.k ?? 8), {}, signal);
    }, true);

  const context = tool(
    'layered_memory_context',
    '获取分层上下文：STATE + DECISIONS + HANDOFF + 与当前任务相关的记忆。新会话开始时优先调用。',
    {
      task: { type: 'string', description: '当前任务/问题'},
      project_id: { type: 'integer', description: '项目 id；不传则使用配置' },
    }, ['task'], async (a, signal) => {
      const pid = a.project_id ?? autoProjectId;
      return api('/api/agent-memory/context?task=' + encodeURIComponent(a.task) +
        (pid != null ? '&project_id=' + encodeURIComponent(pid) : ''), {}, signal);
    }, true);

  const add = tool(
    'layered_memory_add',
    '写入一条项目记忆（决策、踩坑、状态、交接）。只写已验证事实。',
    {
      title: { type: 'string', description: '标题'},
      content: { type: 'string', description: '内容'},
      kind: { type: 'string', description: 'state/decision/handoff/glossary/note' },
      tags: { type: 'string', description: '标签' },
      project_id: { type: 'integer', description: '项目 id；不传则使用配置' },
    }, ['title', 'content'], async (a, signal) => api('/api/agent-memory/add', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: a.kind || 'note', title: redact(a.title), content: redact(a.content),
        tags: redact(a.tags || ''), project_id: a.project_id ?? autoProjectId ?? undefined }),
    }, signal), false);

  const reindex = tool(
    'layered_memory_reindex',
    '重建 .agent/*.md 和交接文档的记忆索引。',
    {}, [], async (_a, signal) => api('/api/agent-memory/reindex', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project_id: autoProjectId ?? undefined }),
    }, signal), false);

  for (const def of [status, search, context, add, reindex]) {
    ctx.tools.register(def);
  }

  // 每轮结束自动写：user + assistant 合并成一条 turn 记忆。
  // 不做自动读；读取仍需显式调用 layered_memory_context/search。
  if (autoWrite && autoProjectId == null) {
    if (ctx.logger?.warn) ctx.logger.warn('layered-memory: autoWrite disabled because projectId is not configured');
  }
  if (autoWrite && autoProjectId != null) {
    const pending = new Map(); // session -> {user, assistant, turn}
    const inFlight = new Set(); // promises for pending auto-writes, awaited on dispose
    let disposed = false;
    const keyOf = (session) => String(session?.id || session?.sessionId || 'default');
    const warn = (message) => {
      if (ctx.logger?.warn) ctx.logger.warn(message);
    };

    async function writeWithRetry(payload) {
      for (let attempt = 0; attempt < AUTO_WRITE_ATTEMPTS; attempt++) {
        try {
          await api('/api/agent-memory/add', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          });
          return;
        } catch (error) {
          if (disposed || attempt === AUTO_WRITE_ATTEMPTS - 1) {
            warn('layered-memory: 自动写入失败（已尝试 ' + (attempt + 1) + ' 次） ' + String(error?.message || error));
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, AUTO_WRITE_RETRY_DELAYS_MS[attempt] ?? 1500));
        }
      }
    }

    function track(promise) {
      inFlight.add(promise);
      promise.finally(() => { inFlight.delete(promise); }).catch(() => {});
    }

    ctx.on('session/event', (session, event) => {
      if (disposed || !event || !event.type) return;
      if (SKIPPED_SESSION_ORIGINS.has(session?.header?.origin)) return;
      const key = keyOf(session);
      const data = event.data || {};
      if (event.type === 'user/message') {
        if (data.source?.kind && data.source.kind !== 'user') return;
        const text = redact(textOf(data.content)).slice(0, 6000);
        if (!text) return;
        const cur = pending.get(key) || { user: '', assistant: '', turn: undefined };
        cur.user = appendText(cur.user, text);
        cur.turn = data.turn ?? cur.turn;
        pending.set(key, cur);
      } else if (event.type === 'assistant/message') {
        const text = redact(textOf(data.message?.content || data.content)).slice(0, 6000);
        if (!text) return;
        const cur = pending.get(key) || { user: '', assistant: '', turn: undefined };
        cur.assistant = appendText(cur.assistant, text);
        cur.turn = data.turn ?? cur.turn;
        pending.set(key, cur);
      } else if (event.type === 'turn/end') {
        const cur = pending.get(key);
        if (!cur) return;
        pending.delete(key);
        const reasonKind = data.reason?.kind;
        // Aborted / errored / interrupted turns contain partial output; only a
        // completed turn is a verified memory.
        if (reasonKind && reasonKind !== 'completed') return;
        const body = [
          cur.user ? ('用户：' + cur.user) : '',
          cur.assistant ? ('助手：' + cur.assistant) : '',
        ].filter(Boolean).join('\n\n');
        if (body.length < autoMinChars) return;
        const title = '会话轮次 ' + localStamp(new Date()) +
          (cur.turn !== undefined && cur.turn !== null ? ' #' + cur.turn : '');
        track(writeWithRetry({
          kind: 'turn', title, content: body.slice(0, 12000),
          tags: 'auto,turn', project_id: autoProjectId, source: 'auto-turn',
        }));
      }
    });

    ctx.on('session/disposed', (session) => {
      pending.delete(keyOf(session));
    });

    // Let plugin unload / profile recomposition wait for writes already sent.
    // Registered last so it runs first when the plugin's effects unwind.
    ctx.effect(() => () => {
      disposed = true;
      return Promise.allSettled([...inFlight]).then(() => undefined);
    }, 'layered-memory: flush auto-writes');
  }
}
