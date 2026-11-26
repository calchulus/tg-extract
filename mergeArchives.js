// Merge multiple Telegram Desktop JSON exports into one deduplicated SQLite archive.
// Dedupe key is (chat_id, message_id); Telegram chat ids are global, so exports from
// different accounts merge automatically and account becomes provenance, not identity.
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { streamChatEntries, readHeadMeta, detectExportDialect } = require('./streamTelegramExport');

const BASE_DIR = __dirname;
const DB_FILE = process.env.TG_ARCHIVE_DB || path.join(BASE_DIR, 'telegram_archive.db');
const USERNAMES_FILE = path.join(BASE_DIR, 'usernames_by_id.json');
const INFERRED_FILE = path.join(BASE_DIR, 'usernames_inferred.json');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS archive_source (
  source_id     INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id    TEXT NOT NULL,
  account_name  TEXT,
  source_path   TEXT NOT NULL UNIQUE,
  ingested_at   TEXT NOT NULL,
  date_min      TEXT,
  date_max      TEXT,
  chat_count    INTEGER DEFAULT 0,
  message_count INTEGER DEFAULT 0,
  new_messages      INTEGER DEFAULT 0,
  updated_messages  INTEGER DEFAULT 0,
  duplicate_messages INTEGER DEFAULT 0,
  deleted_messages  INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS chat (
  chat_id     TEXT PRIMARY KEY,
  peer_id     TEXT,
  name        TEXT,
  type        TEXT,
  status      TEXT DEFAULT 'active',
  first_message TEXT,
  last_message  TEXT,
  message_count     INTEGER DEFAULT 0,
  participant_count INTEGER DEFAULT 0,
  deleted_count     INTEGER DEFAULT 0,
  name_history TEXT DEFAULT '[]',
  account_ids  TEXT DEFAULT ''
);
CREATE TABLE IF NOT EXISTS person (
  user_id   TEXT PRIMARY KEY,
  name      TEXT,
  username  TEXT,
  message_count INTEGER DEFAULT 0,
  chat_count    INTEGER DEFAULT 0,
  first_seen TEXT,
  last_seen  TEXT,
  name_history TEXT DEFAULT '[]',
  account_ids  TEXT DEFAULT ''
);
CREATE TABLE IF NOT EXISTS message (
  chat_id      TEXT NOT NULL,
  message_id   INTEGER NOT NULL,
  from_id      TEXT,
  date_unixtime INTEGER,
  edited_unixtime INTEGER,
  content_time INTEGER,
  type       TEXT,
  media_type TEXT,
  text       TEXT,
  first_source  INTEGER,
  last_source   INTEGER,
  deleted_after INTEGER,
  PRIMARY KEY (chat_id, message_id)
);
CREATE TABLE IF NOT EXISTS message_source (
  chat_id    TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  source_id  INTEGER NOT NULL,
  PRIMARY KEY (chat_id, message_id, source_id)
);
CREATE TABLE IF NOT EXISTS chat_source (
  chat_id   TEXT NOT NULL,
  source_id INTEGER NOT NULL,
  status    TEXT DEFAULT 'active',
  PRIMARY KEY (chat_id, source_id)
);
CREATE TABLE IF NOT EXISTS handle_source (
  handle      TEXT NOT NULL,
  source_id   INTEGER NOT NULL,
  display_handle TEXT,
  occurrences INTEGER DEFAULT 0,
  user_id     TEXT,
  kinds       TEXT,
  PRIMARY KEY (handle, source_id)
);
CREATE INDEX IF NOT EXISTS idx_message_from ON message(from_id);
CREATE INDEX IF NOT EXISTS idx_message_chat ON message(chat_id);
CREATE INDEX IF NOT EXISTS idx_ms_source ON message_source(source_id);
CREATE INDEX IF NOT EXISTS idx_cs_source ON chat_source(source_id);
`;

function clean(value) {
  return String(value == null ? '' : value).replace(/<>/g, '').trim();
}

function formatUnix(time) {
  if (!Number.isFinite(time) || time <= 0) return '';
  return new Date(time * 1000).toISOString().replace('T', ' ').slice(0, 19);
}

function isGroupType(type) {
  const value = String(type || '');
  return value.includes('group') || value.includes('channel');
}

// Telegram Lite writes from_id as a prefixed string ("user123", "channel123"); Telegram.app
// writes the bare number (123). Left unnormalised, one sender lands under two identities:
// person rows are gated on a "user" prefix so the numeric form never creates one, and
// chat.participant_count counts DISTINCT from_id — so a 1:1 DM reports 4 participants.
// Only bare digits are prefixed; "channel…"/"user…" pass through untouched.
function normalizeFromId(value) {
  if (value == null || value === '') return null;
  const text = String(value);
  return /^\d+$/.test(text) ? 'user' + text : text;
}

// Telegram.app exports carry Telegram Desktop's internal PeerId, which ORs a type marker
// into the high bits: chat (basic group) = 1 << 32, channel (supergroup/channel) = 2 << 32,
// user = 0. Telegram Lite writes the bare id. Verified empirically on real exports: the
// same supergroup is 1122334455 in the Lite export and 9712269047 in the Telegram.app
// one — exactly +2^33, with matching message ids and timestamps. Without stripping the
// marker the two land under different chat_ids and the whole history is duplicated
// instead of deduplicated.
const PEER_MARK_CHAT = 4294967296n;      // 1 << 32 — basic groups
const PEER_MARK_CHANNEL = 8589934592n;   // 2 << 32 — supergroups and channels

// Supergroup must be tested before group: "private_supergroup" also contains "group".
function peerMarkFor(type) {
  const value = String(type || '');
  if (value.includes('supergroup') || value.includes('channel')) return PEER_MARK_CHANNEL;
  if (value.includes('group')) return PEER_MARK_CHAT;
  return null; // personal_chat / bot_chat / saved_messages are PeerId type 0 — never marked
}

function normalizePeerId(type, rawId, markedIds) {
  const text = String(rawId);
  if (!markedIds) return text;
  const mark = peerMarkFor(type);
  if (mark === null) return text;
  const value = BigInt(text);
  return (value >= mark ? value - mark : value).toString();
}

// Group and channel ids are globally unique, but DM-type ids are account-relative:
// a personal_chat is keyed by the PEER's user id and saved_messages by the OWNER's own id.
// Without scoping, account A's DM with X and account B's DM with X collapse into
// one row and their messages are silently deduped against each other.
function chatKeyOf(type, rawId, accountId) {
  return isGroupType(type) ? String(rawId) : accountId + ':' + rawId;
}

// Telegram Desktop exports never carry a username field, but @handles leak into message
// text in four places. Harvesting them is the only offline route to a handle pool.
const TME_LINK = /t\.me\/(?:c\/\d+\/\d+|([A-Za-z0-9_]{4,}))/;

function normalizeHandle(value) {
  const text = String(value || '').replace(/^@/, '').trim();
  return /^[A-Za-z0-9_]{4,32}$/.test(text) ? text.toLowerCase() : null;
}

function harvestHandles(message, sink) {
  const add = (handle, kind, userId) => {
    const normalized = normalizeHandle(handle);
    if (!normalized) return;
    let entry = sink.get(normalized);
    if (!entry) {
      entry = { occurrences: 0, userId: null, kinds: new Set(), casings: new Map() };
      sink.set(normalized, entry);
    }
    entry.occurrences++;
    entry.kinds.add(kind);
    if (userId && !entry.userId) entry.userId = String(userId);
    // Keep the original casing: camelCase boundaries are the only delimiter many handles
    // have (@JohnSmith), and lowercasing destroys them.
    const original = String(handle).replace(/^@/, '').trim();
    entry.casings.set(original, (entry.casings.get(original) || 0) + 1);
  };
  for (const entity of message.text_entities || []) {
    if (entity.type === 'mention') add(entity.text, 'mention', null);
    else if (entity.type === 'mention_name') {
      // Only useful when the display text is itself a handle; then it carries the user_id.
      if (String(entity.text || '').startsWith('@')) add(entity.text, 'mention_name', entity.user_id);
    } else if (entity.type === 'text_link') {
      const match = TME_LINK.exec(String(entity.href || ''));
      if (match && match[1]) add(match[1], 'text_link', null);
    }
  }
  if (message.via_bot) add(message.via_bot, 'via_bot', null);
}

function openDb() {
  const db = new DatabaseSync(DB_FILE);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec(SCHEMA);
  db.function('format_unix', formatUnix);
  db.function('merge_history', mergeNameHistory);
  return db;
}

function readExportFile(file) {
  if (!fs.existsSync(file)) throw new Error('Export not found: ' + file);
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error('Cannot parse ' + file + ': ' + error.message);
  }
}

function mergeNameHistory(existingJson, name, sourceId) {
  let history;
  try {
    history = JSON.parse(existingJson || '[]');
  } catch (error) {
    history = [];
  }
  const last = history[history.length - 1];
  if (!last || last.name !== name) history.push({ name, source_id: sourceId });
  return JSON.stringify(history);
}

function upsertSource(db, data, sourcePath, accountOverride, label) {
  const info = data.personal_information || {};
  const fileAccountId = info.user_id != null ? String(info.user_id) : null;
  const accountId = String(accountOverride || fileAccountId || 'unknown');
  const fileName = (clean(info.first_name) + (info.last_name ? ' ' + clean(info.last_name) : '')).trim();
  // Only trust the file's own name when the file's own id is being used; an override
  // means this export stands in for someone else, so its name would be misleading.
  const overridden = accountOverride && fileAccountId && accountId !== fileAccountId;
  const accountName = overridden ? (label || clean(info.username) || accountId) : (fileName || clean(info.username));
  const existing = db.prepare('SELECT source_id FROM archive_source WHERE source_path = ?').get(sourcePath);
  if (existing) {
    db.prepare('UPDATE archive_source SET account_id = ?, account_name = ?, ingested_at = ? WHERE source_id = ?')
      .run(accountId, accountName || null, new Date().toISOString().slice(0, 19).replace('T', ' '), existing.source_id);
    return { sourceId: existing.source_id, accountId, accountName, reingest: true };
  }
  const result = db.prepare(`INSERT INTO archive_source
      (account_id, account_name, source_path, ingested_at)
    VALUES (?, ?, ?, ?)`)
    .run(accountId, accountName || null, sourcePath,
      new Date().toISOString().slice(0, 19).replace('T', ' '));
  return { sourceId: Number(result.lastInsertRowid), accountId, accountName, reingest: false };
}

const STREAM_THRESHOLD = Number(process.env.TG_STREAM_THRESHOLD || 400 * 1024 * 1024);

// Exports above ~400 MB cannot be JSON.parse'd at all (Node caps strings at 512 MB),
// so stream them chat by chat. Smaller files keep the simpler whole-file path.
function loadChatEntries(sourcePath) {
  const size = fs.statSync(sourcePath).size;
  const dialect = detectExportDialect(sourcePath);
  const markedIds = dialect === 'telegram-app';
  if (size > STREAM_THRESHOLD || process.env.TG_FORCE_STREAM === '1') {
    // Wrap to document shape so upsertSource sees the same structure as the whole-file path.
    return {
      meta: { personal_information: readHeadMeta(sourcePath) },
      entries: streamChatEntries(sourcePath),
      streamed: true,
      size,
      dialect,
      markedIds,
    };
  }
  const data = readExportFile(sourcePath);
  const activeChats = (data.chats && data.chats.list) || [];
  const leftChats = (data.left_chats && data.left_chats.list) || [];
  if (!activeChats.length && !leftChats.length) throw new Error('No chats found in ' + sourcePath);
  function* entries() {
    for (const chat of activeChats) yield { chat, status: 'active' };
    for (const chat of leftChats) yield { chat, status: 'left' };
  }
  return { meta: data, entries: entries(), streamed: false, size, dialect, markedIds };
}

async function ingest(sourcePath, options = {}) {
  const db = openDb();
  const { meta, entries, streamed, size, dialect, markedIds } = loadChatEntries(sourcePath);
  if (streamed) {
    console.log('  streaming ' + (size / 1048576).toFixed(0) +
      ' MB export chat by chat (above Node\'s 512 MB string limit)');
  }
  console.log('  dialect: ' + dialect + (markedIds
    ? ' — chat ids carry Desktop PeerId type markers, normalising to bare ids'
    : ' — chat ids already bare'));

  const { sourceId, accountId, reingest } = upsertSource(db, meta, sourcePath, options.account, options.label);
  const stats = { inserted: 0, updated: 0, duplicate: 0, messages: 0, chats: 0, left: 0, handles: 0 };
  const handleSink = new Map();
  let markerViolations = 0;
  let dateMin = Infinity;
  let dateMax = 0;

  db.exec('BEGIN');
  try {
    const upsertChat = db.prepare(`INSERT INTO chat (chat_id, peer_id, name, type, name_history, first_message, last_message)
      VALUES (?, ?, ?, ?, ?, '', '')
      ON CONFLICT(chat_id) DO UPDATE SET
        type = excluded.type,
        peer_id = excluded.peer_id,
        name_history = CASE WHEN excluded.name <> chat.name
          THEN merge_history(chat.name_history, excluded.name, ?) ELSE chat.name_history END,
        name = excluded.name`);

    const upsertMessage = db.prepare(`INSERT INTO message
        (chat_id, message_id, from_id, date_unixtime, edited_unixtime, content_time, type, media_type, text, first_source, last_source)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(chat_id, message_id) DO UPDATE SET
        last_source = excluded.last_source,
        from_id = CASE WHEN excluded.content_time > message.content_time THEN excluded.from_id ELSE message.from_id END,
        date_unixtime = CASE WHEN excluded.content_time > message.content_time THEN excluded.date_unixtime ELSE message.date_unixtime END,
        edited_unixtime = CASE WHEN excluded.content_time > message.content_time THEN excluded.edited_unixtime ELSE message.edited_unixtime END,
        content_time = CASE WHEN excluded.content_time > message.content_time THEN excluded.content_time ELSE message.content_time END,
        type = CASE WHEN excluded.content_time > message.content_time THEN excluded.type ELSE message.type END,
        media_type = CASE WHEN excluded.content_time > message.content_time THEN excluded.media_type ELSE message.media_type END,
        text = CASE WHEN excluded.content_time > message.content_time THEN excluded.text ELSE message.text END`);

    const insertSource = db.prepare('INSERT OR IGNORE INTO message_source (chat_id, message_id, source_id) VALUES (?, ?, ?)');
    const insertChatSource = db.prepare(`INSERT INTO chat_source (chat_id, source_id, status) VALUES (?, ?, ?)
      ON CONFLICT(chat_id, source_id) DO UPDATE SET
        status = CASE WHEN excluded.status = 'active' THEN 'active' ELSE chat_source.status END`);

    // Preload existing keys once instead of running two lookups per message.
    const existingContent = new Map();
    for (const row of db.prepare('SELECT chat_id, message_id, content_time FROM message').all()) {
      existingContent.set(row.chat_id + ':' + row.message_id, row.content_time);
    }
    const alreadySeen = new Set();
    for (const row of db.prepare('SELECT chat_id, message_id FROM message_source WHERE source_id = ?').all(sourceId)) {
      alreadySeen.add(row.chat_id + ':' + row.message_id);
    }

    const upsertPerson = db.prepare(`INSERT INTO person (user_id, name, name_history, first_seen, last_seen)
      VALUES (?, ?, ?, '', '')
      ON CONFLICT(user_id) DO UPDATE SET
        name_history = CASE WHEN excluded.name <> person.name AND excluded.name <> ''
          THEN merge_history(person.name_history, excluded.name, ?) ELSE person.name_history END,
        name = CASE WHEN excluded.name <> '' THEN excluded.name ELSE person.name END`);

    for (const entry of entries) {
      const chat = entry.chat;
      stats.chats++;
      if (entry.status === 'left') stats.left++;
      if (streamed && stats.chats % 2000 === 0) {
        console.log('  ...' + stats.chats + ' chats, ' + stats.messages + ' messages');
      }
      const chatType = String(chat.type || '');
      const rawPeerId = String(chat.id);
      if (markedIds) {
        const mark = peerMarkFor(chatType);
        if (mark !== null && BigInt(rawPeerId) < mark) markerViolations++;
      }
      const peerId = normalizePeerId(chatType, rawPeerId, markedIds);
      const chatId = chatKeyOf(chatType, peerId, accountId);
      const chatName = clean(chat.name) || (chat.type === 'saved_messages' ? 'Saved Messages' : 'Untitled');
      upsertChat.run(chatId, peerId, chatName, chatType, '[]', sourceId);
      insertChatSource.run(chatId, sourceId, entry.status);

      for (const message of chat.messages || []) {
        const messageId = Number(message.id);
        if (!Number.isFinite(messageId)) continue;
        const dateUnix = Number(message.date_unixtime) || 0;
        const editedUnix = Number(message.edited_unixtime) || 0;
        const contentTime = Math.max(dateUnix, editedUnix);
        if (dateUnix > 0) {
          if (dateUnix < dateMin) dateMin = dateUnix;
          if (dateUnix > dateMax) dateMax = dateUnix;
        }
        stats.messages++;

        const key = chatId + ':' + messageId;
        const existed = existingContent.has(key);
        const seenBefore = alreadySeen.has(key);
        const priorContent = existed ? existingContent.get(key) : null;
        if (!existed) stats.inserted++;
        else if (!seenBefore && contentTime > Number(priorContent || 0)) stats.updated++;
        else stats.duplicate++;
        existingContent.set(key, contentTime);
        alreadySeen.add(key);

        const fromId = normalizeFromId(message.from_id);
        upsertMessage.run(chatId, messageId, fromId,
          dateUnix || null, editedUnix || null, contentTime || null,
          String(message.type || '') || null, String(message.media_type || '') || null,
          typeof message.text === 'string' ? message.text : '', sourceId, sourceId);
        insertSource.run(chatId, messageId, sourceId);

        if (fromId && fromId.startsWith('user')) {
          upsertPerson.run(fromId.slice(4), clean(message.from), '[]', sourceId);
        }
        harvestHandles(message, handleSink);
      }
    }

    // Fail closed: half-normalised ids would silently split chats again, which is the exact
    // defect this guard exists to prevent. Throwing here rolls the whole ingest back.
    if (markerViolations > 0) {
      throw new Error(markerViolations + ' group-type chat id(s) in ' + sourcePath +
        ' fall below the Desktop PeerId type marker, so this export does not use marked ids' +
        ' consistently. Refusing to ingest rather than half-normalise.');
    }

    // Delete-then-insert per source keeps re-ingesting idempotent.
    db.prepare('DELETE FROM handle_source WHERE source_id = ?').run(sourceId);
    const insertHandle = db.prepare(`INSERT INTO handle_source (handle, source_id, display_handle, occurrences, user_id, kinds)
      VALUES (?, ?, ?, ?, ?, ?)`);
    for (const [handle, info] of handleSink) {
      // Most frequent original spelling wins, so @JohnSmith is not flattened to lowercase.
      const display = Array.from(info.casings.entries()).sort((a, b) => b[1] - a[1])[0][0];
      insertHandle.run(handle, sourceId, display, info.occurrences, info.userId, Array.from(info.kinds).join('|'));
    }
    stats.handles = handleSink.size;

    markDeletions(db, sourceId, accountId, stats);
    refreshAggregates(db);

    db.prepare(`UPDATE archive_source SET date_min = ?, date_max = ?, chat_count = ?, message_count = ?,
        new_messages = ?, updated_messages = ?, duplicate_messages = ?, deleted_messages = ?
      WHERE source_id = ?`)
      .run(formatUnix(dateMin), formatUnix(dateMax), stats.chats, stats.messages,
        stats.inserted, stats.updated, stats.duplicate, stats.deleted || 0, sourceId);

    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  } finally {
    db.close();
  }
  return { sourceId, accountId, reingest, ...stats };
}

// Absence only means deletion within the SAME account's snapshots; another account
// simply may not be a member of that chat. And a chat missing wholesale means the
// account left it, which is not the same as individual messages being deleted.
function markDeletions(db, sourceId, accountId, stats) {
  const previous = db.prepare(`SELECT MAX(source_id) AS id FROM archive_source
    WHERE account_id = ? AND source_id <> ?`).get(accountId, sourceId);
  db.prepare('UPDATE message SET deleted_after = NULL WHERE deleted_after = ?').run(sourceId);
  if (!previous || previous.id == null) {
    stats.deleted = 0;
    return;
  }
  const result = db.prepare(`UPDATE message SET deleted_after = ?
    WHERE deleted_after IS NULL
      AND (chat_id, message_id) IN (SELECT chat_id, message_id FROM message_source WHERE source_id = ?)
      AND chat_id IN (SELECT chat_id FROM message_source WHERE source_id = ?)
      AND (chat_id, message_id) NOT IN (SELECT chat_id, message_id FROM message_source WHERE source_id = ?)`)
    .run(sourceId, previous.id, sourceId, sourceId);
  stats.deleted = Number(result.changes || 0);
}

function refreshAggregates(db) {
  db.exec(`UPDATE chat SET
    message_count = (SELECT COUNT(*) FROM message m WHERE m.chat_id = chat.chat_id),
    deleted_count = (SELECT COUNT(*) FROM message m WHERE m.chat_id = chat.chat_id AND m.deleted_after IS NOT NULL),
    participant_count = (SELECT COUNT(DISTINCT m.from_id) FROM message m WHERE m.chat_id = chat.chat_id AND m.from_id IS NOT NULL),
    first_message = (SELECT format_unix(MIN(m.date_unixtime)) FROM message m WHERE m.chat_id = chat.chat_id),
    last_message = (SELECT format_unix(MAX(m.date_unixtime)) FROM message m WHERE m.chat_id = chat.chat_id)`);

  // A chat counts as left only when EVERY export containing it reports it as left;
  // if any account is still a member, the chat is live.
  db.exec(`UPDATE chat SET status = COALESCE((
      SELECT CASE WHEN SUM(cs.status = 'active') > 0 THEN 'active' ELSE 'left' END
      FROM chat_source cs WHERE cs.chat_id = chat.chat_id), 'active')`);

  db.exec(`UPDATE person SET
    message_count = (SELECT COUNT(*) FROM message m WHERE m.from_id = 'user' || person.user_id),
    chat_count = (SELECT COUNT(DISTINCT m.chat_id) FROM message m WHERE m.from_id = 'user' || person.user_id),
    first_seen = (SELECT format_unix(MIN(m.date_unixtime)) FROM message m WHERE m.from_id = 'user' || person.user_id),
    last_seen = (SELECT format_unix(MAX(m.date_unixtime)) FROM message m WHERE m.from_id = 'user' || person.user_id)`);

  // Attribute by which export CONTAINED the chat, not which contained its messages —
  // otherwise groups a member never posted in lose all provenance.
  const setChatAccounts = db.prepare('UPDATE chat SET account_ids = ? WHERE chat_id = ?');
  for (const [chatId, accounts] of groupAccounts(db.prepare(`SELECT DISTINCT cs.chat_id AS key, s.account_id AS account
      FROM chat_source cs JOIN archive_source s ON s.source_id = cs.source_id
      ORDER BY cs.chat_id, s.account_id`).all())) {
    setChatAccounts.run(accounts, chatId);
  }

  const setPersonAccounts = db.prepare('UPDATE person SET account_ids = ? WHERE user_id = ?');
  for (const [userId, accounts] of groupAccounts(db.prepare(`SELECT DISTINCT m.from_id AS key, s.account_id AS account
      FROM message m
      JOIN message_source ms ON ms.chat_id = m.chat_id AND ms.message_id = m.message_id
      JOIN archive_source s ON s.source_id = ms.source_id
      WHERE m.from_id IS NOT NULL
      ORDER BY m.from_id, s.account_id`).all())) {
    setPersonAccounts.run(accounts, String(userId).replace(/^user/, ''));
  }
}

// GROUP_CONCAT gives no ordering guarantee, so assemble sorted lists in JS instead.
function groupAccounts(rows) {
  const map = new Map();
  for (const row of rows) {
    const key = String(row.key);
    const account = String(row.account);
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(account);
  }
  return new Map(Array.from(map, ([key, accounts]) => [key, Array.from(accounts).sort().join(',')]));
}

function applyKnownUsernames(db) {
  if (!fs.existsSync(USERNAMES_FILE)) return 0;
  let map;
  try {
    map = JSON.parse(fs.readFileSync(USERNAMES_FILE, 'utf8'));
  } catch (error) {
    return 0;
  }
  if (!map || typeof map !== 'object') return 0;
  const update = db.prepare('UPDATE person SET username = ? WHERE user_id = ?');
  let applied = 0;
  db.exec('BEGIN');
  for (const [id, username] of Object.entries(map)) {
    const value = clean(username);
    if (!value) continue;
    applied += Number(update.run(value, String(id)).changes || 0);
  }
  db.exec('COMMIT');
  return applied;
}

// Inferred handles are kept separate from usernames_by_id.json, which only a live
// Telegram lookup may write, so a guess can never masquerade as a verified handle.
function readInferredUsernames() {
  if (!fs.existsSync(INFERRED_FILE)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(INFERRED_FILE, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (error) {
    console.warn('Ignoring unreadable ' + path.basename(INFERRED_FILE) + ': ' + error.message);
    return {};
  }
}

function csvEscape(value) {
  const text = String(value == null ? '' : value);
  return /["\r\n,;]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
}

function writeCsv(filename, header, rows) {
  const body = [header, ...rows].map(row => row.map(csvEscape).join(',')).join('\r\n');
  const target = path.join(BASE_DIR, filename);
  const temporary = target + '.tmp';
  fs.writeFileSync(temporary, '\ufeff' + body + '\r\n', 'utf8');
  fs.renameSync(temporary, target);
  return rows.length;
}

function regenerate() {
  const db = openDb();
  db.function('format_unix', formatUnix);
  refreshAggregates(db);
  const usernamesApplied = applyKnownUsernames(db);

  const chats = db.prepare('SELECT * FROM chat ORDER BY message_count DESC, name').all();
  const groupRows = chats.filter(c => isGroupType(c.type)).map(c => [
    c.chat_id, c.peer_id, c.name, c.type, c.status, c.message_count, c.participant_count,
    c.first_message, c.last_message, c.deleted_count, c.account_ids,
  ]);
  const dmRows = chats.filter(c => !isGroupType(c.type)).map(c => [
    c.chat_id, c.peer_id, c.name, c.type, c.status, c.message_count, c.participant_count,
    c.first_message, c.last_message, c.deleted_count, c.account_ids,
  ]);
  const inferred = readInferredUsernames();
  const people = db.prepare('SELECT * FROM person ORDER BY message_count DESC, name').all();
  let inferredShown = 0;
  const peopleRows = people.map(p => {
    const guess = p.username ? null : inferred[String(p.user_id)];
    if (guess && guess.username) inferredShown++;
    return [
      p.user_id, p.name, p.username || '',
      guess && guess.username ? guess.username : '',
      guess && guess.username ? guess.confidence : '',
      p.message_count, p.chat_count, p.first_seen, p.last_seen, p.account_ids,
    ];
  });
  const sources = db.prepare('SELECT * FROM archive_source ORDER BY source_id').all();
  const sourceRows = sources.map(s => [
    s.source_id, s.account_id, s.account_name || '', s.source_path, s.ingested_at,
    s.date_min, s.date_max, s.chat_count, s.message_count,
    s.new_messages, s.updated_messages, s.duplicate_messages, s.deleted_messages,
  ]);

  const written = {
    groups: writeCsv('merged_groups.csv',
      ['chat_key', 'peer_id', 'name', 'type', 'status', 'messages', 'participants', 'first_message', 'last_message', 'deleted_messages', 'seen_by_accounts'],
      groupRows),
    dms: writeCsv('merged_direct_chats.csv',
      ['chat_key', 'peer_id', 'name', 'type', 'status', 'messages', 'participants', 'first_message', 'last_message', 'deleted_messages', 'seen_by_accounts'],
      dmRows),
    people: writeCsv('merged_people.csv',
      ['user_id', 'name', 'username', 'username_inferred', 'match_confidence', 'messages', 'chats', 'first_seen', 'last_seen', 'seen_by_accounts'],
      peopleRows),
    sources: writeCsv('merged_reconciliation.csv',
      ['source_id', 'account_id', 'account_name', 'source_path', 'ingested_at', 'date_min', 'date_max',
        'chat_count', 'message_count', 'new_messages', 'updated_messages', 'duplicate_messages', 'deleted_messages'],
      sourceRows),
  };
  const totals = db.prepare(`SELECT
      (SELECT COUNT(*) FROM chat) AS chats,
      (SELECT COUNT(*) FROM chat WHERE status = 'left') AS left,
      (SELECT COUNT(*) FROM message) AS messages,
      (SELECT COUNT(*) FROM person) AS people,
      (SELECT COUNT(*) FROM archive_source) AS sources,
      (SELECT COUNT(*) FROM message WHERE deleted_after IS NOT NULL) AS deleted`).get();
  db.close();
  return { written, totals, usernamesApplied, inferredShown };
}

function report() {
  const db = openDb();
  db.function('format_unix', formatUnix);
  const totals = db.prepare(`SELECT
      (SELECT COUNT(*) FROM archive_source) AS sources,
      (SELECT COUNT(*) FROM chat) AS chats,
      (SELECT COUNT(*) FROM chat WHERE status = 'left') AS left,
      (SELECT COUNT(*) FROM message) AS messages,
      (SELECT COUNT(*) FROM person) AS people,
      (SELECT COUNT(*) FROM message WHERE deleted_after IS NOT NULL) AS deleted`).get();
  const sources = db.prepare('SELECT * FROM archive_source ORDER BY source_id').all();
  const dbBytes = fs.existsSync(DB_FILE) ? fs.statSync(DB_FILE).size : 0;
  db.close();
  return { totals, sources, dbBytes };
}

function usage() {
  console.log('Usage:');
  console.log('  node mergeArchives.js ingest <result.json> [--account=<id>]   merge one export into the archive');
  console.log('  node mergeArchives.js regenerate                            rewrite merged_*.csv from the archive');
  console.log('  node mergeArchives.js report                                show archive totals and per-source reconciliation');
  console.log('Archive: ' + DB_FILE);
}

async function main() {
  const argv = process.argv.slice(2);
  const command = argv[0];
  const options = {};
  const positional = [];
  for (const item of argv.slice(1)) {
    const match = /^--(account|label)=(.+)$/.exec(item);
    if (match) options[match[1]] = match[2];
    else if (item.startsWith('--')) throw new Error('Unknown flag: ' + item);
    else positional.push(item);
  }

  if (command === 'ingest') {
    const file = positional[0];
    if (!file) throw new Error('ingest needs a path to a Telegram Desktop result.json');
    const result = await ingest(path.resolve(file), options);
    console.log((result.reingest ? 'Re-ingested' : 'Ingested') + ' source #' + result.sourceId +
      ' (account ' + result.accountId + '): ' + path.resolve(file));
    console.log('  chats: ' + result.chats + ' (' + result.left + ' from left_chats) | messages read: ' + result.messages);
    console.log('  new: ' + result.inserted + ' | content-updated: ' + result.updated +
      ' | already-present: ' + result.duplicate + ' | newly-missing: ' + (result.deleted || 0));
    console.log('  distinct @handles harvested: ' + result.handles);
    return;
  }
  if (command === 'regenerate') {
    const result = regenerate();
    console.log('Regenerated CSV from ' + DB_FILE);
    console.log('  archive: ' + result.totals.chats + ' chats (' + result.totals.left + ' left), ' +
      result.totals.messages + ' messages, ' + result.totals.people + ' people, ' +
      result.totals.sources + ' source(s), ' + result.totals.deleted + ' marked deleted');
    console.log('  merged_groups.csv: ' + result.written.groups + ' rows');
    console.log('  merged_direct_chats.csv: ' + result.written.dms + ' rows');
    console.log('  merged_people.csv: ' + result.written.people + ' rows');
    console.log('  merged_reconciliation.csv: ' + result.written.sources + ' rows');
    if (result.usernamesApplied) console.log('  usernames applied from usernames_by_id.json: ' + result.usernamesApplied);
    console.log('  inferred handles attached (username_inferred column): ' + result.inferredShown);
    return;
  }
  if (command === 'report') {
    const result = report();
    console.log('Archive: ' + DB_FILE + ' (' + (result.dbBytes / 1048576).toFixed(1) + ' MB)');
    console.log('Totals: ' + result.totals.sources + ' source(s), ' + result.totals.chats +
      ' chats (' + result.totals.left + ' left), ' + result.totals.messages + ' messages, ' +
      result.totals.people + ' people, ' + result.totals.deleted + ' marked deleted');
    for (const s of result.sources) {
      console.log('  #' + s.source_id + ' account ' + s.account_id + ' | ' + s.message_count +
        ' msgs | new ' + s.new_messages + ' upd ' + s.updated_messages +
        ' dup ' + s.duplicate_messages + ' missing ' + s.deleted_messages +
        ' | ' + s.date_min + ' → ' + s.date_max);
    }
    return;
  }
  usage();
}

if (require.main === module) {
  main().catch(error => {
    console.error('Error:', error.message);
    process.exitCode = 1;
  });
}

module.exports = { DB_FILE, ingest, regenerate, report };
