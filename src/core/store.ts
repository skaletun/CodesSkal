import { createRequire } from 'node:module';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';
import type {
  ChatMessage,
  PermissionMode,
  ProviderKind,
  Session,
  SessionMeta,
  ToolCall,
  ToolResult,
} from './types.js';
import { ensureHome, dbPath } from './config.js';
import { nowIso, safeJsonParse, uid } from './util.js';

const require = createRequire(import.meta.url);

function loadSqlite(): typeof import('node:sqlite') {
  const original = process.emitWarning;
  // node:sqlite prints an ExperimentalWarning on import in Node 22/24; keep CLI output clean.
  process.emitWarning = function patched(warning: string | Error, ...rest: unknown[]) {
    const message = typeof warning === 'string' ? warning : warning?.message ?? '';
    if (/SQLite is an experimental feature/i.test(message)) return;
    return (original as unknown as (...args: unknown[]) => void).call(process, warning, ...rest);
  } as typeof process.emitWarning;
  try {
    return require('node:sqlite') as typeof import('node:sqlite');
  } finally {
    process.emitWarning = original;
  }
}

export interface CreateSessionInput {
  id?: string;
  title?: string;
  cwd: string;
  provider: string;
  model: string;
  mode?: string;
  parentId?: string;
  meta?: SessionMeta;
}

export interface ListSessionsOptions {
  search?: string;
  includeChildren?: boolean;
  cwd?: string;
  limit?: number;
}

interface SessionRow {
  id: string;
  title: string;
  cwd: string;
  provider: string;
  model: string;
  mode: string;
  parent_id: string | null;
  pinned: number;
  created_at: string;
  updated_at: string;
  meta: string;
  message_count?: number;
  last_message?: string | null;
  last_role?: string | null;
}

interface MessageRow {
  id: string;
  session_id: string;
  role: string;
  content: string;
  parts: string | null;
  reasoning: string | null;
  tool_calls: string | null;
  tool_call_id: string | null;
  tool_name: string | null;
  meta: string | null;
  created_at: string;
}

interface RunLease {
  session_id: string;
  owner_pid: number;
}

export class SessionBusyError extends Error {
  constructor() {
    super('В этой сессии уже выполняется задача. Дождитесь её завершения или остановите её.');
  }
}

function processIsAlive(pid: number): boolean {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function cancelAbandonedSubagent(activity: NonNullable<ToolResult['subagent']>): NonNullable<ToolResult['subagent']> {
  const reason = 'Выполнение прервалось при завершении процесса CodesSkal.';
  if (activity.status !== 'running') return activity;
  return {
    ...activity, status: 'cancelled', report: reason,
    steps: activity.steps?.map((step) => step.kind === 'tool' && step.status === 'running' ? { ...step, status: 'failed' } : step),
    children: activity.children?.map(cancelAbandonedSubagent),
  };
}

function rowToSession(row: SessionRow): Session {
  return {
    id: row.id,
    title: row.title,
    cwd: row.cwd,
    provider: row.provider,
    model: row.model,
    mode: row.mode,
    parentId: row.parent_id ?? undefined,
    pinned: !!row.pinned,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    meta: safeJsonParse<SessionMeta>(row.meta || '{}', {}),
    messageCount: row.message_count ?? undefined,
    lastMessage: row.last_message ?? undefined,
  };
}

function rowToMessage(row: MessageRow): ChatMessage {
  const meta = safeJsonParse<Record<string, unknown>>(row.meta || '{}', {});
  const toolResult = meta.result as ToolResult | undefined;
  const { result: _result, attachments, ...restMeta } = meta;
  return {
    id: row.id,
    sessionId: row.session_id,
    role: row.role as ChatMessage['role'],
    content: row.content,
    parts: row.parts ? safeJsonParse(row.parts, undefined) : undefined,
    attachments: Array.isArray(attachments) ? attachments as ChatMessage['attachments'] : undefined,
    reasoning: row.reasoning ?? undefined,
    toolCalls: row.tool_calls ? safeJsonParse<ToolCall[]>(row.tool_calls, []) : undefined,
    toolCallId: row.tool_call_id ?? undefined,
    toolName: row.tool_name ?? undefined,
    toolResult,
    createdAt: row.created_at,
    meta: Object.keys(restMeta).length ? restMeta : undefined,
  };
}

export class CodesSkalStore {
  private db: DatabaseSyncType;
  readonly file: string;

  constructor(file?: string) {
    ensureHome();
    this.file = file || dbPath();
    const { DatabaseSync } = loadSqlite();
    this.db = new DatabaseSync(this.file);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA cache_size = -16000; PRAGMA temp_store = MEMORY; PRAGMA wal_autocheckpoint = 1000;');
    this.migrate();
    this.recoverAbandonedRuns();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        cwd TEXT NOT NULL,
        provider TEXT NOT NULL DEFAULT 'deepseek',
        model TEXT NOT NULL DEFAULT '',
        mode TEXT NOT NULL DEFAULT 'agent',
        parent_id TEXT,
        pinned INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        meta TEXT NOT NULL DEFAULT '{}'
      );
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        content TEXT NOT NULL DEFAULT '',
        parts TEXT,
        reasoning TEXT,
        tool_calls TEXT,
        tool_call_id TEXT,
        tool_name TEXT,
        meta TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at);
      CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions(parent_id);
      CREATE TABLE IF NOT EXISTS session_runs (
        session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
        run_id TEXT NOT NULL,
        owner_pid INTEGER NOT NULL
      );
    `);
  }

  private writeTransaction<T>(write: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = write();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private recoverRun({ session_id: sessionId }: RunLease): void {
    const reason = 'Предыдущий запуск прервался при завершении процесса CodesSkal. Проверьте уже выполненные действия и отправьте «продолжай».';
    const session = this.getSession(sessionId);
    if (session?.meta.goal?.status === 'active') {
      this.updateSession(sessionId, { meta: { goal: { ...session.meta.goal, status: 'paused', note: reason, updatedAt: nowIso() } } });
    }
    this.recoverSubagents(sessionId);
    this.addMessage(sessionId, { role: 'assistant', content: reason, meta: { runInterrupted: true } });
    this.db.prepare('DELETE FROM session_runs WHERE session_id = ?').run(sessionId);
  }

  private recoverSubagents(sessionId: string): void {
    const workerIds = new Set<string>();
    for (const worker of this.listWorkerSessions(sessionId)) {
      const checkpoint = worker.meta.worker!;
      workerIds.add(checkpoint.activity.id);
      const activity = checkpoint.activity.status === 'running'
        ? { ...cancelAbandonedSubagent(checkpoint.activity), resumable: true } : checkpoint.activity;
      this.updateWorkerActivity(worker.id, activity);
      const message = this.getSubagentMessage(sessionId, activity.id);
      if (message) this.updateSubagentActivity(message.id, activity);
      else if (checkpoint.parentToolCallId) {
        const output = `Субагент ${activity.id} (${activity.title}) сохранён после прерванного запуска.`;
        this.addMessage(sessionId, {
          role: 'tool', content: output, toolCallId: checkpoint.parentToolCallId, toolName: 'spawn_agent',
          toolResult: { ok: true, output, subagent: activity },
        });
      }
    }
    const runningChildren = this.db.prepare(`SELECT * FROM messages WHERE session_id = ? AND json_extract(meta, '$.result.subagent.status') = 'running'`)
      .all(sessionId) as unknown as MessageRow[];
    for (const row of runningChildren) {
      const child = rowToMessage(row).toolResult?.subagent;
      if (child && !workerIds.has(child.id)) this.updateSubagentActivity(row.id, cancelAbandonedSubagent(child));
    }
  }

  private recoverAbandonedRuns(): void {
    const leases = this.db.prepare('SELECT session_id, owner_pid FROM session_runs').all() as unknown as RunLease[];
    if (!leases.some((lease) => !processIsAlive(lease.owner_pid))) return;
    this.writeTransaction(() => {
      const latest = this.db.prepare('SELECT session_id, owner_pid FROM session_runs').all() as unknown as RunLease[];
      for (const lease of latest) if (!processIsAlive(lease.owner_pid)) this.recoverRun(lease);
    });
  }

  hasActiveRun(sessionId: string): boolean {
    const lease = this.db.prepare('SELECT owner_pid FROM session_runs WHERE session_id = ?').get(sessionId) as Pick<RunLease, 'owner_pid'> | undefined;
    return !!lease && processIsAlive(lease.owner_pid);
  }

  beginRun(sessionId: string, runId: string): void {
    this.writeTransaction(() => {
      const lease = this.db.prepare('SELECT session_id, owner_pid FROM session_runs WHERE session_id = ?').get(sessionId) as RunLease | undefined;
      if (lease) {
        if (processIsAlive(lease.owner_pid)) throw new SessionBusyError();
        this.recoverRun(lease);
      }
      this.db.prepare('INSERT INTO session_runs (session_id, run_id, owner_pid) VALUES (?, ?, ?)').run(sessionId, runId, process.pid);
    });
  }

  endRun(sessionId: string, runId: string): void {
    this.db.prepare('DELETE FROM session_runs WHERE session_id = ? AND run_id = ?').run(sessionId, runId);
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      // already closed
    }
  }

  createSession(input: CreateSessionInput): Session {
    const id = input.id || uid('ses_');
    const now = nowIso();
    const session: Session = {
      id,
      title: input.title?.trim() || 'Новая сессия',
      cwd: input.cwd,
      provider: input.provider,
      model: input.model,
      mode: input.mode || 'agent',
      parentId: input.parentId,
      pinned: false,
      createdAt: now,
      updatedAt: now,
      meta: input.meta ?? {},
    };
    this.db
      .prepare(
        `INSERT INTO sessions (id, title, cwd, provider, model, mode, parent_id, pinned, created_at, updated_at, meta)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        session.id,
        session.title,
        session.cwd,
        session.provider,
        session.model,
        session.mode,
        session.parentId ?? null,
        session.pinned ? 1 : 0,
        session.createdAt,
        session.updatedAt,
        JSON.stringify(session.meta),
      );
    return session;
  }

  getSession(id: string): Session | undefined {
    const row = this.db
      .prepare(
        `SELECT s.*, (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) AS message_count
         FROM sessions s WHERE s.id = ?`,
      )
      .get(id) as SessionRow | undefined;
    return row ? rowToSession(row) : undefined;
  }

  listSessions(options: ListSessionsOptions = {}): Session[] {
    const where: string[] = ["json_extract(s.meta, '$.worker') IS NULL"];
    const params: Array<string | number> = [];
    if (!options.includeChildren) where.push('s.parent_id IS NULL');
    if (options.cwd) {
      where.push('s.cwd = ?');
      params.push(options.cwd);
    }
    const search = options.search?.trim();
    if (search) {
      const escaped = search.replace(/[\\%_]/g, (c) => `\\${c}`);
      const like = `%${escaped}%`;
      where.push(
        `(s.title LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM messages m WHERE m.session_id = s.id AND m.content LIKE ? ESCAPE '\\'))`,
      );
      params.push(like, like);
    }
    const limit = Math.min(Math.max(options.limit ?? 200, 1), 1000);
    params.push(limit);
    const sql = `
      SELECT s.*,
        (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) AS message_count,
        (SELECT m.content FROM messages m WHERE m.session_id = s.id AND m.role IN ('user','assistant') AND length(trim(m.content)) > 0 ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) AS last_message,
        (SELECT m.role FROM messages m WHERE m.session_id = s.id AND m.role IN ('user','assistant') AND length(trim(m.content)) > 0 ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) AS last_role
      FROM sessions s
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY s.pinned DESC, s.updated_at DESC
      LIMIT ?
    `;
    const rows = this.db.prepare(sql).all(...params) as unknown as SessionRow[];
    return rows.map(rowToSession);
  }

  listWorkerSessions(parentId: string): Session[] {
    const rows = this.db.prepare("SELECT * FROM sessions WHERE parent_id = ? AND json_extract(meta, '$.worker') IS NOT NULL ORDER BY created_at, rowid")
      .all(parentId) as unknown as SessionRow[];
    return rows.map(rowToSession);
  }

  updateWorkerActivity(workerId: string, activity: NonNullable<ToolResult['subagent']>): void {
    this.db.prepare("UPDATE sessions SET meta = json_set(meta, '$.worker.activity', json(?)) WHERE id = ? AND json_extract(meta, '$.worker.activity.id') = ?")
      .run(JSON.stringify(activity), workerId, activity.id);
  }

  updateSession(
    id: string,
    patch: Partial<Pick<Session, 'title' | 'cwd' | 'provider' | 'model' | 'mode' | 'pinned' | 'parentId'>> & {
      meta?: Partial<SessionMeta>;
    },
    touch = true,
  ): Session | undefined {
    const current = this.getSession(id);
    if (!current) return undefined;
    const assignments: string[] = [];
    const params: Array<string | number | null> = [];
    const cols: Array<[keyof typeof patch, string]> = [
      ['title', 'title'],
      ['cwd', 'cwd'],
      ['provider', 'provider'],
      ['model', 'model'],
      ['mode', 'mode'],
      ['parentId', 'parent_id'],
    ];
    for (const [key, col] of cols) {
      if (patch[key] !== undefined) {
        assignments.push(`${col} = ?`);
        params.push((patch[key] as string) ?? null);
      }
    }
    if (patch.pinned !== undefined) {
      assignments.push('pinned = ?');
      params.push(patch.pinned ? 1 : 0);
    }
    if (patch.meta !== undefined) {
      assignments.push('meta = ?');
      params.push(JSON.stringify({ ...current.meta, ...patch.meta }));
    }
    if (touch) {
      assignments.push('updated_at = ?');
      params.push(nowIso());
    }
    if (!assignments.length) return current;
    params.push(id);
    this.db.prepare(`UPDATE sessions SET ${assignments.join(', ')} WHERE id = ?`).run(...params);
    return this.getSession(id);
  }

  touchSession(id: string): void {
    this.db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(nowIso(), id);
  }

  deleteSession(id: string): boolean {
    return this.writeTransaction(() => {
      const subtree = `WITH RECURSIVE tree(id) AS (SELECT id FROM sessions WHERE id = ? UNION SELECT s.id FROM sessions s JOIN tree t ON s.parent_id = t.id)`;
      const leases = this.db.prepare(`${subtree} SELECT r.owner_pid FROM session_runs r JOIN tree t ON r.session_id = t.id`).all(id) as Array<Pick<RunLease, 'owner_pid'>>;
      if (leases.some((lease) => processIsAlive(lease.owner_pid))) throw new SessionBusyError();
      const res = this.db.prepare(`${subtree} DELETE FROM sessions WHERE id IN (SELECT id FROM tree)`).run(id);
      return Number(res.changes) > 0;
    });
  }

  addMessage(
    sessionId: string,
    input: Partial<ChatMessage> & Pick<ChatMessage, 'role' | 'content'>,
  ): ChatMessage {
    const id = input.id || uid('msg_');
    const createdAt = input.createdAt || nowIso();
    const meta: Record<string, unknown> = { ...(input.meta ?? {}) };
    if (input.toolResult) meta.result = input.toolResult;
    if (input.attachments?.length) meta.attachments = input.attachments;
    const message: ChatMessage = {
      id,
      sessionId,
      role: input.role,
      content: input.content ?? '',
      parts: input.parts,
      attachments: input.attachments,
      reasoning: input.reasoning,
      toolCalls: input.toolCalls,
      toolCallId: input.toolCallId,
      toolName: input.toolName,
      toolResult: input.toolResult,
      createdAt,
      meta: input.meta,
    };
    this.db
      .prepare(
        `INSERT INTO messages (id, session_id, role, content, parts, reasoning, tool_calls, tool_call_id, tool_name, meta, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        sessionId,
        message.role,
        message.content,
        message.parts?.length ? JSON.stringify(message.parts) : null,
        message.reasoning ?? null,
        message.toolCalls?.length ? JSON.stringify(message.toolCalls) : null,
        message.toolCallId ?? null,
        message.toolName ?? null,
        Object.keys(meta).length ? JSON.stringify(meta) : null,
        createdAt,
      );
    this.touchSession(sessionId);
    return message;
  }

  getMessages(sessionId: string): ChatMessage[] {
    const rows = this.db
      .prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(sessionId) as unknown as MessageRow[];
    return rows.map(rowToMessage);
  }

  getMessage(id: string): ChatMessage | undefined {
    const row = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as MessageRow | undefined;
    return row ? rowToMessage(row) : undefined;
  }

  getSubagentMessage(sessionId: string, agentId: string): ChatMessage | undefined {
    const row = this.db.prepare("SELECT * FROM messages WHERE session_id = ? AND json_extract(meta, '$.result.subagent.id') = ? ORDER BY rowid DESC LIMIT 1")
      .get(sessionId, agentId) as MessageRow | undefined;
    return row ? rowToMessage(row) : undefined;
  }

  updateSubagentActivity(messageId: string, activity: NonNullable<ToolResult['subagent']>): void {
    this.db.prepare(`UPDATE messages SET meta = json_set(meta, '$.result.subagent', json(?))
      WHERE id = ? AND json_extract(meta, '$.result.subagent.id') = ?`)
      .run(JSON.stringify(activity), messageId, activity.id);
  }

  deleteMessage(id: string): void {
    this.db.prepare('DELETE FROM messages WHERE id = ?').run(id);
  }

  /** Remove all messages after (and optionally including) a message — used for regenerate/edit. */
  truncateAfterMessage(sessionId: string, messageId: string, include = false): number {
    return this.writeTransaction(() => {
      if (this.hasActiveRun(sessionId)) throw new SessionBusyError();
      const row = this.db.prepare('SELECT rowid FROM messages WHERE id = ? AND session_id = ?').get(messageId, sessionId) as { rowid: number } | undefined;
      if (!row) return 0;
      const res = include
        ? this.db.prepare('DELETE FROM messages WHERE session_id = ? AND rowid >= ?').run(sessionId, row.rowid)
        : this.db.prepare('DELETE FROM messages WHERE session_id = ? AND rowid > ?').run(sessionId, row.rowid);
      if (Number(res.changes) > 0) this.touchSession(sessionId);
      return Number(res.changes);
    });
  }

  /**
   * Delete one user request together with its complete assistant/tool turn, stopping before the
   * next user message. Other turns stay intact and the remaining history is still coherent.
   */
  deleteMessageTurn(sessionId: string, messageId: string): number {
    return this.writeTransaction(() => {
      if (this.hasActiveRun(sessionId)) throw new SessionBusyError();
      const row = this.db.prepare('SELECT rowid FROM messages WHERE id = ? AND session_id = ?').get(messageId, sessionId) as { rowid: number } | undefined;
      if (!row) return 0;
      const next = this.db
        .prepare("SELECT MIN(rowid) AS nextRowid FROM messages WHERE session_id = ? AND rowid > ? AND role = 'user' AND COALESCE(json_extract(meta, '$.toolMedia'), 0) = 0")
        .get(sessionId, row.rowid) as { nextRowid: number | null } | undefined;
      const res = next?.nextRowid !== null && next?.nextRowid !== undefined
        ? this.db.prepare('DELETE FROM messages WHERE session_id = ? AND rowid >= ? AND rowid < ?').run(sessionId, row.rowid, next.nextRowid)
        : this.db.prepare('DELETE FROM messages WHERE session_id = ? AND rowid >= ?').run(sessionId, row.rowid);
      if (Number(res.changes) > 0) this.touchSession(sessionId);
      return Number(res.changes);
    });
  }

  forkSession(sessionId: string, upToMessageId?: string): Session | undefined {
    const source = this.getSession(sessionId);
    if (!source) return undefined;
    const all = this.getMessages(sessionId);
    let slice = all;
    if (upToMessageId) {
      const idx = all.findIndex((m) => m.id === upToMessageId);
      if (idx >= 0) slice = all.slice(0, idx + 1);
    }
    const forked = this.createSession({
      title: `${source.title} — ветка`,
      cwd: source.cwd,
      provider: source.provider,
      model: source.model,
      mode: source.mode,
      meta: { ...source.meta, forkedFrom: source.id, forkedFromTitle: source.title },
    });
    for (const message of slice) {
      this.addMessage(forked.id, {
        role: message.role,
        content: message.content,
        parts: message.parts,
        attachments: message.attachments,
        reasoning: message.reasoning,
        toolCalls: message.toolCalls,
        toolCallId: message.toolCallId,
        toolName: message.toolName,
        toolResult: message.toolResult,
        meta: message.meta,
        createdAt: message.createdAt,
      });
    }
    return this.getSession(forked.id);
  }

  /** Very small key-value area stored in SQLite for app-level state. */
  getKv<T>(key: string, fallback: T): T {
    this.db.exec('CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    const row = this.db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined;
    return row ? safeJsonParse<T>(row.value, fallback) : fallback;
  }

  setKv(key: string, value: unknown): void {
    this.db.exec('CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    this.db
      .prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, JSON.stringify(value));
  }
}

// Keep unused imports type-checked for consumers that use these aliases.
export type { PermissionMode, ProviderKind };
