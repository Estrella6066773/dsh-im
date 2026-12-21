import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, mkdir, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { stageInboundFiles } from './inbound-file.mjs';

export const GROUP_HISTORY_CHANNELS = Object.freeze(['whatsapp', 'feishu', 'telegram', 'discord', 'slack', 'qq']);
export const DEFAULT_GROUP_HISTORY_DAYS = 14;
const DAY = 86_400_000;
const MAX_FILE_BYTES = 100 * 1024 * 1024;

function untilAbort(promise, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export function normalizeGroupHistoryDays(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && !/^\d+$/.test(value.trim())) return null;
  const days = Number(value);
  return Number.isSafeInteger(days) && days > 0 && Number.isSafeInteger(days * DAY) ? days : null;
}

function invalid(message) { return Object.assign(new Error(message), { code: 'group-history-invalid' }); }
function text(value, max = 512) { return typeof value === 'string' ? value.slice(0, max) : ''; }
function timestamp(value, fallback) {
  const parsed = typeof value === 'string' ? Date.parse(value) : Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}
function attachmentView(row) {
  return { id: row.id, messageId: row.message_id, name: row.name, mimeType: row.mime_type,
    sizeBytes: row.size_bytes, status: row.status, error: row.last_error || null };
}

const MEMBER_NAME_MAX = 256;
const MEMBER_REMARK_MAX = 200;
const MEMBER_TAGS_MAX = 10;
const MEMBER_TAG_MAX = 32;
const MEMBER_MENTIONS_MAX = 100;
const MEMBER_QUERY_MAX = 100;

/** Display names are single-line text; control characters would break the prompt rows. */
function memberName(value) {
  return text(value, MEMBER_NAME_MAX).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
}
function memberTags(value) {
  if (typeof value !== 'string') return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((tag) => typeof tag === 'string' && tag) : [];
  } catch {
    return [];
  }
}
function isoTime(ms) {
  try {
    return new Date(ms).toISOString();
  } catch {
    return new Date(0).toISOString();
  }
}
function memberView(row, names) {
  const latest = row.latest_name || row.member_id;
  return {
    memberId: row.member_id,
    name: latest,
    aliases: names.map((entry) => entry.name).filter((name) => name && name !== latest),
    messageCount: Number(row.message_count) || 0,
    mentionCount: Number(row.mention_count) || 0,
    firstSeenAt: isoTime(row.first_seen_at),
    lastSeenAt: isoTime(row.last_seen_at),
    remark: row.remark || '',
    tags: memberTags(row.tags_json),
  };
}

/** A single group-owned archive. Bot credentials and AI session ownership never enter this database. */
export class GroupHistoryStore {
  #root;
  #db;
  #ready;
  #days = DEFAULT_GROUP_HISTORY_DAYS;
  #settingsError = null;
  #maintenance = Promise.resolve();
  #now;
  #logger;
  #timer;
  #closing = false;
  #jobs = new Map();
  #active = new Map();
  #idle = [];
  #sweep;
  #maxFileBytes;
  #downloadTimeoutMs;
  #copyService;
  #close;

  constructor(root, { now = Date.now, logger = console, maxFileBytes = MAX_FILE_BYTES, downloadTimeoutMs = 60_000, copyService } = {}) {
    this.#root = resolve(root);
    this.#now = now;
    this.#logger = logger;
    this.#maxFileBytes = maxFileBytes;
    this.#downloadTimeoutMs = downloadTimeoutMs;
    this.#copyService = copyService;
  }

  get root() { return this.#root; }
  ready() { return this.#ready ??= this.#load(); }
  cutoff() { return this.#now() - this.#days * DAY; }

  async #load() {
    await mkdir(join(this.#root, 'group-files'), { recursive: true, mode: 0o700 });
    try {
      const data = JSON.parse(await readFile(join(this.#root, 'general-settings.json'), 'utf8'));
      const days = normalizeGroupHistoryDays(data.groupHistoryRetentionDays);
      if (data.version !== 1 || days === null) throw invalid('群记录设置损坏，请重新保存保留天数。');
      this.#days = days;
    } catch (error) {
      if (error.code !== 'ENOENT') this.#settingsError = '群记录设置无法读取，已暂停自动清理，请重新保存保留天数。';
    }
    const path = join(this.#root, 'group-history.sqlite');
    this.#db = new DatabaseSync(path);
    await chmod(path, 0o600);
    this.#db.exec(`PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS groups (
        id TEXT PRIMARY KEY, channel TEXT NOT NULL, platform_scope TEXT NOT NULL DEFAULT '',
        platform_group_id TEXT NOT NULL, name TEXT NOT NULL DEFAULT '',
        recording_started_at INTEGER, last_received_at INTEGER, capability TEXT NOT NULL DEFAULT '',
        UNIQUE(channel, platform_scope, platform_group_id));
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY, group_id TEXT NOT NULL REFERENCES groups(id), platform_message_id TEXT NOT NULL,
        sender_id TEXT NOT NULL, sender_name TEXT NOT NULL DEFAULT '', sent_at INTEGER NOT NULL,
        received_at INTEGER NOT NULL, type TEXT NOT NULL, text TEXT NOT NULL,
        thread_id TEXT, reply_to_message_id TEXT, UNIQUE(group_id, platform_message_id));
      CREATE INDEX IF NOT EXISTS messages_group_time ON messages(group_id, sent_at, id);
      CREATE INDEX IF NOT EXISTS messages_expiry ON messages(sent_at);
      CREATE TABLE IF NOT EXISTS attachments (
        id TEXT PRIMARY KEY, message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        source_attachment_key TEXT NOT NULL, name TEXT NOT NULL, mime_type TEXT NOT NULL,
        size_bytes INTEGER, relative_path TEXT, status TEXT NOT NULL, last_error TEXT NOT NULL DEFAULT '',
        UNIQUE(message_id, source_attachment_key));
      CREATE TABLE IF NOT EXISTS group_members (
        id TEXT PRIMARY KEY, group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
        member_id TEXT NOT NULL, latest_name TEXT NOT NULL DEFAULT '',
        message_count INTEGER NOT NULL DEFAULT 0, mention_count INTEGER NOT NULL DEFAULT 0,
        first_seen_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL,
        remark TEXT NOT NULL DEFAULT '', tags_json TEXT NOT NULL DEFAULT '[]',
        UNIQUE(group_id, member_id));
      CREATE INDEX IF NOT EXISTS group_members_group_last ON group_members(group_id, last_seen_at);
      CREATE TABLE IF NOT EXISTS group_member_names (
        member_row_id TEXT NOT NULL REFERENCES group_members(id) ON DELETE CASCADE,
        name TEXT NOT NULL, first_seen_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL,
        PRIMARY KEY (member_row_id, name));`);
    this.#db.prepare("UPDATE attachments SET status = 'unavailable', last_error = ? WHERE status = 'pending'")
      .run('下载被重启中断，原文件尚未保存。');
    // Only our fixed-depth partial files are removed; ready files remain untouched.
    for (const group of await readdir(join(this.#root, 'group-files'), { withFileTypes: true })) {
      if (!group.isDirectory()) continue;
      const groupPath = join(this.#root, 'group-files', group.name);
      for (const message of await readdir(groupPath, { withFileTypes: true })) {
        if (!message.isDirectory()) continue;
        const messagePath = join(groupPath, message.name);
        for (const file of await readdir(messagePath, { withFileTypes: true })) {
          if (file.isFile() && file.name.endsWith('.part')) await rm(join(messagePath, file.name), { force: true });
        }
      }
    }
    return this;
  }

  async start() {
    await this.ready();
    if (this.#timer || this.#closing) return;
    await this.sweep();
    if (this.#closing) return;
    this.#timer = setInterval(() => void this.sweep().catch((error) => this.#warn(error)), 3_600_000);
    this.#timer.unref?.();
  }

  #warn(error) { this.#logger.warn?.('[dsh-im] group history:', error?.message ?? 'operation failed'); }

  /**
   * Upsert the sender and any mentioned members on every captured group
   * message. Mention names also become aliases so `<@id>` can be rendered as a
   * person without waiting for them to speak. Profiles outlive message
   * retention; only the messages/attachments sweep is time-bounded.
   */
  #rememberMember(groupId, entry, counted, at) {
    const senderId = text(entry.senderId);
    if (!senderId) return;
    const senderName = memberName(entry.senderName);
    this.#upsertMember(groupId, { memberId: senderId, name: senderName, at, countMessage: counted, countMention: false });
    const mentions = Array.isArray(entry.mentions) ? entry.mentions.slice(0, MEMBER_MENTIONS_MAX) : [];
    const seen = new Set([senderId]);
    for (const mention of mentions) {
      if (!mention || typeof mention !== 'object') continue;
      const id = text(mention.id);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const name = memberName(mention.name);
      if (!name) continue;
      this.#upsertMember(groupId, { memberId: id, name, at, countMessage: false, countMention: counted });
    }
  }

  #upsertMember(groupId, { memberId, name, at, countMessage, countMention }) {
    const existing = this.#db.prepare('SELECT * FROM group_members WHERE group_id = ? AND member_id = ?').get(groupId, memberId);
    let row;
    if (!existing) {
      const id = randomUUID();
      this.#db.prepare(`INSERT INTO group_members(id, group_id, member_id, latest_name, message_count, mention_count, first_seen_at, last_seen_at)
        VALUES(?,?,?,?,?,?,?,?)`)
        .run(id, groupId, memberId, name || memberId, countMessage ? 1 : 0, countMention ? 1 : 0, at, at);
      row = this.#db.prepare('SELECT * FROM group_members WHERE id = ?').get(id);
    } else {
      this.#db.prepare(`UPDATE group_members SET latest_name = ?, message_count = message_count + ?,
        mention_count = mention_count + ?, first_seen_at = MIN(first_seen_at, ?), last_seen_at = MAX(last_seen_at, ?) WHERE id = ?`)
        .run(name || existing.latest_name, countMessage ? 1 : 0, countMention ? 1 : 0, at, at, existing.id);
      row = existing;
    }
    if (name) {
      this.#db.prepare(`INSERT INTO group_member_names(member_row_id, name, first_seen_at, last_seen_at)
        VALUES(?,?,?,?) ON CONFLICT(member_row_id, name) DO UPDATE SET
        first_seen_at = MIN(first_seen_at, excluded.first_seen_at),
        last_seen_at = MAX(last_seen_at, excluded.last_seen_at)`)
        .run(row.id, name, at, at);
    }
  }

  #memberNames(rowId) {
    return this.#db.prepare(`SELECT name, first_seen_at, last_seen_at FROM group_member_names
      WHERE member_row_id = ? ORDER BY last_seen_at DESC, name ASC`).all(rowId);
  }

  #groupRow(groupId) {
    const row = this.#db.prepare('SELECT * FROM groups WHERE id = ?').get(text(groupId));
    if (!row) throw invalid('当前群没有已保存记录。');
    return row;
  }

  async settings() {
    await this.ready();
    return { groupHistoryRetentionDays: this.#days, ...(this.#settingsError ? { error: this.#settingsError } : {}) };
  }

  setRetentionDays(value) {
    const days = normalizeGroupHistoryDays(value);
    if (days === null) return Promise.reject(invalid('保留天数必须为正整数。'));
    const write = this.#maintenance.catch(() => {}).then(async () => {
      await this.ready();
      const path = join(this.#root, 'general-settings.json');
      const temporary = `${path}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, `${JSON.stringify({ version: 1, groupHistoryRetentionDays: days }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
        await rename(temporary, path);
      } finally { await rm(temporary, { force: true }); }
      this.#days = days;
      this.#settingsError = null;
      void this.sweep().catch((error) => this.#warn(error));
      return this.settings();
    });
    this.#maintenance = write;
    return write;
  }

  async capture(entry) {
    await this.ready();
    if (this.#closing || !entry || !GROUP_HISTORY_CHANNELS.includes(entry.channel)) return null;
    const platformGroupId = text(entry.groupId);
    if (!platformGroupId) return null;
    const scope = text(entry.scope);
    let group = this.#db.prepare('SELECT * FROM groups WHERE channel = ? AND platform_scope = ? AND platform_group_id = ?')
      .get(entry.channel, scope, platformGroupId);
    if (!group) {
      const id = randomUUID();
      this.#db.prepare('INSERT INTO groups(id, channel, platform_scope, platform_group_id, name, capability) VALUES(?,?,?,?,?,?)')
        .run(id, entry.channel, scope, platformGroupId, text(entry.groupName), text(entry.capability, 1000));
      group = this.#db.prepare('SELECT * FROM groups WHERE id = ?').get(id);
    } else if (entry.groupName || entry.capability) {
      this.#db.prepare('UPDATE groups SET name = ?, capability = ? WHERE id = ?')
        .run(text(entry.groupName) || group.name, text(entry.capability, 1000) || group.capability, group.id);
    }
    const context = Object.freeze({ store: this, groupId: group.id });
    // Older databases may retain an enabled column. It no longer gates
    // recording: every group delivered by the platform is recorded by default.
    if (this.#settingsError) return context;
    const messageId = text(entry.messageId, 2048);
    if (!messageId || !entry.senderId) return context;
    const now = this.#now();
    const sentAt = timestamp(entry.sentAt, now);
    if (sentAt < this.cutoff()) return context;
    this.#db.exec('BEGIN');
    const queued = [];
    try {
      const inserted = this.#db.prepare(`INSERT INTO messages(id,group_id,platform_message_id,sender_id,sender_name,sent_at,received_at,type,text,thread_id,reply_to_message_id)
        VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(group_id,platform_message_id) DO NOTHING`)
        .run(randomUUID(), group.id, messageId, text(entry.senderId), text(entry.senderName), sentAt, now,
          text(entry.type) || 'text', typeof entry.text === 'string' ? entry.text : '', text(entry.threadId) || null, text(entry.replyToMessageId, 2048) || null);
      this.#rememberMember(group.id, entry, Number(inserted.changes) > 0, sentAt);
      const message = this.#db.prepare('SELECT id FROM messages WHERE group_id = ? AND platform_message_id = ?').get(group.id, messageId);
      // Repeated delivery may carry metadata missing from the first event.
      for (const [index, source] of (entry.attachments ?? []).entries()) {
        const key = text(source.key) || String(index);
        const size = Number.isSafeInteger(source.size) && source.size >= 0 ? source.size : null;
        this.#db.prepare(`INSERT INTO attachments(id,message_id,source_attachment_key,name,mime_type,size_bytes,status)
          VALUES(?,?,?,?,?,?,?) ON CONFLICT(message_id,source_attachment_key) DO NOTHING`)
          .run(randomUUID(), message.id, key, text(source.name) || `file-${index + 1}`, text(source.mediaType) || 'application/octet-stream', size, 'pending');
        const attachment = this.#db.prepare('SELECT * FROM attachments WHERE message_id = ? AND source_attachment_key = ?').get(message.id, key);
        if (attachment.status !== 'ready' && !this.#jobs.has(attachment.id) && !this.#active.has(attachment.id)) {
          queued.push({ attachment, source, groupId: group.id, messageId: message.id });
        }
      }
      this.#db.prepare('UPDATE groups SET last_received_at = ?, recording_started_at = coalesce(recording_started_at, ?) WHERE id = ?')
        .run(now, now, group.id);
      this.#db.exec('COMMIT');
    } catch (error) { this.#db.exec('ROLLBACK'); throw error; }
    for (const job of queued) this.#jobs.set(job.attachment.id, job);
    this.#pump();
    return context;
  }

  #pump() {
    while (this.#active.size < 2 && this.#jobs.size) {
      const [id, job] = this.#jobs.entries().next().value;
      this.#jobs.delete(id);
      const task = this.#download(job).catch((error) => this.#warn(error)).finally(() => {
        this.#active.delete(id);
        this.#pump();
      });
      this.#active.set(id, task);
    }
    if (!this.#active.size && !this.#jobs.size) for (const done of this.#idle.splice(0)) done();
  }

  async #download({ attachment, source, groupId, messageId }) {
    const relativePath = join('group-files', groupId, messageId, attachment.id);
    const path = join(this.#root, relativePath);
    const temporary = `${path}.part`;
    let handle;
    let iterator;
    try {
      if (typeof source.load !== 'function') throw invalid('平台没有提供可下载的文件。');
      if (attachment.size_bytes > this.#maxFileBytes) throw invalid('文件超过群文件保存大小上限。');
      this.#db.prepare("UPDATE attachments SET status = 'pending', last_error = '' WHERE id = ?").run(attachment.id);
      const signal = AbortSignal.timeout(this.#downloadTimeoutMs);
      const loaded = await untilAbort(source.load({ signal, maxBytes: this.#maxFileBytes }), signal);
      const value = Buffer.isBuffer(loaded) || loaded instanceof Uint8Array
        ? loaded : loaded?.stream ?? loaded?.data ?? loaded?.buffer ?? loaded;
      const stream = Buffer.isBuffer(value) || value instanceof Uint8Array ? [value] : value;
      if (!stream || !(Symbol.asyncIterator in Object(stream) || Symbol.iterator in Object(stream))) throw invalid('文件下载未返回内容。');
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      handle = await open(temporary, 'w', 0o600);
      let size = 0;
      iterator = stream[Symbol.asyncIterator]?.() ?? stream[Symbol.iterator]();
      while (true) {
        const { value: chunk, done } = await untilAbort(iterator.next(), signal);
        if (done) break;
        signal.throwIfAborted();
        const bytes = Buffer.from(chunk);
        size += bytes.length;
        if (size > this.#maxFileBytes) throw invalid('文件超过群文件保存大小上限。');
        await handle.writeFile(bytes);
      }
      await handle.close(); handle = null;
      const message = this.#db.prepare('SELECT sent_at FROM messages WHERE id = ?').get(messageId);
      if (!message || message.sent_at < this.cutoff()) throw invalid('消息已过期，未保存文件。');
      await rename(temporary, path);
      this.#db.prepare("UPDATE attachments SET status = 'ready', relative_path = ?, size_bytes = ?, last_error = '' WHERE id = ?")
        .run(relativePath, size, attachment.id);
    } catch (error) {
      // A provider that ignores abort must not hold a download slot forever.
      try { Promise.resolve(iterator?.return?.()).catch(() => {}); } catch {}
      await handle?.close().catch(() => {});
      await rm(temporary, { force: true }).catch(() => {});
      this.#db.prepare("UPDATE attachments SET status = ?, last_error = ? WHERE id = ?")
        .run(error.code === 'group-history-invalid' ? 'unavailable' : 'failed',
          error.code === 'group-history-invalid' ? error.message : '文件下载失败或链接已过期。', attachment.id);
    }
  }

  idle() { return this.#active.size || this.#jobs.size ? new Promise((done) => this.#idle.push(done)) : Promise.resolve(); }

  async query(groupId, { kind = 'messages', from, to, keyword = '', cursor, limit = 100 } = {}) {
    await this.ready();
    if (this.#settingsError) throw invalid(this.#settingsError);
    const group = this.#db.prepare('SELECT * FROM groups WHERE id = ?').get(groupId);
    if (!group) throw invalid('当前群没有已保存记录。');
    if (!['messages', 'files'].includes(kind)) throw invalid('查询类型无效。');
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw invalid('每页条数必须为 1–100。');
    const lower = Math.max(this.cutoff(), from === undefined ? this.cutoff() : timestamp(from, NaN));
    const upper = to === undefined ? this.#now() : timestamp(to, NaN);
    if (!Number.isFinite(lower) || !Number.isFinite(upper) || lower > upper) throw invalid('时间范围无效。');
    let after = [lower, ''];
    if (cursor) {
      try {
        const data = JSON.parse(Buffer.from(cursor, 'base64url').toString());
        if (data.groupId !== groupId || data.kind !== kind || !Number.isSafeInteger(data.time) || typeof data.id !== 'string') throw new Error();
        after = [data.time, data.id];
      } catch { throw invalid('分页游标无效。'); }
    }
    const table = kind === 'files' ? 'attachments a JOIN messages m ON m.id = a.message_id' : 'messages m';
    const id = kind === 'files' ? 'a.id' : 'm.id';
    const content = kind === 'files' ? 'a.name' : 'm.text';
    const fields = kind === 'files' ? 'a.*, m.sent_at' : 'm.*';
    const rows = this.#db.prepare(`SELECT ${fields} FROM ${table} WHERE m.group_id = ? AND m.sent_at >= ? AND m.sent_at <= ?
      AND (m.sent_at > ? OR (m.sent_at = ? AND ${id} > ?)) AND instr(lower(${content}), lower(?)) > 0
      ORDER BY m.sent_at, ${id} LIMIT ?`).all(groupId, lower, upper, after[0], after[0], after[1], text(keyword), limit + 1);
    const items = []; let bytes = 0; let last;
    for (const row of rows.slice(0, limit)) {
      let item;
      if (kind === 'files') item = { ...attachmentView(row), sentAt: row.sent_at };
      else item = { id: row.id, senderId: row.sender_id, senderName: row.sender_name,
        sentAt: row.sent_at, type: row.type, text: row.text.slice(0, 8000), textTruncated: row.text.length > 8000,
        threadId: row.thread_id, replyToMessageId: row.reply_to_message_id,
        attachments: this.#db.prepare('SELECT * FROM attachments WHERE message_id = ? ORDER BY source_attachment_key LIMIT 11').all(row.id).map(attachmentView) };
      if (item.attachments?.length > 10) { item.attachments.pop(); item.attachmentsTruncated = true; }
      // Bound even the first item, including UTF-8 text and many attachment names.
      while (Buffer.byteLength(JSON.stringify(item)) > 20_000) {
        if (item.attachments?.length) { item.attachments.pop(); item.attachmentsTruncated = true; }
        else { item.text = item.text.slice(0, Math.floor(item.text.length / 2)); item.textTruncated = true; }
      }
      const length = Buffer.byteLength(JSON.stringify(item));
      if (items.length && bytes + length > 20_000) break;
      items.push(item); bytes += length; last = row;
    }
    return { groupName: group.name || group.platform_group_id, retentionDays: this.#days,
      recordingStartedAt: group.recording_started_at, from: lower, to: upper, items,
      nextCursor: last && rows.length > items.length ? Buffer.from(JSON.stringify({ groupId, kind, time: last.sent_at, id: last.id })).toString('base64url') : null,
      coverage: 'Only messages actually received by this plugin; not complete platform history.' };
  }

  /** Resolve one platform chat to the group context tools and prompts use. */
  async resolveGroup({ channel, chatId, scope } = {}) {
    await this.ready();
    const channelName = text(channel, 32).trim();
    const chat = text(chatId).trim();
    if (!channelName || !chat) return null;
    const scoped = text(scope, 256).trim();
    const row = scoped
      ? this.#db.prepare(`SELECT id FROM groups WHERE channel = ? AND platform_scope = ?
          AND UPPER(platform_group_id) = UPPER(?) LIMIT 1`).get(channelName, scoped, chat)
      : this.#db.prepare(`SELECT id FROM groups WHERE channel = ? AND UPPER(platform_group_id) = UPPER(?)
          ORDER BY coalesce(last_received_at, 0) DESC, rowid DESC LIMIT 1`).get(channelName, chat);
    return row ? Object.freeze({ store: this, groupId: row.id }) : null;
  }

  /** Search or list known members of one group, most recently active first. */
  async members(groupId, { query = '', memberId, limit = 30 } = {}) {
    await this.ready();
    const group = this.#groupRow(groupId);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw invalid('成员查询条数必须为 1–100。');
    const term = text(query, MEMBER_QUERY_MAX).trim();
    const exact = text(memberId).trim();
    const rows = exact
      ? this.#db.prepare(`SELECT * FROM group_members WHERE group_id = ? AND member_id = ?
          ORDER BY last_seen_at DESC, message_count DESC, member_id LIMIT ?`).all(group.id, exact, limit)
      : term
        ? this.#db.prepare(`SELECT m.* FROM group_members m WHERE m.group_id = ?
            AND (INSTR(LOWER(m.member_id), LOWER(?)) > 0 OR INSTR(LOWER(m.latest_name), LOWER(?)) > 0
              OR INSTR(LOWER(m.remark), LOWER(?)) > 0
              OR EXISTS (SELECT 1 FROM group_member_names n WHERE n.member_row_id = m.id
                AND INSTR(LOWER(n.name), LOWER(?)) > 0))
            ORDER BY m.last_seen_at DESC, m.message_count DESC, m.member_id LIMIT ?`)
            .all(group.id, term, term, term, term, limit)
        : this.#db.prepare(`SELECT * FROM group_members WHERE group_id = ?
            ORDER BY last_seen_at DESC, message_count DESC, member_id LIMIT ?`).all(group.id, limit);
    const total = Number(this.#db.prepare('SELECT COUNT(*) AS count FROM group_members WHERE group_id = ?')
      .get(group.id)?.count) || 0;
    return {
      groupName: group.name || group.platform_group_id,
      total,
      members: rows.map((row) => memberView(row, this.#memberNames(row.id))),
    };
  }

  /** One member profile, or null when that id has never been seen in the group. */
  async memberProfile(groupId, memberId) {
    await this.ready();
    const group = this.#groupRow(groupId);
    const id = text(memberId).trim();
    if (!id) return null;
    const row = this.#db.prepare('SELECT * FROM group_members WHERE group_id = ? AND member_id = ?').get(group.id, id);
    return row ? memberView(row, this.#memberNames(row.id)) : null;
  }

  /** Map member ids to their latest display names for mention resolution. */
  async resolveMemberNames(groupId, memberIds) {
    await this.ready();
    const group = this.#groupRow(groupId);
    const ids = [...new Set((Array.isArray(memberIds) ? memberIds : [])
      .map((id) => text(id).trim()).filter(Boolean))].slice(0, 200);
    if (ids.length === 0) return {};
    const placeholders = ids.map(() => '?').join(',');
    const rows = this.#db.prepare(`SELECT member_id, latest_name FROM group_members
      WHERE group_id = ? AND member_id IN (${placeholders})`).all(group.id, ...ids);
    const names = {};
    for (const row of rows) {
      if (row.latest_name) names[row.member_id] = row.latest_name;
    }
    return names;
  }

  /** Store a short manual remark/tags about one known member. */
  async annotateMember(groupId, memberId, { remark, tags } = {}) {
    await this.ready();
    const group = this.#groupRow(groupId);
    const id = text(memberId).trim();
    const existing = id
      ? this.#db.prepare('SELECT id FROM group_members WHERE group_id = ? AND member_id = ?').get(group.id, id)
      : null;
    if (!existing) throw invalid('成员不存在，无法写入备注。');
    const patch = {};
    if (remark !== undefined) {
      if (typeof remark !== 'string' || remark.length > MEMBER_REMARK_MAX) {
        throw invalid(`成员备注必须是不超过 ${MEMBER_REMARK_MAX} 字的文本。`);
      }
      patch.remark = remark.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
    }
    if (tags !== undefined) {
      if (!Array.isArray(tags) || tags.length > MEMBER_TAGS_MAX
        || tags.some((tag) => typeof tag !== 'string' || !tag.trim() || tag.trim().length > MEMBER_TAG_MAX)) {
        throw invalid(`成员标签最多 ${MEMBER_TAGS_MAX} 个，每个不超过 ${MEMBER_TAG_MAX} 字。`);
      }
      patch.tags = [...new Set(tags.map((tag) => tag.trim()))];
    }
    if (Object.keys(patch).length === 0) return this.memberProfile(groupId, id);
    if (patch.remark !== undefined) this.#db.prepare('UPDATE group_members SET remark = ? WHERE id = ?').run(patch.remark, existing.id);
    if (patch.tags !== undefined) this.#db.prepare('UPDATE group_members SET tags_json = ? WHERE id = ?').run(JSON.stringify(patch.tags), existing.id);
    return this.memberProfile(groupId, id);
  }

  /**
   * Groups this channel has archived, newest activity first.
   *
   * Used by channel settings that are scoped per chat (Telegram's per-group
   * reply rules) so the panel can offer real chat IDs with their titles.
   */
  async listGroups({ channel } = {}) {
    await this.ready();
    if (!GROUP_HISTORY_CHANNELS.includes(channel)) return [];
    const rows = this.#db.prepare(`SELECT g.platform_group_id AS chat_id, g.name AS title,
        g.last_received_at AS last_received_at, g.capability AS capability,
        (SELECT m.sender_name FROM messages m WHERE m.group_id = g.id
          ORDER BY m.sent_at DESC, m.received_at DESC LIMIT 1) AS last_sender_name
      FROM groups g WHERE g.channel = ? ORDER BY coalesce(g.last_received_at, 0) DESC`).all(channel);
    return rows.map((row) => ({
      chatId: String(row.chat_id),
      title: typeof row.title === 'string' && row.title ? row.title : null,
      // The archive stores no chat type; the platform reported a group.
      type: null,
      lastSeenAt: Number.isSafeInteger(row.last_received_at) && row.last_received_at > 0
        ? new Date(row.last_received_at).toISOString() : null,
      lastSenderName: typeof row.last_sender_name === 'string' && row.last_sender_name
        ? row.last_sender_name : null,
    }));
  }

  async materialize(groupId, attachmentId, workspace) {
    await this.ready();
    if (this.#settingsError) throw invalid(this.#settingsError);
    const row = this.#db.prepare(`SELECT a.* FROM attachments a JOIN messages m ON m.id = a.message_id
      WHERE a.id = ? AND m.group_id = ? AND m.sent_at >= ?`).get(attachmentId, groupId, this.cutoff());
    if (!row || row.status !== 'ready' || !row.relative_path) throw invalid('该文件不属于当前群、已过期或尚未下载成功。');
    if (typeof workspace !== 'string' || !workspace) throw invalid('当前会话没有可用的文件目录。');
    const staged = await stageInboundFiles({ files: [{ name: row.name, mediaType: row.mime_type,
      load: () => ({ stream: createReadStream(join(this.#root, row.relative_path)) }),
    }] }, { workspace, retention: this.#copyService?.stagingRetention() ?? 'turn',
      onStagedDirectory: this.#copyService ? (directory) => this.#copyService.trackDirectory(directory) : null });
    const tracked = this.#copyService?.trackStaged(staged) ?? staged;
    return { ...attachmentView(row), path: resolve(workspace, staged.files[0].path), cleanup: () => tracked.cleanup(),
      note: 'Session copy. Read this file to inspect its contents; the shared original is unchanged.' };
  }

  sweep() {
    if (this.#sweep) return this.#sweep;
    this.#sweep = this.#maintenance.catch(() => {}).then(() => this.#sweepExpired()).finally(() => { this.#sweep = null; });
    this.#maintenance = this.#sweep;
    return this.#sweep;
  }

  async #sweepExpired() {
    await this.ready();
    if (this.#settingsError) return { deletedMessages: 0, error: this.#settingsError };
    let deletedMessages = 0;
    const cutoff = this.cutoff();
    let after = [0, ''];
    while (true) {
      const rows = this.#db.prepare(`SELECT id,group_id,sent_at FROM messages WHERE sent_at < ?
        AND (sent_at > ? OR (sent_at = ? AND id > ?)) ORDER BY sent_at,id LIMIT 500`).all(cutoff, after[0], after[0], after[1]);
      if (!rows.length) break;
      for (const message of rows) {
        after = [message.sent_at, message.id];
        const attachments = this.#db.prepare('SELECT id FROM attachments WHERE message_id = ?').all(message.id);
        if (attachments.some((item) => this.#active.has(item.id))) continue;
        for (const item of attachments) this.#jobs.delete(item.id);
        try {
          await rm(join(this.#root, 'group-files', message.group_id, message.id), { recursive: true, force: true });
          this.#db.prepare('DELETE FROM messages WHERE id = ? AND sent_at < ?').run(message.id, cutoff);
          deletedMessages += 1;
        } catch (error) { this.#warn(error); }
      }
    }
    return { deletedMessages };
  }

  close() { return this.#close ??= this.#shutdown(); }

  async #shutdown() {
    this.#closing = true;
    clearInterval(this.#timer);
    if (!this.#ready) return;
    await this.ready();
    await this.#maintenance.catch(() => {});
    await this.idle();
    await this.#sweep;
    this.#db.close();
  }
}
