// dsh-layered-memory-client: local-only, per-project memory tools for DSH.
//
// Every project keeps its own memory inside the project folder:
//   <project>/<storageDir>/.gitignore      ignores the memory folder in git
//   <project>/<storageDir>/memory.jsonl   canonical entries, one JSON per line
//   <project>/<storageDir>/index.json     derived cache rebuilt from memory.jsonl
//
// The plugin has no network code: it never imports fetch/http and never sends
// memory anywhere. Reading only happens when a tool is called explicitly.

import { appendFile, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

const DEFAULT_STORAGE_DIR = '.dsh-memory';
const ENTRIES_FILE = 'memory.jsonl';
const INDEX_FILE = 'index.json';
const INDEX_VERSION = 1;
const DEFAULT_SEARCH_K = 8;
const MAX_SEARCH_K = 50;
const DEFAULT_AUTO_MIN_CHARS = 20;
const KINDS = new Set(['state', 'decision', 'handoff', 'glossary', 'note', 'turn']);
const KIND_LIST = 'state/decision/handoff/glossary/note';
const SKIPPED_SESSION_ORIGINS = new Set(['subagent', 'side']);
const LEGACY_REMOTE_KEYS = ['baseUrl', 'username', 'password', 'projectId'];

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
// surface ourselves so a malformed call fails clearly.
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
    timeoutMs: 60000,
    // Memory lives in the project folder on the host the session executes on.
    host: 'bound',
    isConcurrencySafe: () => safe,
    async execute(args, exec) {
      const signal = exec?.signal;
      if (signal?.aborted) throw new Error(name + ' cancelled');
      const input = args === undefined || args === null ? {} : args;
      validateArgs(name, properties, required, input);
      return execute(input, exec || {});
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

// Best-effort redaction before writing to a local project file. This is a
// safety net, not a guarantee: memory files are plain text in the project.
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

function normalizeTags(value) {
  const raw = Array.isArray(value) ? value : String(value ?? '').split(/[,，;；\s]+/);
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const tag = item.trim().slice(0, 40);
    if (tag && !out.includes(tag)) out.push(tag);
    if (out.length >= 20) break;
  }
  return out;
}

function normalizeStoredEntry(raw, fallbackIndex) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  const content = typeof raw.content === 'string' ? raw.content : '';
  if (!title && !content) return null;
  const kind = typeof raw.kind === 'string' && KINDS.has(raw.kind) ? raw.kind : 'note';
  const createdMs = typeof raw.createdAt === 'number' ? raw.createdAt : Date.parse(raw.createdAt);
  const createdAt = Number.isFinite(createdMs) ? new Date(createdMs).toISOString() : new Date(0).toISOString();
  const id = typeof raw.id === 'string' && raw.id ? raw.id : 'entry_' + fallbackIndex;
  return {
    id,
    kind,
    title: title || '(无标题)',
    content,
    tags: normalizeTags(raw.tags),
    createdAt,
    source: typeof raw.source === 'string' ? raw.source : 'file',
  };
}

async function readEntriesFile(file) {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { entries: [], invalidLines: 0 };
    throw error;
  }
  const entries = [];
  let invalidLines = 0;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const entry = normalizeStoredEntry(JSON.parse(line), i + 1);
      if (entry) entries.push(entry);
      else invalidLines++;
    } catch {
      invalidLines++;
    }
  }
  return { entries, invalidLines };
}

async function pathSignature(file) {
  try {
    const info = await stat(file);
    return { exists: true, signature: info.size + ':' + Math.floor(info.mtimeMs), size: info.size, mtimeMs: info.mtimeMs };
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, signature: null, size: 0, mtimeMs: 0 };
    throw error;
  }
}

function normalizeSearchText(text) {
  return String(text ?? '').toLowerCase().normalize('NFKC');
}

function extractSearchTerms(query) {
  const text = normalizeSearchText(query);
  const terms = new Set();
  for (const match of text.matchAll(/[a-z0-9_]{2,}/g)) terms.add(match[0]);
  for (const match of text.matchAll(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]+/g)) {
    const run = match[0];
    if (run.length === 1) terms.add(run);
    for (let i = 0; i + 1 < run.length; i++) terms.add(run.slice(i, i + 2));
  }
  return [...terms];
}

function countOccurrences(haystack, term, cap) {
  let count = 0;
  let from = 0;
  while (count < cap) {
    const at = haystack.indexOf(term, from);
    if (at === -1) break;
    count++;
    from = at + term.length;
  }
  return count;
}

function scoreEntry(entry, normalizedQuery, terms) {
  const title = normalizeSearchText(entry.title);
  const tags = normalizeSearchText(entry.tags.join(' '));
  const content = normalizeSearchText(entry.content);
  let score = 0;
  for (const term of terms) {
    const weight = term.length >= 2 ? 1 : 0.4;
    const inContent = countOccurrences(content, term, 12);
    const inTitle = countOccurrences(title, term, 6);
    const inTags = countOccurrences(tags, term, 6);
    score += (inContent + inTitle * 3 + inTags * 2) * weight;
  }
  if (normalizedQuery.length >= 2) {
    if (title.includes(normalizedQuery)) score += 8;
    else if (tags.includes(normalizedQuery)) score += 5;
    else if (content.includes(normalizedQuery)) score += 3;
  }
  return score;
}

function searchEntries(entries, query, limit) {
  const normalizedQuery = normalizeSearchText(query).trim();
  if (!normalizedQuery) return [];
  const terms = extractSearchTerms(normalizedQuery);
  const scored = [];
  for (const entry of entries) {
    const score = scoreEntry(entry, normalizedQuery, terms);
    if (score > 0) scored.push({ entry, score });
  }
  scored.sort((a, b) => (b.score - a.score) ||
    String(b.entry.createdAt).localeCompare(String(a.entry.createdAt)));
  return scored.slice(0, limit);
}

function byNewest(a, b) {
  return String(b.createdAt).localeCompare(String(a.createdAt));
}

function countByKind(entries) {
  const counts = {};
  for (const entry of entries) counts[entry.kind] = (counts[entry.kind] || 0) + 1;
  return counts;
}

function presentEntry(entry, maxChars, score) {
  const suffix = ' …[已截断，用 layered_memory_get 按 id 读取全文]';
  const truncated = entry.content.length > maxChars;
  const content = truncated
    ? entry.content.slice(0, Math.max(0, maxChars - suffix.length)).trimEnd() + suffix
    : entry.content;
  const out = {
    id: entry.id,
    kind: entry.kind,
    title: entry.title,
    tags: entry.tags,
    createdAt: entry.createdAt,
    source: entry.source,
    content,
  };
  if (score !== undefined) out.score = Math.round(score * 100) / 100;
  if (truncated) {
    out.contentTruncated = true;
    out.contentLength = entry.content.length;
  }
  return out;
}

export const name = 'layered-memory';
export const inject = ['tools', 'workingDirectory'];

export function apply(ctx, config = {}) {
  const storageDirOption = typeof config.storageDir === 'string' ? config.storageDir.trim() : '';
  const autoWrite = parseBoolean(config.autoWrite, false);
  const autoMinChars = parseMinChars(config.autoWriteMinChars);
  const warn = (message) => {
    if (ctx.logger?.warn) ctx.logger.warn(message);
  };

  if (config && LEGACY_REMOTE_KEYS.some((key) => Object.prototype.hasOwnProperty.call(config, key))) {
    warn('layered-memory: baseUrl/username/password/projectId 已不再使用；v0.2.0 只在当前工程目录本地保存记忆，不会发起任何网络请求');
  }

  const locks = new Map();
  function withLock(key, task) {
    const previous = locks.get(key) || Promise.resolve();
    const current = previous.catch(() => {}).then(task);
    locks.set(key, current);
    current.finally(() => { if (locks.get(key) === current) locks.delete(key); }).catch(() => {});
    return current;
  }

  function resolveStorageDir(projectDir) {
    const rel = storageDirOption || DEFAULT_STORAGE_DIR;
    if (path.isAbsolute(rel)) {
      throw new Error('layered-memory: storageDir must be a relative subfolder of the project, got ' + JSON.stringify(rel));
    }
    const dir = path.resolve(projectDir, rel);
    const back = path.relative(projectDir, dir);
    if (!back || back === '.' || back === '..' || back.startsWith('..' + path.sep) || path.isAbsolute(back)) {
      throw new Error('layered-memory: storageDir must be a subfolder inside the project directory');
    }
    return dir;
  }

  function filesFor(projectDir) {
    const dir = resolveStorageDir(projectDir);
    return { dir, entriesFile: path.join(dir, ENTRIES_FILE), indexFile: path.join(dir, INDEX_FILE) };
  }

  async function ensureStorageDir(files) {
    await mkdir(files.dir, { recursive: true, mode: 0o700 });
    // Keep local memory out of accidental git commits by default.
    try {
      await writeFile(path.join(files.dir, '.gitignore'),
        '# layered-memory: private local data, never commit\n*\n',
        { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
  }

  async function buildAndSaveIndex(projectDir) {
    const files = filesFor(projectDir);
    await ensureStorageDir(files);
    // Record the signature BEFORE reading: if the file changes during the read,
    // the cache is marked stale and will be rebuilt by the next reader.
    const signature = await pathSignature(files.entriesFile);
    const { entries, invalidLines } = await readEntriesFile(files.entriesFile);
    const index = {
      version: INDEX_VERSION,
      builtAt: new Date().toISOString(),
      source: signature,
      invalidLines,
      entries,
    };
    const temp = files.indexFile + '.' + process.pid + '.' + randomBytes(4).toString('hex') + '.tmp';
    await writeFile(temp, JSON.stringify(index), { encoding: 'utf8', mode: 0o600 });
    await rename(temp, files.indexFile);
    return index;
  }

  async function getEntries(projectDir, { force = false } = {}) {
    const files = filesFor(projectDir);
    const signature = await pathSignature(files.entriesFile);
    if (!signature.exists) return { entries: [], invalidLines: 0, signature };

    const readCache = async (expectedSignature) => {
      try {
        const cached = JSON.parse(await readFile(files.indexFile, 'utf8'));
        if (cached && cached.version === INDEX_VERSION &&
            cached.source?.signature === expectedSignature && Array.isArray(cached.entries)) {
          return cached;
        }
      } catch (error) {
        if (error?.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
      }
      return null;
    };

    if (!force) {
      const cached = await readCache(signature.signature);
      if (cached) return cached;
    }
    return withLock(files.indexFile, async () => {
      const latest = await pathSignature(files.entriesFile);
      if (!latest.exists) return { entries: [], invalidLines: 0, signature: latest };
      if (!force) {
        const cached = await readCache(latest.signature);
        if (cached) return cached;
      }
      return buildAndSaveIndex(projectDir);
    });
  }

  async function addEntry(projectDir, input) {
    const kind = input.kind || 'note';
    if (!KINDS.has(kind)) {
      throw new Error('layered-memory: unsupported kind "' + kind + '" (expected ' + KIND_LIST + ' or turn)');
    }
    const title = redact(String(input.title ?? '')).replace(/\s+/g, ' ').trim().slice(0, 200) || '(无标题)';
    const content = redact(String(input.content ?? '')).trim();
    if (!content) throw new Error('layered-memory: memory content must not be empty');
    const tags = normalizeTags(redact(Array.isArray(input.tags) ? input.tags.join(',') : (input.tags ?? '')));
    const files = filesFor(projectDir);
    const entry = {
      id: 'mem_' + Date.now().toString(36) + '_' + randomBytes(4).toString('hex'),
      kind,
      title,
      content,
      tags,
      createdAt: new Date().toISOString(),
      source: input.source || 'tool',
    };
    await ensureStorageDir(files);
    await withLock(files.entriesFile, async () => {
      await appendFile(files.entriesFile, JSON.stringify(entry) + '\n', { encoding: 'utf8', mode: 0o600 });
    });
    return { entry, files };
  }

  function projectDirOfSession(session) {
    if (!session) throw new Error('layered-memory: no session context; cannot locate the project folder');
    let dir;
    try {
      if (ctx.workingDirectory && typeof ctx.workingDirectory.get === 'function') {
        dir = ctx.workingDirectory.get(session);
      }
    } catch {
      dir = undefined;
    }
    if (!dir) dir = session.header?.cwd;
    if (!dir) throw new Error('layered-memory: this session has no project working directory');
    return path.resolve(String(dir));
  }

  function projectDirOfExec(exec) {
    if (exec?.host?.cwd) return path.resolve(String(exec.host.cwd));
    return projectDirOfSession(exec?.agent?.session);
  }

  const status = tool(
    'layered_memory_status',
    '查看当前工程本地记忆状态：存储目录、条目数、各类型数量、索引是否最新、自动写入是否开启。只读，不会创建文件。',
    {}, [], async (_a, exec) => {
      const project = projectDirOfExec(exec);
      const files = filesFor(project);
      const signature = await pathSignature(files.entriesFile);
      const { entries, invalidLines } = await readEntriesFile(files.entriesFile);
      let index = { exists: false, upToDate: false, builtAt: null };
      try {
        const cached = JSON.parse(await readFile(files.indexFile, 'utf8'));
        index = {
          exists: true,
          upToDate: signature.exists && cached?.source?.signature === signature.signature,
          builtAt: typeof cached?.builtAt === 'string' ? cached.builtAt : null,
        };
      } catch (error) {
        if (error?.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
      }
      return {
        ok: true,
        mode: 'local',
        project,
        storageDir: files.dir,
        entriesFile: files.entriesFile,
        indexFile: files.indexFile,
        storageExists: signature.exists,
        entries: entries.length,
        invalidLines,
        byKind: countByKind(entries),
        bytes: signature.exists ? signature.size : 0,
        index,
        autoWrite,
      };
    }, true);

  const search = tool(
    'layered_memory_search',
    '在当前工程的本地记忆文件里按关键词检索（支持中文、英文）。只有显式调用才会读取；不会自动注入上下文，也不会联网。',
    {
      q: { type: 'string', description: '检索问题或关键词' },
      k: { type: 'integer', description: '返回条数，1–50，默认 8' },
      kind: { type: 'string', description: '可选：只搜某一类记忆（' + KIND_LIST + '/turn）' },
    }, ['q'], async (a, exec) => {
      if (a.k !== undefined && (typeof a.k !== 'number' || !Number.isInteger(a.k) || a.k < 1 || a.k > MAX_SEARCH_K)) {
        throw new Error('layered_memory_search: "k" must be an integer between 1 and ' + MAX_SEARCH_K);
      }
      if (a.kind !== undefined && !KINDS.has(a.kind)) {
        throw new Error('layered_memory_search: unsupported kind "' + a.kind + '"');
      }
      const project = projectDirOfExec(exec);
      const files = filesFor(project);
      const loaded = await getEntries(project);
      const scoped = a.kind ? loaded.entries.filter((entry) => entry.kind === a.kind) : loaded.entries;
      const hits = searchEntries(scoped, a.q, a.k ?? DEFAULT_SEARCH_K);
      return {
        ok: true,
        mode: 'local',
        project,
        storage: files.entriesFile,
        query: a.q,
        totalEntries: loaded.entries.length,
        returned: hits.length,
        hits: hits.map(({ entry, score }) => presentEntry(entry, 2000, score)),
      };
    }, true);

  const context = tool(
    'layered_memory_context',
    '读取当前工程的本地分层记忆：最新的 STATE、DECISIONS、HANDOFF，以及与 task 相关的记忆片段。只在显式调用时读取；完整条目用 layered_memory_get 按 id 读取。',
    {
      task: { type: 'string', description: '当前任务/问题' },
    }, ['task'], async (a, exec) => {
      const project = projectDirOfExec(exec);
      const files = filesFor(project);
      const { entries } = await getEntries(project);
      const sorted = [...entries].sort(byNewest);
      const latest = (kind, count) => sorted.filter((entry) => entry.kind === kind).slice(0, count)
        .map((entry) => presentEntry(entry, 1200));
      const related = searchEntries(entries, a.task, 5)
        .map(({ entry, score }) => presentEntry(entry, 1200, score));
      return {
        ok: true,
        mode: 'local',
        project,
        storage: files.entriesFile,
        totalEntries: entries.length,
        byKind: countByKind(entries),
        state: latest('state', 3),
        decisions: latest('decision', 5),
        handoff: latest('handoff', 2),
        related,
        note: entries.length
          ? '仅包含当前工程本地记忆；content 过长时已截断，可用 layered_memory_get 按 id 读取全文。'
          : '当前工程还没有本地记忆。',
      };
    }, true);

  const get = tool(
    'layered_memory_get',
    '按 id 读取当前工程本地记忆的一条完整内容（全文，不截断）。',
    {
      id: { type: 'string', description: 'layered_memory_search / layered_memory_context 返回的记忆 id' },
    }, ['id'], async (a, exec) => {
      const project = projectDirOfExec(exec);
      const { entries } = await getEntries(project);
      const entry = entries.find((item) => item.id === a.id);
      if (!entry) throw new Error('layered_memory_get: memory entry not found: ' + a.id);
      return { ok: true, project, entry };
    }, true);

  const add = tool(
    'layered_memory_add',
    '在当前工程的本地记忆文件 .dsh-memory/memory.jsonl 里写入一条记忆。只写入本机工程目录，不联网；只写已验证事实。',
    {
      title: { type: 'string', description: '标题' },
      content: { type: 'string', description: '内容' },
      kind: { type: 'string', description: KIND_LIST },
      tags: { type: 'string', description: '标签，逗号或空格分隔' },
    }, ['title', 'content'], async (a, exec) => {
      if (a.kind !== undefined && !KINDS.has(a.kind)) {
        throw new Error('layered_memory_add: unsupported kind "' + a.kind + '" (expected ' + KIND_LIST + ')');
      }
      const project = projectDirOfExec(exec);
      const { entry, files } = await addEntry(project, {
        kind: a.kind || 'note',
        title: a.title,
        content: a.content,
        tags: a.tags || '',
        source: 'tool',
      });
      return {
        ok: true,
        id: entry.id,
        kind: entry.kind,
        title: entry.title,
        tags: entry.tags,
        createdAt: entry.createdAt,
        storage: files.entriesFile,
        storedLocally: true,
      };
    }, false);

  const reindex = tool(
    'layered_memory_reindex',
    '根据当前工程的本地记忆源文件 memory.jsonl 重建搜索索引缓存 index.json。只在本地操作，不会删除或改写 memory.jsonl。',
    {}, [], async (_a, exec) => {
      const project = projectDirOfExec(exec);
      const files = filesFor(project);
      const index = await withLock(files.indexFile, () => buildAndSaveIndex(project));
      return {
        ok: true,
        mode: 'local',
        project,
        entries: index.entries.length,
        invalidLines: index.invalidLines,
        builtAt: index.builtAt,
        entriesFile: files.entriesFile,
        indexFile: files.indexFile,
      };
    }, false);

  for (const def of [status, search, context, get, add, reindex]) {
    ctx.tools.register(def);
  }

  // Optional local auto-write: OFF by default. When enabled, a completed turn
  // is appended to the project folder of the session. There is no auto-read.
  if (autoWrite) {
    const pending = new Map(); // session -> {user, assistant, turn}
    const inFlight = new Set();
    let disposed = false;
    const keyOf = (session) => String(session?.id || session?.sessionId || 'default');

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
        // completed turn is stored.
        if (reasonKind && reasonKind !== 'completed') return;
        const body = [
          cur.user ? ('用户：' + cur.user) : '',
          cur.assistant ? ('助手：' + cur.assistant) : '',
        ].filter(Boolean).join('\n\n');
        if (body.length < autoMinChars) return;
        let project;
        try {
          project = projectDirOfSession(session);
        } catch (error) {
          warn('layered-memory: 自动写入跳过：' + String(error?.message || error));
          return;
        }
        const title = '会话轮次 ' + localStamp(new Date()) +
          (cur.turn !== undefined && cur.turn !== null ? ' #' + cur.turn : '');
        const task = addEntry(project, {
          kind: 'turn',
          title,
          content: body.slice(0, 12000),
          tags: ['auto', 'turn'],
          source: 'auto-turn',
        }).catch((error) => {
          warn('layered-memory: 自动写入失败 ' + String(error?.message || error));
        });
        inFlight.add(task);
        task.finally(() => { inFlight.delete(task); }).catch(() => {});
      }
    });

    ctx.on('session/disposed', (session) => {
      pending.delete(keyOf(session));
    });

    // Await in-flight local writes when the plugin unloads / reloads.
    ctx.effect(() => () => {
      disposed = true;
      return Promise.allSettled([...inFlight]).then(() => undefined);
    }, 'layered-memory: flush auto-writes');
  }
}
