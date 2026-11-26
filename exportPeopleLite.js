// Lightweight single-account people extract: name, handle, message count, group names.
// Usage: node exportPeopleLite.js [account_id]   (default: the only ingested account)
// Reads telegram_archive.db; handle artifacts are optional. No dedupe, no new inference.
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const db = new DatabaseSync(path.join(__dirname, 'telegram_archive.db'));
const accounts = db.prepare('SELECT DISTINCT account_id FROM archive_source').all().map((r) => r.account_id);
const ACCT = process.argv[2] || (accounts.length === 1 ? accounts[0] : '');
if (!ACCT || !accounts.includes(ACCT)) {
  throw new Error('Pass an account id: node exportPeopleLite.js <account_id>. Ingested accounts: ' + (accounts.join(', ') || '(none — run mergeArchives.js ingest first)'));
}

// One pass: per-person-per-chat counts rolled up to person + group names.
// The owner's own row is dropped (its groups cell would exceed Excel's 32,767-char limit).
const rows = db.prepare(`
  WITH chats AS (
    SELECT DISTINCT cs.chat_id
    FROM chat_source cs JOIN archive_source s ON s.source_id = cs.source_id
    WHERE s.account_id = ?
  ),
  posts AS (
    SELECT substr(m.from_id, 5) AS uid, m.chat_id, COUNT(*) AS n
    FROM message m JOIN chats c ON c.chat_id = m.chat_id
    WHERE m.from_id LIKE 'user%'
    GROUP BY 1, 2
  )
  SELECT p.uid AS user_id, pe.name, pe.username,
         SUM(p.n) AS messages,
         GROUP_CONCAT(CASE WHEN ch.type IN ('private_group','private_supergroup','private_channel')
                           THEN COALESCE(NULLIF(ch.name, ''), ch.chat_id) END, ' | ') AS groups
  FROM posts p
  LEFT JOIN person pe ON pe.user_id = p.uid
  LEFT JOIN chat ch ON ch.chat_id = p.chat_id
  WHERE p.uid != ?
  GROUP BY p.uid
  ORDER BY messages DESC`).all(ACCT, ACCT);

// Handles, best source first (first match wins): direct export links, the inference
// JSON, then older CSV snapshots — an inference re-run can demote previously shown
// handles to the review queue, and the snapshots still carry them.
const handles = new Map();
const add = (id, h) => { if (id && h && !handles.has(id)) handles.set(id, '@' + h.replace(/^@/, '')); };
for (const h of db.prepare(`SELECT user_id, display_handle FROM handle_source
    WHERE user_id IS NOT NULL AND user_id != '' ORDER BY occurrences DESC`).all()) {
  add(h.user_id, h.display_handle);
}
db.close();
const inferredFile = path.join(__dirname, 'usernames_inferred.json');
if (fs.existsSync(inferredFile)) {
  for (const [id, v] of Object.entries(JSON.parse(fs.readFileSync(inferredFile, 'utf8')))) add(id, v.username);
}
// Snapshot columns: user_id, name (maybe quoted), username (always empty), inferred handle.
for (const f of ['NEW_merged_people.csv', 'merged_people.csv']) {
  if (!fs.existsSync(path.join(__dirname, f))) continue;
  for (const m of fs.readFileSync(path.join(__dirname, f), 'utf8').matchAll(/^(\d+),(?:"(?:[^"]|"")*"|[^,]*),,(@[^,\r\n]+)/gm)) {
    add(m[1], m[2]);
  }
}

const esc = (v) => { const s = v == null ? '' : String(v); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
const out = path.join(__dirname, `telegram_people_lite_${ACCT}.csv`);
fs.writeFileSync(out, 'user_id,name,username,messages,groups\n' + rows.map((r) =>
  [r.user_id, esc(r.name), esc(r.username || handles.get(r.user_id)), r.messages, esc(r.groups)].join(',')
).join('\n') + '\n');
console.log(`${rows.length} people, ${rows.filter((r) => r.username || handles.get(r.user_id)).length} handles -> ${out}`);
