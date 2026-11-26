// Resolve current @username values by logging into your own Telegram account.
// The export may belong to someone else: Telegram user ids are global, but access hashes are not,
// so an id only resolves if your own account can see that user (a dialog, a shared group, or a contact).
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const input = require('input');
const { SocksClient } = require('socks');
const { Api, TelegramClient } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { returnBigInt, sleep } = require('telegram/Helpers');
const {
  DEFAULT_SOURCE, USERNAMES_FILE, readExport, readUsernames,
  buildRows, buildSenderIndex, writeOutputs,
} = require('./exportFromJson');

const BASE_DIR = path.dirname(USERNAMES_FILE);
const RESOLVED_CSV = path.join(BASE_DIR, 'telegram_contacts_resolved.csv');
const RESOLVED_JSON = path.join(BASE_DIR, 'telegram_contacts_resolved.json');
const TARGETS_CSV = path.join(BASE_DIR, 'username_lookup_targets.csv');

// Optional pin: without TG_ACCOUNT_ID the run adopts whichever account logs in.
const ACCOUNT_ID = String(process.env.TG_ACCOUNT_ID || '');
const ACCOUNT_USERNAME = String(process.env.TG_ACCOUNT_USERNAME || '').replace(/^@/, '').toLowerCase();
// One session file per account, so logging in a second account never overwrites the first.
const PROFILE = String(process.env.TG_PROFILE || ACCOUNT_ID || 'default').replace(/[^A-Za-z0-9_.-]/g, '_');
const SESSION_FILE = process.env.TG_SESSION_FILE || path.join(
  process.env.LOCALAPPDATA || path.join(os.homedir(), '.config'),
  'telegram-json-username-export',
  'session-' + PROFILE + '.txt'
);
const PARTICIPANT_LIMIT = Number(process.env.TG_PARTICIPANT_LIMIT || 1000);
const MAX_CHAT_SIZE = Number(process.env.TG_MAX_CHAT_SIZE || 5000);
const ENTITY_LOOKUP_LIMIT = Number(process.env.TG_ENTITY_LOOKUP_LIMIT || 150);
const PACE_MS = Number(process.env.TG_PACE_MS || 250);
const CHECKPOINT_EVERY = Number(process.env.TG_CHECKPOINT_EVERY || 10);

const TELEGRAM_DCS = [['149.154.175.50', 443], ['149.154.167.51', 443]];

const KNOWN_FLAGS = new Set(['--dry-run', '--people-only', '--skip-participants', '--refresh', '--help']);
const argv = process.argv.slice(2);
const flags = new Set(argv.filter(item => item.startsWith('--')));
const positional = argv.filter(item => !item.startsWith('--'));
const DRY_RUN = flags.has('--dry-run');
const PEOPLE_ONLY = flags.has('--people-only');
const SKIP_PARTICIPANTS = flags.has('--skip-participants');
const REFRESH = flags.has('--refresh');

const RESOLVED_HEADER = [
  'user_id', 'username', 'first_name', 'last_name', 'export_name', 'kind', 'status', 'resolved_via',
  'resolved_by', 'messages_in_export', 'chats_in_export', 'first_seen', 'last_seen', 'chat_last_message',
  'phone', 'bot', 'verified', 'resolved_at',
];
const TARGET_HEADER = [
  'user_id', 'export_name', 'kind', 'messages_in_export', 'chats_in_export',
  'first_seen', 'last_seen', 'chat_last_message',
];

let targets = new Map();
let actorLabel = ACCOUNT_ID;
const results = new Map();

async function credential(name, prompt, secret) {
  if (process.env[name]) return process.env[name].trim();
  if (!process.stdin.isTTY) {
    throw new Error('Need ' + name + ' but stdin is not a terminal. ' +
      'Set the ' + name + ' environment variable, or run this script interactively.');
  }
  return (secret ? await input.password(prompt) : await input.text(prompt)).trim();
}

function parseProxy(value) {
  if (!value) return null;
  const text = String(value).trim();
  if (!text) return null;
  const match = text.match(/^(?:(socks5h?|socks4|https?):\/\/)?(?:([^:@/]+):([^@/]*)@)?([^:/]+):(\d+)\/?$/);
  if (!match) {
    console.warn('Ignoring unreadable proxy value: ' + text + ' (expected socks5://host:port)');
    return null;
  }
  const scheme = (match[1] || 'socks5').toLowerCase();
  if (scheme.startsWith('http')) {
    console.warn('Ignoring HTTP proxy ' + text + ': gramjs only supports SOCKS proxies.');
    return null;
  }
  return {
    ip: match[4],
    port: Number(match[5]),
    socksType: scheme === 'socks4' ? 4 : 5,
    username: match[2] || undefined,
    password: match[3] || undefined,
    timeout: 15,
  };
}

function describeProxy(proxy) {
  return 'socks' + proxy.socksType + '://' + proxy.ip + ':' + proxy.port;
}

function tcpReachable(host, port, timeoutMs) {
  return new Promise(resolve => {
    const socket = net.connect({ host, port, timeout: timeoutMs });
    const finish = value => {
      socket.destroy();
      resolve(value);
    };
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

function socksReachesTelegram(proxy, timeoutMs) {
  return Promise.all(TELEGRAM_DCS.map(([host, port]) => new Promise(resolve => {
    SocksClient.createConnection({
      proxy: { host: proxy.ip, port: proxy.port, type: proxy.socksType },
      command: 'connect',
      destination: { host, port },
      timeout: timeoutMs,
    }, (error, info) => {
      if (info && info.socket) info.socket.destroy();
      resolve(!error);
    });
  }))).then(results => results.some(Boolean));
}

// Telegram is unreachable directly on blocked networks, and gramjs then hangs for minutes
// inside connectionRetries. Probe first so the failure is immediate and actionable.
async function resolveProxy() {
  const explicit = parseProxy(process.env.TG_PROXY || process.env.ALL_PROXY || process.env.all_proxy);
  if (explicit) {
    if (await socksReachesTelegram(explicit, 8000)) {
      console.log('Using proxy from environment: ' + describeProxy(explicit));
      return explicit;
    }
    console.warn('Configured proxy ' + describeProxy(explicit) + ' cannot reach Telegram; trying direct.');
  }
  for (const [host, port] of TELEGRAM_DCS) {
    if (await tcpReachable(host, port, 3000)) {
      console.log('Direct Telegram connection available (' + host + '); no proxy needed.');
      return null;
    }
  }
  throw new Error('Cannot reach Telegram. Set TG_PROXY=socks5://host:port to route through your proxy.');
}

function usage() {
  console.log('Usage: node addUsernames.js [path/to/result.json] [--dry-run] [--people-only] [--skip-participants] [--refresh]');
  console.log('  --dry-run            build the target id list from the JSON only, no Telegram connection');
  console.log('  --people-only        target the 1:1 chats from the export, skip group-message senders');
  console.log('  --skip-participants  do not enumerate group participants (fast, much lower coverage)');
  console.log('  --refresh            retry ids that resolved with no username');
  console.log('Env: TG_API_ID, TG_API_HASH, TG_PHONE, TG_CODE, TG_PASSWORD, TG_PROXY (socks5://host:port),');
  console.log('     TG_ACCOUNT_ID, TG_ACCOUNT_USERNAME, TG_PROFILE, TG_SESSION_FILE');
  console.log('Without TG_PROXY the script tries a direct connection only.');
  console.log('Multi-account: give each account its own TG_ACCOUNT_ID + TG_ACCOUNT_USERNAME + TG_PROFILE.');
  console.log('Sessions are stored per profile and results accumulate, so a second login adds to the first.');
}

function atomicWrite(file, contents) {
  const temporary = file + '.tmp';
  fs.writeFileSync(temporary, contents, 'utf8');
  fs.renameSync(temporary, file);
}

function csvEscape(value) {
  const text = String(value == null ? '' : value);
  return /["\r\n,;]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
}

function writeCsv(file, header, rows) {
  const body = [header, ...rows].map(row => row.map(csvEscape).join(',')).join('\n');
  atomicWrite(file, '\ufeff' + body + '\n');
}

function normalizeName(name) {
  return String(name || '').toLowerCase().replace(/[^0-9a-z\u0400-\u04ff\u4e00-\u9fff]+/g, ' ').trim();
}

function buildTargets(data) {
  const rows = buildRows(data);
  const built = new Map();
  for (const row of rows.people) {
    if (row.type === 'saved_messages') continue;
    built.set(row.id, {
      id: row.id, exportName: row.name, kind: row.type,
      messages: 0, chats: 0, firstSeen: '', lastSeen: '', chatLastMessage: row.date,
    });
  }
  if (!PEOPLE_ONLY) {
    for (const sender of buildSenderIndex(data)) {
      const existing = built.get(sender.id);
      if (existing) {
        existing.messages = sender.messages;
        existing.chats = sender.chats;
        existing.firstSeen = sender.firstSeen;
        existing.lastSeen = sender.lastSeen;
        continue;
      }
      built.set(sender.id, {
        id: sender.id, exportName: sender.name, kind: 'group_sender',
        messages: sender.messages, chats: sender.chats,
        firstSeen: sender.firstSeen, lastSeen: sender.lastSeen, chatLastMessage: '',
      });
    }
  }
  return { rows, targets: built };
}

function usernameOf(user) {
  const active = Array.isArray(user.usernames)
    ? user.usernames.find(item => item.active && item.username)
    : null;
  const value = String((active && active.username) || user.username || '').replace(/^@/, '').trim();
  return value ? '@' + value : '';
}

function recordUser(user, source) {
  if (!(user instanceof Api.User) || user instanceof Api.UserEmpty) return false;
  const id = String(user.id);
  if (!targets.has(id)) return false;
  const previous = results.get(id);
  const username = usernameOf(user);
  if (previous && previous.username && !username) return false;
  results.set(id, {
    id,
    username,
    firstName: String(user.firstName || ''),
    lastName: String(user.lastName || ''),
    phone: String(user.phone || ''),
    bot: !!user.bot,
    verified: !!user.verified,
    source: username || !previous ? source : previous.source,
    resolvedBy: username || !previous ? actorLabel : previous.resolvedBy,
    resolvedAt: new Date().toISOString().slice(0, 19).replace('T', ' '),
  });
  return true;
}

// Results persist across runs, so a second account augments the first instead of
// reporting its ids as not_found.
function loadPreviousResults() {
  if (!fs.existsSync(RESOLVED_JSON)) return 0;
  let saved;
  try {
    saved = JSON.parse(fs.readFileSync(RESOLVED_JSON, 'utf8'));
  } catch (error) {
    console.warn('Ignoring unreadable ' + path.basename(RESOLVED_JSON) + ': ' + error.message);
    return 0;
  }
  if (!Array.isArray(saved)) return 0;
  let loaded = 0;
  for (const record of saved) {
    const id = record && record.id != null ? String(record.id) : '';
    if (!id || !targets.has(id) || results.has(id)) continue;
    results.set(id, record);
    loaded++;
  }
  return loaded;
}

function statusOf(id) {
  const record = results.get(id);
  if (!record) return 'not_found';
  return record.username ? 'resolved' : 'no_username';
}

function remainingCount() {
  let count = 0;
  for (const id of targets.keys()) {
    if (statusOf(id) !== 'resolved') count++;
  }
  return count;
}

function unresolvedIds() {
  const ids = [];
  for (const id of targets.keys()) {
    if (statusOf(id) !== 'resolved') ids.push(id);
  }
  return ids;
}

function resolvedRows() {
  const rows = [];
  for (const target of targets.values()) {
    const record = results.get(target.id);
    rows.push([
      target.id,
      record ? record.username : '',
      record ? record.firstName : '',
      record ? record.lastName : '',
      target.exportName,
      target.kind,
      statusOf(target.id),
      record ? record.source : '',
      record ? record.resolvedBy : '',
      target.messages,
      target.chats,
      target.firstSeen,
      target.lastSeen,
      target.chatLastMessage,
      record ? record.phone : '',
      record && record.bot ? 'yes' : '',
      record && record.verified ? 'yes' : '',
      record ? record.resolvedAt : '',
    ]);
  }
  const rank = { resolved: 0, no_username: 1, not_found: 2 };
  rows.sort((a, b) => rank[a[6]] - rank[b[6]] || Number(b[9]) - Number(a[9]));
  return rows;
}

function checkpoint(usernames) {
  for (const [id, record] of results) {
    if (record.username) usernames[id] = record.username;
  }
  atomicWrite(USERNAMES_FILE, JSON.stringify(usernames, null, 2));
  atomicWrite(RESOLVED_JSON, JSON.stringify(Array.from(results.values()), null, 2));
  const rows = resolvedRows();
  writeCsv(RESOLVED_CSV, RESOLVED_HEADER, rows);
  return {
    resolved: rows.filter(row => row[6] === 'resolved').length,
    noUsername: rows.filter(row => row[6] === 'no_username').length,
    notFound: rows.filter(row => row[6] === 'not_found').length,
  };
}

async function main() {
  for (const flag of flags) {
    if (!KNOWN_FLAGS.has(flag)) throw new Error('Unknown flag: ' + flag);
  }
  if (flags.has('--help')) {
    usage();
    return;
  }

  const source = positional[0] ? path.resolve(positional[0]) : DEFAULT_SOURCE;
  const data = readExport(source);
  const built = buildTargets(data);
  targets = built.targets;
  const rows = built.rows;
  const usernames = readUsernames();
  const carried = loadPreviousResults();

  const owner = data.personal_information || {};
  const personalCount = Array.from(targets.values()).filter(item => item.kind !== 'group_sender').length;
  console.log('Export owner: ' + (owner.username || 'n/a') + ' (id ' + (owner.user_id || 'n/a') + ')');
  console.log('Targets: ' + targets.size + ' ids = ' + personalCount + ' personal chats + ' +
    (targets.size - personalCount) + ' group-only senders');
  console.log('Account pin: ' + (ACCOUNT_ID ? ACCOUNT_ID + ' (@' + (ACCOUNT_USERNAME || 'any') + ')' : '(none — adopts the login)') + ', profile "' + PROFILE + '"');
  console.log('Session file: ' + SESSION_FILE);
  if (carried) {
    console.log('Carried over ' + carried + ' result(s) from previous runs; ' +
      remainingCount() + ' still unresolved.');
  }

  if (DRY_RUN) {
    writeCsv(TARGETS_CSV, TARGET_HEADER,
      Array.from(targets.values(), target => [
        target.id, target.exportName, target.kind, target.messages,
        target.chats, target.firstSeen, target.lastSeen, target.chatLastMessage,
      ]));
    console.log('Dry run: no Telegram connection made. Targets written to ' + TARGETS_CSV);
    return;
  }

  const apiId = Number(await credential('TG_API_ID', 'Telegram api_id (my.telegram.org): '));
  const apiHash = await credential('TG_API_HASH', 'Telegram api_hash: ');
  if (!Number.isInteger(apiId) || apiId <= 0 || !apiHash) {
    throw new Error('Need a valid api_id and api_hash from my.telegram.org.');
  }

  const savedSession = fs.existsSync(SESSION_FILE)
    ? fs.readFileSync(SESSION_FILE, 'utf8').trim() : '';
  const proxy = await resolveProxy();
  const client = new TelegramClient(new StringSession(savedSession), apiId, apiHash, {
    connectionRetries: 5,
    floodSleepThreshold: 120,
    proxy: proxy || undefined,
  });

  try {
    await client.start({
      phoneNumber: () => credential('TG_PHONE', 'Phone number with country code: '),
      phoneCode: () => credential('TG_CODE', 'Login code from Telegram: '),
      password: () => credential('TG_PASSWORD', 'Two-step verification password (if enabled): ', true),
      onError: error => {
        const code = String(error.errorMessage || error.message || '');
        console.error('Login error:', code);
        // gramjs loops forever unless onError returns truthy, so only typo-class errors may retry.
        const retryable = ['PHONE_CODE_INVALID', 'PHONE_CODE_EXPIRED', 'PHONE_NUMBER_INVALID', 'PASSWORD_HASH_INVALID'];
        const shouldStop = !retryable.some(item => code.includes(item));
        if (shouldStop) console.error('Treating as fatal; aborting login.');
        return shouldStop;
      },
    });

    const me = await client.getMe();
    const meUsername = String(me.username || '').replace(/^@/, '').toLowerCase();
    if (ACCOUNT_ID && String(me.id) !== ACCOUNT_ID) {
      throw new Error('Logged in as ' + me.id + ' (@' + (meUsername || 'none') + ') but this run is pinned to ' +
        ACCOUNT_ID + ' (@' + (ACCOUNT_USERNAME || 'any') + '). Override with TG_ACCOUNT_ID / TG_ACCOUNT_USERNAME.');
    }
    console.log('Logged in as ' + me.id + ' (@' + (meUsername || 'none') + ')');
    actorLabel = meUsername ? '@' + meUsername : String(me.id);
    if (owner.user_id && String(me.id) !== String(owner.user_id)) {
      console.log('Cross-account enrichment: only ids visible from your own account can be resolved.');
    }

    fs.mkdirSync(path.dirname(SESSION_FILE), { recursive: true });
    fs.writeFileSync(SESSION_FILE, client.session.save(), { encoding: 'utf8', mode: 0o600 });

    const groupDialogs = [];
    for (const archived of [false, true]) {
      let seen = 0;
      for await (const dialog of client.iterDialogs({ archived })) {
        seen++;
        const entity = dialog.entity;
        if (entity instanceof Api.User) {
          recordUser(entity, archived ? 'dialog_archived' : 'dialog');
        } else if (entity && (dialog.isGroup || dialog.isChannel)) {
          groupDialogs.push({ entity, name: String(dialog.name || dialog.title || '') });
        }
        if (remainingCount() === 0) break;
      }
      console.log('Dialogs (' + (archived ? 'archived' : 'active') + '): scanned ' + seen +
        '; resolved ' + results.size + '/' + targets.size);
      checkpoint(usernames);
      if (remainingCount() === 0) break;
    }

    if (!SKIP_PARTICIPANTS && remainingCount() > 0 && groupDialogs.length) {
      const exportNames = new Set(rows.groups.map(group => normalizeName(group.name)));
      groupDialogs.sort((a, b) => {
        const priority = item => (exportNames.has(normalizeName(item.name)) ? 0 : 1);
        return priority(a) - priority(b) ||
          Number(a.entity.participantsCount || 0) - Number(b.entity.participantsCount || 0);
      });
      let processed = 0;
      let oversized = 0;
      let failed = 0;
      for (const group of groupDialogs) {
        if (remainingCount() === 0) break;
        if (Number(group.entity.participantsCount || 0) > MAX_CHAT_SIZE) {
          oversized++;
          continue;
        }
        try {
          const participants = await client.getParticipants(group.entity, { limit: PARTICIPANT_LIMIT });
          for (const participant of participants) recordUser(participant, 'participants');
          processed++;
        } catch (error) {
          failed++;
          console.error('Participants failed for "' + group.name + '": ' + error.message);
        }
        if (processed && processed % CHECKPOINT_EVERY === 0) {
          const counts = checkpoint(usernames);
          console.log('Checkpoint after ' + processed + ' groups: resolved ' + counts.resolved +
            ', no username ' + counts.noUsername + ', not found ' + counts.notFound);
        }
        await sleep(PACE_MS);
      }
      console.log('Groups scanned: ' + processed + '; skipped as too large: ' + oversized + '; failed: ' + failed);
      checkpoint(usernames);
    }

    if (remainingCount() > 0) {
      const ids = unresolvedIds()
        .filter(id => REFRESH || !results.has(id))
        .slice(0, ENTITY_LOOKUP_LIMIT);
      let found = 0;
      for (const id of ids) {
        try {
          if (recordUser(await client.getEntity(returnBigInt(id)), 'get_entity')) found++;
        } catch (error) {
          // Expected: users.getUsers with access_hash 0 only resolves your own contacts.
        }
        await sleep(80);
      }
      console.log('Direct id lookup: ' + found + ' resolved of ' + ids.length + ' attempted');
    }

    const counts = checkpoint(usernames);
    const written = writeOutputs(rows, usernames);
    console.log('');
    console.log('Resolved usernames: ' + counts.resolved + ' of ' + targets.size);
    console.log('Seen but no username set: ' + counts.noUsername);
    console.log('Not visible from your account: ' + counts.notFound);
    console.log('People list rows carrying a username: ' + written.withUsername + ' of ' + written.people);
    console.log('Wrote: ' + path.basename(USERNAMES_FILE) + ', telegram_contacts_resolved.csv, ' +
      'telegram_people.txt/.csv, telegram_groups.txt/.csv');
    console.log('Session stored locally (full account access, keep it private): ' + SESSION_FILE);
  } finally {
    await client.disconnect();
  }
}

main().catch(error => {
  console.error('Error:', error.message);
  process.exitCode = 1;
});
