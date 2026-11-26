# Telegram → people CSV — quick start

Turn a Telegram export into one small CSV per account: **every person who posted in your chats,
with their name, @handle (when known), message count, and the group chats they posted in.**
Sorted by message count. Everything runs locally — the core flow needs no login, no network,
no `npm install`.

> 🌐 **Non-technical reader?** A plain-English, mobile-friendly version of this guide is live at
> **https://calchulus.github.io/tg-extract/** — share that link instead of this file.

## What you need

- **Node.js 22.5+** (uses the built-in `node:sqlite`; tested on Node 24). Check: `node --version`
- These files in one folder: `mergeArchives.js`, `streamTelegramExport.js`, `exportPeopleLite.js`
- Optional extras in the same folder: `inferUsernames.js` (offline handle inference),
  `addUsernames.js` + `exportFromJson.js` (live-login resolver; needs `npm install` once)

## Step 1 — Export from Telegram Desktop

1. **Settings → Advanced → Export Telegram data**
2. Tick the chat types you want: **Private chats, Private groups, Private supergroups, Channels**.
   ⚠️ Whatever you leave unticked is invisible to the tool — Channels and Public groups are
   *unticked by default*, so tick them if you want them counted.
3. Media (photos, videos, files…) can be left off — the tool only reads message text/metadata.
4. Format: **JSON** (machine-readable), *not* HTML.
5. Start the export. You get a folder containing `result.json` (large accounts: minutes to hours).

> Exports contain **messages, not member lists**. "Groups a user is in" below means *groups they
> posted in* — people who only lurk are invisible. This is a Telegram export limitation, not a bug.

## Step 2 — Ingest into the local archive

```bash
node mergeArchives.js ingest /path/to/result.json
```

- Creates `telegram_archive.db` next to the scripts and auto-detects your account id.
- **Idempotent:** re-ingesting the same export adds nothing. You can ingest several exports
  (several accounts, or a newer snapshot of the same account) and they merge without duplicates.
- Always use **full exports**, not date-range increments — increments miss edits and deletions.

## Step 3 — Generate the people CSV

```bash
node exportPeopleLite.js                 # only when exactly one account is ingested
node exportPeopleLite.js <account_id>    # pick one when several are ingested
```

Writes **`telegram_people_lite_<account_id>.csv`** with columns:

| column | meaning |
|---|---|
| `user_id` | Telegram user id (stable key) |
| `name` | display name |
| `username` | @handle — see below, often empty |
| `messages` | their messages across all chats this account is in |
| `groups` | ` \| `-separated names of the group-type chats they posted in |

Your own row is excluded. Bots and "Deleted Account" rows are included — filter them if needed.
Re-run Step 3 any time after new ingests to refresh the CSV.

## What the 67-line script actually does

Safe to run: it issues **only SELECT queries** (the archive is never modified), makes **no network
calls and no Telegram login**, and writes **exactly one file** — its own output CSV. Message text
is never read; only sender ids, chat ids, names and counts. It runs in seconds.

**Block 1 — pick the account (lines 8–13).** Opens `telegram_archive.db` and lists the ingested
accounts. Uses the id you passed, or the only account if there's just one. An unknown id stops
with an error listing what's available — nothing is written.

**Block 2 — one SQL query builds the whole table (lines 17–38).** Three layers:
- `chats` — which chats belong to this account (from the provenance tables ingest created);
- `posts` — counts messages per person per chat. Sender ids are stored as `user<id>`; the prefix
  is stripped, and channel-signed posts (`channel…`) are excluded;
- the final `SELECT` — one row per person: display name, total messages (`SUM`), and the names of
  the group-type chats they posted in, joined with ` | ` (`GROUP_CONCAT`). Your own id is excluded
  in the `WHERE`; rows are sorted by message count. All counting happens inside SQLite.

**Block 3 — fill in handles, best source first (lines 40–60).** A lookup map where the first
match per person wins: (1) handle→id links the exports themselves observed, most frequent first;
(2) `usernames_inferred.json` if present; (3) the two `merged_people.csv` snapshots if present —
a single regex pulls id + handle from each row. Missing files are skipped, not errors.

**Block 4 — write the CSV (lines 62–67).** A small escaper quotes any field containing a comma,
quote or newline (standard CSV rules — opens cleanly in Excel/Numbers/pandas), writes the header
plus one line per person, and prints a one-line summary. **This write is the script's only side
effect.** It does no deduplication and no new inference — it only reads what ingest recorded.

## Why is the username column mostly empty?

**Telegram exports do not include @usernames.** Out of the box that column is nearly empty —
that's normal. The script fills it, best source first, from whatever is available:

1. direct handle→id links observed in the exports (rare),
2. `usernames_inferred.json` — offline name-token inference (produced by `inferUsernames.js`,
   picked up automatically if present),
3. older `merged_people.csv` snapshots, if present.

Near-complete handle coverage requires a **live Telegram login** (`addUsernames.js`, needs your
`api_id`/`api_hash` from my.telegram.org). That's optional and separate from this flow.

## Optional extras in this repo

- **`inferUsernames.js`** — offline inference from @handles mentioned in message text. Writes
  `usernames_inferred.json` (picked up automatically by Step 3) plus
  `username_candidates_review.csv` for ambiguous cases it refuses to assert. No network.
  Add your own known `[user_id, username]` pairs to its `GROUND_TRUTH` array to measure precision.
- **`addUsernames.js`** — live-login resolver for near-complete handle coverage. Run
  `npm install` once first. Credentials come from env vars or interactive prompts only
  (`TG_API_ID`, `TG_API_HASH`, `TG_PHONE`, `TG_CODE`, `TG_PASSWORD`); nothing is embedded.
  Without `TG_PROXY=socks5://host:port` it tries a direct connection only. Optionally pin the
  account with `TG_ACCOUNT_ID` / `TG_ACCOUNT_USERNAME`; otherwise it adopts whichever account
  logs in. Give each account its own `TG_PROFILE` so session files never collide.
  ⚠️ The session file it saves grants full account access — keep it private, never commit it.
- **`exportFromJson.js`** — legacy list exporter (people/groups TXT+CSV straight from
  `result.json`, no database). Also serves as the helper library for `addUsernames.js`.

## Gotchas

- The `ExperimentalWarning: SQLite` line on startup is harmless.
- A few real group names contain `|` themselves. The CSV is correctly quoted for
  Excel/Numbers/pandas — but don't naive-`split(' | ')` the groups column in code.
- Message counts include everything visible in the account's chats, including messages that
  arrived via another account's export of a shared group.
