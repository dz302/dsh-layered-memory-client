// dsh-layered-memory-client: local-only, per-project memory tools for DSH.
//
// Every project keeps its own memory inside the project folder:
//   <project>/<storageDir>/.gitignore      ignores the memory folder in git
//   <project>/<storageDir>/memory.jsonl   canonical entries, one JSON per line
//   <project>/<storageDir>/index.json     derived cache rebuilt from memory.jsonl
//
// The plugin has no network code: it never imports fetch/http and never sends
// memory anywhere. Reading only happens when a tool is called explicitly.
//
// v0.3.0 adds structured summaries, explicit facts with provenance metadata,
// three-dimension ranking (relevance / importance / recency) and a token
// budget for context assembly. Older v0.2.0 memory.jsonl files still load.

import { appendFile, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

const DEFAULT_STORAGE_DIR = '.dsh-memory';
const ENTRIES_FILE = 'memory.jsonl';
const INDEX_FILE = 'index.json';
const INDEX_VERSION = 2;
const DEFAULT_SEARCH_K = 8;
const MAX_SEARCH_K = 50;
const DEFAULT_AUTO_MIN_CHARS = 20;
const DEFAULT_CONTEXT_TOKEN_BUDGET = 2400;
const MIN_CONTEXT_TOKEN_BUDGET = 200;
const MAX_CONTEXT_TOKEN_BUDGET = 12000;
const RECENCY_FLOOR = 0.2;
const RECENCY_HALF_LIFE_DAYS = 90;
const SCORE_WEIGHTS = { relevance: 0.5, importance: 0.3, recency: 0.2 };
const ADD_KINDS = ['state', 'decision', 'handoff', 'glossary', 'note'];
const KINDS = new Set([...ADD_KINDS, 'turn', 'summary', 'fact']);
const KIND_LIST = 'state/decision/handoff/glossary/note';
const CONFIDENCE_LEVELS = ['explicit', 'inferred', 'pending'];
const STATUS_LEVELS = ['active', 'superseded', 'archived'];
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

// ---------------------------------------------------------------------------
// Argument validation
// ---------------------------------------------------------------------------

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// DSH hands raw parsed model arguments to a plain ToolDefinition.execute; it
// does not enforce the declared `parameters` schema there. Validate the small
// surface (including nested arrays/objects) ourselves so malformed calls fail
// clearly before anything is written.
function validateValue(toolName, schema, value, pathLabel, required) {
  if (value === undefined || value === null) {
    if (required) throw new Error(toolName + ': missing required argument "' + pathLabel + '"');
    return;
  }
  if (schema.oneOf) {
    const valid = schema.oneOf.some((candidate) => {
      try { validateValue(toolName, candidate, value, pathLabel, true); return true; } catch { return false; }
    });
    if (!valid) throw new Error(toolName + ': "' + pathLabel + '" does not match any allowed type');
    return;
  }
  switch (schema.type) {
    case 'object': {
      if (!isPlainObject(value)) throw new Error(toolName + ': "' + pathLabel + '" must be an object');
      for (const key of schema.required || []) {
        validateValue(toolName, schema.properties?.[key] || {}, value[key], pathLabel ? pathLabel + '.' + key : key, true);
      }
      for (const [key, childSchema] of Object.entries(schema.properties || {})) {
        if (value[key] === undefined || value[key] === null) continue;
        validateValue(toolName, childSchema, value[key], pathLabel ? pathLabel + '.' + key : key, false);
      }
      return;
    }
    case 'array': {
      if (!Array.isArray(value)) throw new Error(toolName + ': "' + pathLabel + '" must be an array');
      value.forEach((item, index) => validateValue(toolName, schema.items || {}, item, pathLabel + '[' + index + ']', true));
      return;
    }
    case 'string': {
      if (typeof value !== 'string') throw new Error(toolName + ': "' + pathLabel + '" must be a string');
      if (required && value.trim() === '') throw new Error(toolName + ': "' + pathLabel + '" must be a non-empty string');
      if (schema.enum && !schema.enum.includes(value)) {
        throw new Error(toolName + ': "' + pathLabel + '" must be one of ' + schema.enum.join(', '));
      }
      return;
    }
    case 'integer': {
      if (typeof value !== 'number' || !Number.isInteger(value)) throw new Error(toolName + ': "' + pathLabel + '" must be an integer');
      return;
    }
    case 'number': {
      if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(toolName + ': "' + pathLabel + '" must be a number');
      return;
    }
    case 'boolean': {
      if (typeof value !== 'boolean') throw new Error(toolName + ': "' + pathLabel + '" must be a boolean');
      return;
    }
    default:
      return;
  }
}

function validateArgs(toolName, schema, args) {
  if (!isPlainObject(args)) throw new Error(toolName + ': arguments must be an object');
  for (const key of schema.required || []) {
    validateValue(toolName, schema.properties?.[key] || {}, args[key], key, true);
  }
  for (const [key, childSchema] of Object.entries(schema.properties || {})) {
    if (args[key] === undefined || args[key] === null) continue;
    validateValue(toolName, childSchema, args[key], key, false);
  }
}

function tool(name, description, schema, execute, safe = true) {
  return {
    name,
    description,
    parameters: schema,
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
      validateArgs(name, schema, input);
      return execute(input, exec || {});
    },
  };
}

// ---------------------------------------------------------------------------
// Text / redaction / config helpers
// ---------------------------------------------------------------------------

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

function parseContextBudget(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_CONTEXT_TOKEN_BUDGET;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_CONTEXT_TOKEN_BUDGET;
  return Math.floor(Math.min(MAX_CONTEXT_TOKEN_BUDGET, Math.max(MIN_CONTEXT_TOKEN_BUDGET, parsed)));
}

function appendText(previous, next) {
  return previous ? previous + '\n\n' + next : next;
}

function localStamp(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) +
    ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
}

function clamp01(value) {
  return Math.min(1, Math.max(0, value));
}

function round3(value) {
  return Math.round(value * 1000) / 1000;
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

function normalizeImportance(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? clamp01(value) : fallback;
}

function checkImportance(toolName, value, label) {
  if (value === undefined) return;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(toolName + ': "' + label + '" must be a number between 0 and 1');
  }
}

// ---------------------------------------------------------------------------
// Storage normalization
// ---------------------------------------------------------------------------

function normalizeSummaryItemText(raw) {
  if (typeof raw === 'string') return { text: raw };
  if (isPlainObject(raw) && typeof raw.text === 'string') {
    const item = { text: raw.text };
    if (typeof raw.sourceRef === 'string' && raw.sourceRef.trim()) item.sourceRef = raw.sourceRef;
    if (typeof raw.importance === 'number' && Number.isFinite(raw.importance)) item.importance = clamp01(raw.importance);
    return item;
  }
  return null;
}

function normalizeSummary(raw) {
  if (!isPlainObject(raw)) return null;
  let goal = null;
  if (typeof raw.taskGoal === 'string') goal = { text: raw.taskGoal };
  else if (isPlainObject(raw.taskGoal) && typeof raw.taskGoal.text === 'string') {
    goal = { text: raw.taskGoal.text };
    if (typeof raw.taskGoal.sourceRef === 'string' && raw.taskGoal.sourceRef.trim()) goal.sourceRef = raw.taskGoal.sourceRef;
  }
  if (!goal || !goal.text.trim()) return null;
  const confirmedParams = [];
  if (Array.isArray(raw.confirmedParams)) {
    for (const p of raw.confirmedParams) {
      if (!isPlainObject(p)) continue;
      const name = typeof p.name === 'string' ? p.name : '';
      const value = typeof p.value === 'string' ? p.value : '';
      if (!name.trim() || !value.trim()) continue;
      const item = {
        name,
        value,
        unit: typeof p.unit === 'string' ? p.unit : '',
        source: typeof p.source === 'string' ? p.source : '',
      };
      if (typeof p.sourceRef === 'string' && p.sourceRef.trim()) item.sourceRef = p.sourceRef;
      confirmedParams.push(item);
    }
  }
  const mapItems = (list) => {
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const rawItem of list) {
      const item = normalizeSummaryItemText(rawItem);
      if (item && item.text.trim()) out.push(item);
    }
    return out;
  };
  return {
    taskGoal: goal,
    confirmedParams,
    negativeConstraints: mapItems(raw.negativeConstraints),
    openQuestions: mapItems(raw.openQuestions),
    nextSteps: mapItems(raw.nextSteps),
  };
}

function redactSummary(summary) {
  const clean = (value) => redact(String(value ?? ''));
  const mapItems = (items, keepImportance) => items.map((item) => {
    const out = { text: clean(item.text) };
    if (item.sourceRef) out.sourceRef = clean(item.sourceRef);
    if (keepImportance && typeof item.importance === 'number') out.importance = clamp01(item.importance);
    return out;
  });
  const out = {
    taskGoal: { text: clean(summary.taskGoal.text) },
    confirmedParams: summary.confirmedParams.map((p) => {
      const item = { name: clean(p.name), value: clean(p.value), unit: clean(p.unit), source: clean(p.source) };
      if (p.sourceRef) item.sourceRef = clean(p.sourceRef);
      return item;
    }),
    negativeConstraints: mapItems(summary.negativeConstraints, true),
    openQuestions: mapItems(summary.openQuestions, false),
    nextSteps: mapItems(summary.nextSteps, false),
  };
  if (summary.taskGoal.sourceRef) out.taskGoal.sourceRef = clean(summary.taskGoal.sourceRef);
  return out;
}

function summaryToText(summary) {
  const list = (items) => items.length ? items.map((item) => item.text).join('；') : '（无）';
  const params = summary.confirmedParams.length
    ? summary.confirmedParams.map((p) =>
      p.name + '=' + p.value + (p.unit ? ' ' + p.unit : '') + '（来源：' + (p.source || '未注明') + (p.sourceRef ? '，引用：' + p.sourceRef : '') + '）').join('；')
    : '（无）';
  return [
    '任务目标：' + summary.taskGoal.text,
    '已确认参数：' + params,
    '否定约束：' + list(summary.negativeConstraints),
    '待决问题：' + list(summary.openQuestions),
    '下一步：' + list(summary.nextSteps),
  ].join('\n');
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
  const source = typeof raw.source === 'string' ? raw.source : 'file';
  const isNegative = raw.isNegative === true;
  const confidence = CONFIDENCE_LEVELS.includes(raw.confidence)
    ? raw.confidence
    : (['tool', 'facts-tool', 'summary-tool'].includes(source) ? 'explicit' : 'pending');
  const defaultImportance = isNegative ? 1 : (kind === 'summary' ? 0.7 : 0.5);
  const importance = normalizeImportance(raw.importance, defaultImportance);
  const scope = typeof raw.scope === 'string' ? raw.scope.trim().slice(0, 120) : '';
  const status = STATUS_LEVELS.includes(raw.status) ? raw.status : 'active';
  const sourceRef = typeof raw.sourceRef === 'string' ? raw.sourceRef.trim().slice(0, 500) : '';
  const supersedes = Array.isArray(raw.supersedes)
    ? raw.supersedes.filter((item) => typeof item === 'string' && item).slice(0, 50)
    : [];
  const summary = kind === 'summary' ? normalizeSummary(raw.summary) : null;
  const entry = {
    id, kind, title: title || '(无标题)', content, tags: normalizeTags(raw.tags), createdAt, source,
    confidence, importance, scope, isNegative, status, sourceRef,
  };
  if (typeof raw.supersededBy === 'string' && raw.supersededBy) entry.supersededBy = raw.supersededBy;
  if (typeof raw.sessionId === 'string' && raw.sessionId) entry.sessionId = raw.sessionId;
  if (Number.isInteger(raw.sessionSeq)) entry.sessionSeq = raw.sessionSeq;
  if (supersedes.length) entry.supersedes = supersedes;
  if (summary) entry.summary = summary;
  return entry;
}

// Superseding is append-only: a newer entry lists the old ids it replaces.
// The effective status of old entries is derived on every read.
function applyDerivedStatus(entries) {
  const replacedBy = new Map();
  for (const entry of entries) {
    for (const target of entry.supersedes || []) {
      if (target && target !== entry.id) replacedBy.set(target, entry.id);
    }
  }
  for (const entry of entries) {
    if (replacedBy.has(entry.id)) {
      entry.status = 'superseded';
      entry.supersededBy = replacedBy.get(entry.id);
    }
  }
  return entries;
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
  applyDerivedStatus(entries);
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

// ---------------------------------------------------------------------------
// Retrieval scoring
// ---------------------------------------------------------------------------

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

function recencyScore(createdAt, nowMs) {
  const created = Date.parse(createdAt);
  if (!Number.isFinite(created)) return RECENCY_FLOOR;
  const ageDays = Math.max(0, (nowMs - created) / 86400000);
  return Math.max(RECENCY_FLOOR, Math.exp(-ageDays / RECENCY_HALF_LIFE_DAYS));
}

// score = 0.5 * relevance + 0.3 * importance + 0.2 * recency
// Relevance is normalized against the best raw keyword score in the candidate
// set; recency uses a 90-day half-life with a 0.2 floor so old-but-important
// constraints do not fall to the bottom just because they are old.
function rankEntries(entries, query, nowMs = Date.now()) {
  const normalizedQuery = normalizeSearchText(query).trim();
  if (!normalizedQuery) return [];
  const terms = extractSearchTerms(normalizedQuery);
  const raw = [];
  let maxRaw = 0;
  for (const entry of entries) {
    const value = scoreEntry(entry, normalizedQuery, terms);
    if (value > 0) {
      raw.push({ entry, raw: value });
      if (value > maxRaw) maxRaw = value;
    }
  }
  return raw.map(({ entry, raw: value }) => {
    const relevance = maxRaw > 0 ? value / maxRaw : 0;
    const importance = clamp01(entry.importance);
    const recency = recencyScore(entry.createdAt, nowMs);
    const total = SCORE_WEIGHTS.relevance * relevance +
      SCORE_WEIGHTS.importance * importance +
      SCORE_WEIGHTS.recency * recency;
    return {
      entry,
      raw: value,
      total,
      breakdown: { relevance: round3(relevance), importance: round3(importance), recency: round3(recency) },
    };
  }).sort((a, b) => (b.total - a.total) || (b.raw - a.raw) ||
    String(b.entry.createdAt).localeCompare(String(a.entry.createdAt)));
}

function byNewest(a, b) {
  return String(b.createdAt).localeCompare(String(a.createdAt));
}

function countByKind(entries) {
  const counts = {};
  for (const entry of entries) counts[entry.kind] = (counts[entry.kind] || 0) + 1;
  return counts;
}

function countByConfidence(entries) {
  const counts = {};
  for (const entry of entries) counts[entry.confidence] = (counts[entry.confidence] || 0) + 1;
  return counts;
}

function estimateTokens(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (!text) return 0;
  let cjk = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if ((code >= 0x3040 && code <= 0x30ff) || (code >= 0x3400 && code <= 0x9fff) || (code >= 0xac00 && code <= 0xd7af)) cjk++;
  }
  return Math.max(1, Math.ceil(cjk + (text.length - cjk) / 4));
}

function presentEntry(entry, maxChars, score, breakdown) {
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
    confidence: entry.confidence,
    importance: entry.importance,
    scope: entry.scope,
    isNegative: entry.isNegative,
    status: entry.status,
    sourceRef: entry.sourceRef,
    content,
  };
  if (score !== undefined) out.score = round3(score);
  if (breakdown) out.scoreBreakdown = breakdown;
  if (entry.supersededBy) out.supersededBy = entry.supersededBy;
  if (entry.supersedes) out.supersedes = entry.supersedes;
  if (entry.sessionId) out.sessionId = entry.sessionId;
  if (entry.sessionSeq !== undefined) out.sessionSeq = entry.sessionSeq;
  if (entry.summary) out.summary = entry.summary;
  if (truncated) {
    out.contentTruncated = true;
    out.contentLength = entry.content.length;
  }
  return out;
}

function assembleContext(entries, task, maxTokens, nowMs = Date.now()) {
  const active = entries.filter((entry) => entry.status === 'active');

  // 1) Pinned negative constraints: always included, never similarity-ranked.
  const negativeMap = new Map();
  const negativeKey = (text) => normalizeSearchText(text).replace(/\s+/g, ' ').trim();
  const addNegative = (item) => {
    const key = negativeKey(item.text);
    if (!key) return;
    const existing = negativeMap.get(key);
    if (!existing) {
      negativeMap.set(key, item);
      return;
    }
    // Prefer a standalone memory entry over a summary-derived copy.
    if (existing.fromSummary && !item.fromSummary) negativeMap.set(key, item);
  };
  for (const entry of active) {
    if (!entry.isNegative) continue;
    addNegative({
      id: entry.id, kind: entry.kind, title: entry.title, text: entry.content,
      importance: entry.importance, confidence: entry.confidence, scope: entry.scope,
      sourceRef: entry.sourceRef || null, createdAt: entry.createdAt, fromSummary: false,
    });
  }
  const activeSummaries = active.filter((entry) => entry.kind === 'summary').sort(byNewest);
  for (const summaryEntry of activeSummaries) {
    const negatives = summaryEntry.summary?.negativeConstraints || [];
    negatives.forEach((item, index) => {
      addNegative({
        id: summaryEntry.id + ':neg:' + (index + 1), summaryId: summaryEntry.id,
        kind: 'summary-constraint', title: summaryEntry.title, text: item.text,
        importance: typeof item.importance === 'number' ? item.importance : 1,
        confidence: 'explicit', scope: summaryEntry.scope,
        sourceRef: item.sourceRef || summaryEntry.sourceRef || null,
        createdAt: summaryEntry.createdAt, fromSummary: true,
      });
    });
  }
  const negativeConstraints = [...negativeMap.values()].sort((a, b) =>
    ((b.importance ?? 1) - (a.importance ?? 1)) || String(b.createdAt).localeCompare(String(a.createdAt)));

  let used = estimateTokens(negativeConstraints);
  const pinnedTokens = used;
  const omitted = {};
  const omit = (section) => { omitted[section] = (omitted[section] || 0) + 1; };
  const result = { negativeConstraints, summaries: [], state: [], decisions: [], handoff: [], facts: [], related: [] };
  const tryAdd = (section, item) => {
    const tokens = estimateTokens(item);
    if (used + tokens <= maxTokens) {
      used += tokens;
      result[section].push(item);
      return true;
    }
    omit(section);
    return false;
  };

  // 2) Compressed structured summaries: latest 2 that fit.
  for (const entry of activeSummaries.slice(0, 2)) {
    const item = {
      id: entry.id, title: entry.title, createdAt: entry.createdAt, scope: entry.scope,
      confidence: entry.confidence, importance: entry.importance,
      sourceRef: entry.sourceRef || null,
      summary: entry.summary || null,
    };
    if (!entry.summary) item.content = entry.content;
    tryAdd('summaries', item);
  }

  // 3) Legacy curated buckets (latest state / decisions / handoff).
  for (const [section, kind, limit] of [['state', 'state', 3], ['decisions', 'decision', 5], ['handoff', 'handoff', 2]]) {
    const list = active.filter((entry) => entry.kind === kind && !entry.isNegative).sort(byNewest).slice(0, limit);
    for (const entry of list) tryAdd(section, presentEntry(entry, 600));
  }

  // 4) Facts relevant to the task (explicit facts only; negatives are pinned).
  const factCandidates = active.filter((entry) => entry.kind === 'fact' && !entry.isNegative);
  for (const ranked of rankEntries(factCandidates, task, nowMs).slice(0, 5)) {
    tryAdd('facts', presentEntry(ranked.entry, 600, ranked.total, ranked.breakdown));
  }

  // 5) Other long-term memories (notes, glossary, raw turns, ...).
  const curated = new Set(['summary', 'fact', 'state', 'decision', 'handoff']);
  const relatedCandidates = active.filter((entry) => !entry.isNegative && !curated.has(entry.kind));
  for (const ranked of rankEntries(relatedCandidates, task, nowMs).slice(0, 5)) {
    tryAdd('related', presentEntry(ranked.entry, 600, ranked.total, ranked.breakdown));
  }

  return {
    ...result,
    budget: {
      maxTokens,
      usedTokens: used,
      remainingTokens: Math.max(0, maxTokens - used),
      pinnedTokens,
      pinnedOverBudget: pinnedTokens > maxTokens,
      omitted,
    },
  };
}

// ---------------------------------------------------------------------------
// Tool input schemas
// ---------------------------------------------------------------------------

const SUMMARY_TEXT_ITEM = {
  type: 'object',
  properties: {
    text: { type: 'string', description: '要点内容' },
    source_ref: { type: 'string', description: '可选：来源引用（消息 ID / seq / 原文短引）' },
  },
  required: ['text'],
};

const CONFIRMED_PARAM_SCHEMA = {
  type: 'object',
  properties: {
    name: { type: 'string', description: '参数名' },
    value: { type: 'string', description: '参数值（字符串，保留精度）' },
    unit: { type: 'string', description: '单位（无量纲要写“无”或“1”）' },
    source: { type: 'string', description: '来源/依据（标准号、文件、用户确认等）' },
    source_ref: { type: 'string', description: '可选：来源引用（消息 ID / seq / 原文短引）' },
  },
  required: ['name', 'value', 'unit', 'source'],
};

const NEGATIVE_CONSTRAINT_SCHEMA = {
  type: 'object',
  properties: {
    text: { type: 'string', description: '明确排除/禁止的内容' },
    source_ref: { type: 'string', description: '可选：来源引用' },
    importance: { type: 'number', description: '可选：0–1，默认 1' },
  },
  required: ['text'],
};

const FACT_SCHEMA = {
  type: 'object',
  properties: {
    text: { type: 'string', description: '一条明确陈述的事实（只写用户明确表达的内容，不要写提问或猜测）' },
    confidence: { type: 'string', enum: CONFIDENCE_LEVELS, description: 'explicit（明确陈述）| inferred（推断）| pending（待确认）' },
    importance: { type: 'number', description: '0–1，默认 0.5；否定约束默认 1' },
    scope: { type: 'string', description: '可选：作用域，如项目/方案名' },
    is_negative: { type: 'boolean', description: '是否为否定约束；true 时该条永远置顶进入 context' },
    source_ref: { type: 'string', description: '可选：来源引用（消息 ID / seq / 原文短引）' },
    supersedes: { type: 'array', items: { type: 'string' }, description: '可选：被本事实取代的旧记忆 id 列表' },
  },
  required: ['text'],
};

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export const name = 'layered-memory';
export const inject = ['tools', 'workingDirectory'];

export function apply(ctx, config = {}) {
  const storageDirOption = typeof config.storageDir === 'string' ? config.storageDir.trim() : '';
  const autoWrite = parseBoolean(config.autoWrite, false);
  const autoMinChars = parseMinChars(config.autoWriteMinChars);
  const configuredContextBudget = parseContextBudget(config.contextTokenBudget);
  const warn = (message) => {
    if (ctx.logger?.warn) ctx.logger.warn(message);
  };

  if (config && LEGACY_REMOTE_KEYS.some((key) => Object.prototype.hasOwnProperty.call(config, key))) {
    warn('layered-memory: baseUrl/username/password/projectId 已不再使用；v0.2.0+ 只在当前工程目录本地保存记忆，不会发起任何网络请求');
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

  function provenanceOf(exec) {
    const session = exec?.agent?.session;
    return {
      sessionId: typeof session?.id === 'string' ? session.id : '',
      sessionSeq: Number.isInteger(session?.seq) ? session.seq : null,
    };
  }

  function provenanceRef(provenance) {
    if (!provenance.sessionId) return '';
    return 'session:' + provenance.sessionId +
      (provenance.sessionSeq !== null && provenance.sessionSeq !== undefined ? '@seq:' + provenance.sessionSeq : '');
  }

  function createEntry(input, provenance = {}) {
    const kind = input.kind || 'note';
    if (!KINDS.has(kind)) {
      throw new Error('layered-memory: unsupported kind "' + kind + '" (expected ' + KIND_LIST + ', turn, summary or fact)');
    }
    const isNegative = input.isNegative === true;
    const title = redact(String(input.title ?? '')).replace(/\s+/g, ' ').trim().slice(0, 200) || '(无标题)';
    let content = redact(String(input.content ?? '')).trim();
    let summary = null;
    if (kind === 'summary') {
      summary = normalizeSummary(input.summary);
      if (!summary) throw new Error('layered-memory: summary requires a non-empty taskGoal');
      summary = redactSummary(summary);
      content = summaryToText(summary);
    }
    if (!content) throw new Error('layered-memory: memory content must not be empty');
    const tags = normalizeTags(redact(Array.isArray(input.tags) ? input.tags.join(',') : (input.tags ?? '')));
    const source = input.source || 'tool';
    const confidence = CONFIDENCE_LEVELS.includes(input.confidence)
      ? input.confidence
      : (source === 'auto-turn' ? 'pending' : 'explicit');
    const defaultImportance = isNegative ? 1 : (kind === 'summary' ? 0.7 : 0.5);
    const importance = normalizeImportance(input.importance, defaultImportance);
    const scope = typeof input.scope === 'string' ? input.scope.trim().slice(0, 120) : '';
    const sourceRef = typeof input.sourceRef === 'string' ? input.sourceRef.trim().slice(0, 500) : '';
    const supersedes = Array.isArray(input.supersedes)
      ? [...new Set(input.supersedes.filter((item) => typeof item === 'string' && item))].slice(0, 50)
      : [];
    const entry = {
      id: 'mem_' + Date.now().toString(36) + '_' + randomBytes(4).toString('hex'),
      kind, title, content, tags,
      createdAt: new Date().toISOString(),
      source, confidence, importance, scope, isNegative, status: 'active', sourceRef,
    };
    if (provenance.sessionId) entry.sessionId = provenance.sessionId;
    if (Number.isInteger(provenance.sessionSeq)) entry.sessionSeq = provenance.sessionSeq;
    if (supersedes.length) entry.supersedes = supersedes;
    if (summary) entry.summary = summary;
    return entry;
  }

  async function addEntries(projectDir, inputs, provenance = {}) {
    const files = filesFor(projectDir);
    await ensureStorageDir(files);
    const entries = inputs.map((input) => createEntry(input, provenance));
    const targets = new Set();
    for (const entry of entries) for (const id of entry.supersedes || []) targets.add(id);
    await withLock(files.entriesFile, async () => {
      if (targets.size) {
        const { entries: current } = await readEntriesFile(files.entriesFile);
        const known = new Set(current.map((entry) => entry.id));
        const missing = [...targets].filter((id) => !known.has(id));
        if (missing.length) throw new Error('layered-memory: supersedes target(s) not found: ' + missing.join(', '));
      }
      const text = entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n';
      await appendFile(files.entriesFile, text, { encoding: 'utf8', mode: 0o600 });
    });
    return { entries, files };
  }

  async function addEntry(projectDir, input, provenance = {}) {
    const { entries, files } = await addEntries(projectDir, [input], provenance);
    return { entry: entries[0], files };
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

  // -------------------------------------------------------------------------
  // Tools
  // -------------------------------------------------------------------------

  const status = tool(
    'layered_memory_status',
    '查看当前工程本地记忆状态：存储目录、条目数、各类型数量、各置信度数量、已取代条目、索引是否最新、自动写入是否开启。只读，不会创建文件。',
    { type: 'object', properties: {}, required: [] },
    async (_a, exec) => {
      const project = projectDirOfExec(exec);
      const files = filesFor(project);
      const signature = await pathSignature(files.entriesFile);
      const { entries, invalidLines } = await readEntriesFile(files.entriesFile);
      let index = { exists: false, upToDate: false, builtAt: null };
      try {
        const cached = JSON.parse(await readFile(files.indexFile, 'utf8'));
        index = {
          exists: true,
          upToDate: signature.exists && cached?.version === INDEX_VERSION &&
            cached?.source?.signature === signature.signature,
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
        activeEntries: entries.filter((entry) => entry.status === 'active').length,
        supersededEntries: entries.filter((entry) => entry.status === 'superseded').length,
        invalidLines,
        byKind: countByKind(entries),
        byConfidence: countByConfidence(entries),
        bytes: signature.exists ? signature.size : 0,
        index,
        autoWrite,
        contextTokenBudget: configuredContextBudget,
      };
    }, true);

  const search = tool(
    'layered_memory_search',
    '在当前工程的本地记忆里检索（支持中文、英文、事实、摘要、旧分类）。评分 = 0.5×相关性 + 0.3×重要性 + 0.2×时近性（时近性有下限）；默认只返回未取代的有效条目。只在显式调用时读取，不会联网。',
    {
      type: 'object',
      properties: {
        q: { type: 'string', description: '检索问题或关键词' },
        k: { type: 'integer', description: '返回条数，1–50，默认 8' },
        kind: { type: 'string', enum: [...KINDS], description: '可选：只搜某一类记忆（state/decision/handoff/glossary/note/turn/fact/summary）' },
        include_superseded: { type: 'boolean', description: '可选：是否包含已被取代的旧记忆，默认 false' },
      },
      required: ['q'],
    }, async (a, exec) => {
      if (a.k !== undefined && (a.k < 1 || a.k > MAX_SEARCH_K)) {
        throw new Error('layered_memory_search: "k" must be an integer between 1 and ' + MAX_SEARCH_K);
      }
      const project = projectDirOfExec(exec);
      const files = filesFor(project);
      const loaded = await getEntries(project);
      let scoped = loaded.entries;
      if (!a.include_superseded) scoped = scoped.filter((entry) => entry.status === 'active');
      if (a.kind) scoped = scoped.filter((entry) => entry.kind === a.kind);
      const ranked = rankEntries(scoped, a.q).slice(0, a.k ?? DEFAULT_SEARCH_K);
      return {
        ok: true,
        mode: 'local',
        project,
        storage: files.entriesFile,
        query: a.q,
        totalEntries: loaded.entries.length,
        activeEntries: loaded.entries.filter((entry) => entry.status === 'active').length,
        returned: ranked.length,
        weights: SCORE_WEIGHTS,
        hits: ranked.map((item) => presentEntry(item.entry, 2000, item.total, item.breakdown)),
      };
    }, true);

  const context = tool(
    'layered_memory_context',
    '按 token 预算组装当前工程的分层上下文：否定约束（永远置顶，不参与相似度排序）+ 最新结构化摘要 + STATE/DECISIONS/HANDOFF + 与 task 相关的 facts + 其它相关记忆。只在显式调用时读取；完整条目用 layered_memory_get。',
    {
      type: 'object',
      properties: {
        task: { type: 'string', description: '当前任务/问题' },
        token_budget: { type: 'integer', description: '可选：本次上下文 token 预算，200–12000；默认取插件配置 contextTokenBudget' },
      },
      required: ['task'],
    }, async (a, exec) => {
      const project = projectDirOfExec(exec);
      const files = filesFor(project);
      let maxTokens = configuredContextBudget;
      if (a.token_budget !== undefined) {
        if (a.token_budget < MIN_CONTEXT_TOKEN_BUDGET || a.token_budget > MAX_CONTEXT_TOKEN_BUDGET) {
          throw new Error('layered_memory_context: "token_budget" must be an integer between ' + MIN_CONTEXT_TOKEN_BUDGET + ' and ' + MAX_CONTEXT_TOKEN_BUDGET);
        }
        maxTokens = a.token_budget;
      }
      const { entries } = await getEntries(project);
      const assembled = assembleContext(entries, a.task, maxTokens);
      return {
        ok: true,
        mode: 'local',
        project,
        storage: files.entriesFile,
        totalEntries: entries.length,
        activeEntries: entries.filter((entry) => entry.status === 'active').length,
        byKind: countByKind(entries),
        ...assembled,
        tokenEstimateNote: 'token 数为近似估算：CJK 每字约 1 token，其余约 4 字符 1 token。',
        note: entries.length
          ? '仅包含当前工程本地记忆；否定约束永远保留；其余按预算截断，可用 layered_memory_get 按 id 读取全文。'
          : '当前工程还没有本地记忆。',
      };
    }, true);

  const get = tool(
    'layered_memory_get',
    '按 id 读取当前工程本地记忆的一条完整内容（全文，不截断），包括元数据与状态。',
    {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'layered_memory_search / layered_memory_context 返回的记忆 id' },
      },
      required: ['id'],
    }, async (a, exec) => {
      const project = projectDirOfExec(exec);
      const { entries } = await getEntries(project);
      const entry = entries.find((item) => item.id === a.id);
      if (!entry) throw new Error('layered_memory_get: memory entry not found: ' + a.id);
      return { ok: true, project, entry };
    }, true);

  const add = tool(
    'layered_memory_add',
    '在当前工程的本地记忆文件 .dsh-memory/memory.jsonl 里写入一条记忆（仅本地保存，不联网）。可用可选元数据标注置信度/重要性/作用域/来源引用/否定约束。只写已验证事实。',
    {
      type: 'object',
      properties: {
        title: { type: 'string', description: '标题' },
        content: { type: 'string', description: '内容' },
        kind: { type: 'string', enum: ADD_KINDS, description: KIND_LIST },
        tags: { type: 'string', description: '标签，逗号或空格分隔' },
        confidence: { type: 'string', enum: CONFIDENCE_LEVELS, description: '可选：explicit（默认，明确陈述）| inferred（推断）| pending（待确认）' },
        importance: { type: 'number', description: '可选：0–1，默认 0.5（否定约束为 1）' },
        scope: { type: 'string', description: '可选：作用域，如项目/方案名' },
        is_negative: { type: 'boolean', description: '可选：是否为否定约束；true 时会永远置顶进入 context' },
        source_ref: { type: 'string', description: '可选：来源引用（消息 ID / seq / 原文短引）；默认自动记录当前 session/seq' },
      },
      required: ['title', 'content'],
    }, async (a, exec) => {
      checkImportance('layered_memory_add', a.importance, 'importance');
      const provenance = provenanceOf(exec);
      const project = projectDirOfExec(exec);
      const { entry, files } = await addEntry(project, {
        kind: a.kind || 'note', title: a.title, content: a.content, tags: a.tags || '',
        confidence: a.confidence, importance: a.importance, scope: a.scope || '',
        isNegative: a.is_negative === true,
        sourceRef: a.source_ref || provenanceRef(provenance),
        source: 'tool',
      }, provenance);
      return {
        ok: true, id: entry.id, kind: entry.kind, title: entry.title, tags: entry.tags,
        createdAt: entry.createdAt, confidence: entry.confidence, importance: entry.importance,
        scope: entry.scope, isNegative: entry.isNegative, sourceRef: entry.sourceRef,
        storage: files.entriesFile, storedLocally: true,
      };
    }, false);

  const addFacts = tool(
    'layered_memory_add_facts',
    '批量写入从对话中抽取的事实（每条独立成条）。只抽取用户明确表达的陈述；“大概/可能”等模糊表述不要当作 explicit；提问不是事实。每条自动带源引用/时间戳/会话位置。只在本地保存，不联网。',
    {
      type: 'object',
      properties: {
        facts: {
          type: 'array',
          description: '1–50 条事实',
          items: FACT_SCHEMA,
        },
        scope: { type: 'string', description: '可选：本批事实的默认作用域' },
        source_ref: { type: 'string', description: '可选：本批事实的默认来源引用' },
      },
      required: ['facts'],
    }, async (a, exec) => {
      if (a.facts.length < 1 || a.facts.length > 50) throw new Error('layered_memory_add_facts: "facts" must contain 1–50 items');
      for (let i = 0; i < a.facts.length; i++) {
        checkImportance('layered_memory_add_facts', a.facts[i].importance, 'facts[' + i + '].importance');
      }
      const provenance = provenanceOf(exec);
      const project = projectDirOfExec(exec);
      const defaultRef = a.source_ref || provenanceRef(provenance);
      const inputs = a.facts.map((fact) => {
        const text = fact.text.trim();
        return {
          kind: 'fact',
          title: text.replace(/\s+/g, ' ').slice(0, 100),
          content: text,
          tags: fact.is_negative === true ? ['negative'] : [],
          confidence: fact.confidence || 'explicit',
          importance: fact.importance,
          scope: fact.scope ?? a.scope ?? '',
          isNegative: fact.is_negative === true,
          sourceRef: fact.source_ref || defaultRef,
          supersedes: fact.supersedes,
          source: 'facts-tool',
        };
      });
      const { entries, files } = await addEntries(project, inputs, provenance);
      return {
        ok: true,
        added: entries.map((entry) => ({
          id: entry.id, kind: entry.kind, title: entry.title, confidence: entry.confidence,
          importance: entry.importance, scope: entry.scope, isNegative: entry.isNegative,
          sourceRef: entry.sourceRef, supersedes: entry.supersedes || [],
        })),
        storage: files.entriesFile,
        storedLocally: true,
      };
    }, false);

  const recordSummary = tool(
    'layered_memory_record_summary',
    '记录一段对话的结构化阶段摘要（固定 5 个字段：task_goal / confirmed_params / negative_constraints / open_questions / next_steps）。每条要点可用 source_ref 保留原始消息 ID 或引用；否定约束会永远置顶进入 context。只记录明确确认的内容，不把提问/猜测写进来。仅本地保存，不联网。',
    {
      type: 'object',
      properties: {
        task_goal: { type: 'string', description: '任务目标（一句话）' },
        confirmed_params: {
          type: 'array',
          description: '已确认参数（每个参数必须带单位与来源）',
          items: CONFIRMED_PARAM_SCHEMA,
        },
        negative_constraints: {
          type: 'array',
          description: '明确排除/禁止的约束（单独一栏，最后才写；无则空数组）',
          items: NEGATIVE_CONSTRAINT_SCHEMA,
        },
        open_questions: { type: 'array', description: '待决问题（无则空数组）', items: SUMMARY_TEXT_ITEM },
        next_steps: { type: 'array', description: '下一步（无则空数组）', items: SUMMARY_TEXT_ITEM },
        title: { type: 'string', description: '可选：摘要标题，默认自动生成' },
        tags: { type: 'string', description: '可选：标签，逗号分隔，默认 summary' },
        scope: { type: 'string', description: '可选：作用域，如项目/方案名' },
        source_ref: { type: 'string', description: '可选：摘要的默认来源引用' },
        importance: { type: 'number', description: '可选：0–1，默认 0.7' },
      },
      required: ['task_goal', 'confirmed_params', 'negative_constraints', 'open_questions', 'next_steps'],
    }, async (a, exec) => {
      checkImportance('layered_memory_record_summary', a.importance, 'importance');
      if (a.confirmed_params.length > 50) throw new Error('layered_memory_record_summary: too many confirmed_params (max 50)');
      for (const [key, count] of [['negative_constraints', a.negative_constraints.length], ['open_questions', a.open_questions.length], ['next_steps', a.next_steps.length]]) {
        if (count > 50) throw new Error('layered_memory_record_summary: too many ' + key + ' (max 50)');
      }
      for (let i = 0; i < a.negative_constraints.length; i++) {
        checkImportance('layered_memory_record_summary', a.negative_constraints[i].importance, 'negative_constraints[' + i + '].importance');
      }
      const provenance = provenanceOf(exec);
      const project = projectDirOfExec(exec);
      const defaultRef = a.source_ref || provenanceRef(provenance);
      const pickRef = (specific) => specific || defaultRef || undefined;
      const goal = a.task_goal.trim();
      const summary = {
        taskGoal: { text: goal, ...(pickRef(a.source_ref) ? { sourceRef: pickRef(a.source_ref) } : {}) },
        confirmedParams: a.confirmed_params.map((p) => ({
          name: p.name, value: p.value, unit: p.unit, source: p.source,
          ...(pickRef(p.source_ref) ? { sourceRef: pickRef(p.source_ref) } : {}),
        })),
        negativeConstraints: a.negative_constraints.map((n) => ({
          text: n.text,
          ...(pickRef(n.source_ref) ? { sourceRef: pickRef(n.source_ref) } : {}),
          ...(n.importance !== undefined ? { importance: n.importance } : {}),
        })),
        openQuestions: a.open_questions.map((q) => ({ text: q.text, ...(pickRef(q.source_ref) ? { sourceRef: pickRef(q.source_ref) } : {}) })),
        nextSteps: a.next_steps.map((n) => ({ text: n.text, ...(pickRef(n.source_ref) ? { sourceRef: pickRef(n.source_ref) } : {}) })),
      };
      const title = a.title || ('阶段摘要 ' + localStamp(new Date()) + (a.scope ? ' · ' + a.scope : ''));
      const { entry, files } = await addEntry(project, {
        kind: 'summary', title, content: '', tags: a.tags || 'summary',
        confidence: 'explicit', importance: a.importance ?? 0.7, scope: a.scope || '',
        sourceRef: defaultRef, source: 'summary-tool', summary,
      }, provenance);
      return {
        ok: true, id: entry.id, kind: 'summary', title: entry.title, createdAt: entry.createdAt,
        summary: entry.summary, confidence: entry.confidence, importance: entry.importance,
        scope: entry.scope, sourceRef: entry.sourceRef, storage: files.entriesFile, storedLocally: true,
      };
    }, false);

  const reindex = tool(
    'layered_memory_reindex',
    '根据当前工程的本地记忆源文件 memory.jsonl 重建搜索索引缓存 index.json。只在本地操作，不会删除或改写 memory.jsonl。',
    { type: 'object', properties: {}, required: [] },
    async (_a, exec) => {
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

  for (const def of [status, search, context, get, add, addFacts, recordSummary, reindex]) {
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
        const provenance = { sessionId: typeof session?.id === 'string' ? session.id : '', sessionSeq: Number.isInteger(event.seq) ? event.seq : null };
        const task = addEntry(project, {
          kind: 'turn',
          title,
          content: body.slice(0, 12000),
          tags: ['auto', 'turn'],
          confidence: 'pending',
          source: 'auto-turn',
        }, provenance).catch((error) => {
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
