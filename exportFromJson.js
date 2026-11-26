// List exports from Telegram Desktop JSON without connecting to Telegram.
const fs = require('fs');
const path = require('path');

const BASE_DIR = __dirname;
const DEFAULT_SOURCE = path.join(BASE_DIR, 'data to export from', 'result.json');
const USERNAMES_FILE = path.join(BASE_DIR, 'usernames_by_id.json');

function readExport(source = DEFAULT_SOURCE) {
  if (!fs.existsSync(source)) {
    throw new Error('JSON export not found: ' + source);
  }
  const data = JSON.parse(fs.readFileSync(source, 'utf8'));
  if (!data.chats || !Array.isArray(data.chats.list)) {
    throw new Error('No chats.list in this file. Need a full Telegram Desktop export in JSON format.');
  }
  return data;
}

function readUsernames() {
  if (!fs.existsSync(USERNAMES_FILE)) return {};
  const saved = JSON.parse(fs.readFileSync(USERNAMES_FILE, 'utf8'));
  if (!saved || Array.isArray(saved) || typeof saved !== 'object') {
    throw new Error('Bad format in ' + USERNAMES_FILE);
  }
  return saved;
}

function clean(value) {
  return String(value == null ? '' : value).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function lastMessage(messages) {
  let latest = null;
  let lastTime = -1;
  for (const message of messages || []) {
    const unixTime = Number(message.date_unixtime);
    const time = Number.isFinite(unixTime) && unixTime > 0
      ? unixTime
      : Date.parse(message.date || '') / 1000;
    if (Number.isFinite(time) && time > lastTime) {
      lastTime = time;
      latest = message;
    }
  }
  if (!latest) return { sortTime: 0, date: '—' };
  const date = clean(latest.date).replace('T', ' ');
  return {
    sortTime: lastTime,
    date: date || new Date(lastTime * 1000).toISOString().replace('T', ' ').slice(0, 19),
  };
}

function buildRows(data) {
  const people = [];
  const groups = [];
  const skipped = {};
  for (const chat of data.chats.list) {
    const type = String(chat.type || '');
    const id = String(chat.id);
    const last = lastMessage(chat.messages);
    const name = clean(chat.name) ||
      (type === 'saved_messages' ? 'Saved Messages' : 'User ID ' + id);
    const row = { id, type, name, date: last.date, sortTime: last.sortTime };
    if (type === 'personal_chat' || type === 'bot_chat' || type === 'saved_messages') {
      people.push(row);
    } else if (type.includes('group') || type.includes('channel')) {
      groups.push(row);
    } else {
      skipped[type || '<no type>'] = (skipped[type || '<no type>'] || 0) + 1;
    }
  }
  const compare = (a, b) => b.sortTime - a.sortTime || a.name.localeCompare(b.name, 'ru');
  people.sort(compare);
  groups.sort(compare);

  const chatStats = buildChatStats(data);
  const senderIndex = new Map(buildSenderIndex(data).map(item => [item.id, item]));
  for (const row of people) {
    const stats = chatStats.get(row.id);
    const sender = senderIndex.get(row.id);
    row.chatMessages = stats ? stats.messages : 0;
    row.chats = sender ? sender.chats : 0;
    row.messagesSent = sender ? sender.messages : 0;
    row.firstSeen = sender ? sender.firstSeen : '—';
    row.lastSeen = sender ? sender.lastSeen : '—';
  }
  for (const row of groups) {
    const stats = chatStats.get(row.id);
    row.messages = stats ? stats.messages : 0;
    row.participants = stats ? stats.participants : 0;
    row.firstSeen = stats ? stats.firstSeen : '—';
    row.lastSeen = stats ? stats.lastSeen : '—';
  }
  return { people, groups, skipped };
}

function formatUnix(time) {
  if (!Number.isFinite(time) || time <= 0) return '—';
  return new Date(time * 1000).toISOString().replace('T', ' ').slice(0, 19);
}

function messageTime(message) {
  const unixTime = Number(message.date_unixtime);
  if (Number.isFinite(unixTime) && unixTime > 0) return unixTime;
  const parsed = Date.parse(message.date || '') / 1000;
  return Number.isFinite(parsed) ? parsed : 0;
}

// Senders inside group chats: people absent from the personal-chat list.
function buildSenderIndex(data) {
  const senders = new Map();
  for (const chat of data.chats.list) {
    const chatName = clean(chat.name) || String(chat.type || '');
    for (const message of chat.messages || []) {
      const fromId = String(message.from_id || '');
      if (!fromId.startsWith('user')) continue;
      const id = fromId.slice(4);
      if (!/^\d+$/.test(id)) continue;
      let entry = senders.get(id);
      if (!entry) {
        entry = { id, name: '', messages: 0, firstTime: 0, lastTime: 0, chats: new Set() };
        senders.set(id, entry);
      }
      if (message.from) entry.name = clean(message.from);
      const time = messageTime(message);
      if (time > 0) {
        if (!entry.firstTime || time < entry.firstTime) entry.firstTime = time;
        if (time > entry.lastTime) entry.lastTime = time;
      }
      entry.messages++;
      entry.chats.add(chatName);
    }
  }
  const list = Array.from(senders.values(), entry => ({
    id: entry.id,
    name: entry.name,
    messages: entry.messages,
    chats: entry.chats.size,
    chatNames: Array.from(entry.chats),
    firstSeen: formatUnix(entry.firstTime),
    lastSeen: formatUnix(entry.lastTime),
  }));
  list.sort((a, b) => b.messages - a.messages || a.name.localeCompare(b.name, 'ru'));
  return list;
}

// Per-chat stats: message volume, participant count, date bounds.
function buildChatStats(data) {
  const stats = new Map();
  for (const chat of data.chats.list) {
    let messages = 0;
    let firstTime = 0;
    let lastTime = 0;
    const senders = new Set();
    for (const message of chat.messages || []) {
      messages++;
      const time = messageTime(message);
      if (time > 0) {
        if (!firstTime || time < firstTime) firstTime = time;
        if (time > lastTime) lastTime = time;
      }
      const fromId = String(message.from_id || '');
      if (fromId.startsWith('user')) senders.add(fromId.slice(4));
    }
    stats.set(String(chat.id), {
      messages,
      participants: senders.size,
      firstSeen: formatUnix(firstTime),
      lastSeen: formatUnix(lastTime),
    });
  }
  return stats;
}

function writeLines(filename, rows) {
  fs.writeFileSync(path.join(BASE_DIR, filename), rows.join('\n'), 'utf8');
}

function atomicWrite(filename, contents) {
  const target = path.join(BASE_DIR, filename);
  const temporary = target + '.tmp';
  fs.writeFileSync(temporary, contents, 'utf8');
  fs.renameSync(temporary, target);
}

function csvEscape(value) {
  const text = String(value == null ? '' : value);
  return /["\r\n,;]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
}

// BOM + CRLF so Excel opens UTF-8 correctly; these names include Cyrillic and CJK.
function writeCsv(filename, header, rows) {
  const body = [header, ...rows].map(row => row.map(csvEscape).join(',')).join('\r\n');
  atomicWrite(filename, '\ufeff' + body + '\r\n');
}

const PEOPLE_COLUMNS = ['id', 'name', 'type', 'username', 'chat_messages', 'chat_last_message',
  'chats', 'messages_sent', 'first_seen', 'last_seen'];
const GROUP_COLUMNS = ['id', 'name', 'type', 'messages', 'participants', 'first_message', 'last_message'];

function peopleRow(row, username) {
  return [row.id, row.name, row.type, username, row.chatMessages, row.date,
    row.chats, row.messagesSent, row.firstSeen, row.lastSeen];
}

function groupRow(row) {
  return [row.id, row.name, row.type, row.messages, row.participants, row.firstSeen, row.date];
}

function writeOutputs(rows, usernames = {}) {
  const usernameOf = row => (row.type === 'saved_messages' ? '' : clean(usernames[row.id]));
  const peopleLines = rows.people.map(row => row.name + ' - ' + row.date + ' - ' + (usernameOf(row) || '—'));
  const groupLines = rows.groups.map(row => row.name + ' - ' + row.date);
  const peopleTable = rows.people.map(row => peopleRow(row, usernameOf(row)));
  const groupTable = rows.groups.map(groupRow);

  writeLines('telegram_groups.txt', groupLines);
  writeLines('telegram_people.txt', peopleLines);
  writeCsv('telegram_groups.csv', GROUP_COLUMNS, groupTable);
  writeCsv('telegram_people.csv', PEOPLE_COLUMNS, peopleTable);

  return {
    people: peopleLines.length,
    groups: groupLines.length,
    withUsername: peopleTable.filter(row => row[3]).length,
  };
}

const ACCOUNT_GROUP_COLUMNS = ['id', 'name', 'type', 'messages', 'participants', 'first_message',
  'last_message', 'account_messages', 'account_first_message', 'account_last_message'];
const ACCOUNT_PEOPLE_COLUMNS = ['id', 'name', 'username', 'shared_chats', 'messages', 'first_seen', 'last_seen'];

function isGroupType(type) {
  const value = String(type || '');
  return value.includes('group') || value.includes('channel');
}

// Single-account slice: chats it posted in, and every person across those chats.
function buildAccountView(data, accountId) {
  const selfId = 'user' + accountId;
  const owned = new Map();
  for (const chat of data.chats.list) {
    let mine = 0;
    let firstTime = 0;
    let lastTime = 0;
    for (const message of chat.messages || []) {
      if (String(message.from_id || '') !== selfId) continue;
      mine++;
      const time = messageTime(message);
      if (time > 0) {
        if (!firstTime || time < firstTime) firstTime = time;
        if (time > lastTime) lastTime = time;
      }
    }
    if (mine) {
      owned.set(String(chat.id), {
        messages: mine,
        firstSeen: formatUnix(firstTime),
        lastSeen: formatUnix(lastTime),
      });
    }
  }

  const stats = buildChatStats(data);
  const groups = [];
  const people = new Map();
  for (const chat of data.chats.list) {
    const id = String(chat.id);
    const mine = owned.get(id);
    if (!mine) continue;
    if (isGroupType(chat.type)) {
      const chatStats = stats.get(id) || { messages: 0, participants: 0, firstSeen: '—', lastSeen: '—' };
      groups.push({
        id,
        name: clean(chat.name) || 'Untitled',
        type: String(chat.type || ''),
        messages: chatStats.messages,
        participants: chatStats.participants,
        firstSeen: chatStats.firstSeen,
        lastSeen: chatStats.lastSeen,
        accountMessages: mine.messages,
        accountFirstSeen: mine.firstSeen,
        accountLastSeen: mine.lastSeen,
      });
    }
    for (const message of chat.messages || []) {
      const fromId = String(message.from_id || '');
      if (!fromId.startsWith('user')) continue;
      const userId = fromId.slice(4);
      if (userId === String(accountId)) continue;
      let entry = people.get(userId);
      if (!entry) {
        entry = { id: userId, name: '', messages: 0, chats: new Set(), firstTime: 0, lastTime: 0 };
        people.set(userId, entry);
      }
      if (message.from) entry.name = clean(message.from);
      const time = messageTime(message);
      if (time > 0) {
        if (!entry.firstTime || time < entry.firstTime) entry.firstTime = time;
        if (time > entry.lastTime) entry.lastTime = time;
      }
      entry.messages++;
      entry.chats.add(id);
    }
  }

  groups.sort((a, b) => b.accountMessages - a.accountMessages || a.name.localeCompare(b.name, 'ru'));
  const peopleList = Array.from(people.values(), entry => ({
    id: entry.id,
    name: entry.name || ('User ID ' + entry.id),
    sharedChats: entry.chats.size,
    messages: entry.messages,
    firstSeen: formatUnix(entry.firstTime),
    lastSeen: formatUnix(entry.lastTime),
  }));
  peopleList.sort((a, b) => b.messages - a.messages || a.name.localeCompare(b.name, 'ru'));
  return { groups, people: peopleList, chatsTouched: owned.size };
}

function writeAccountOutputs(view, label, usernames = {}) {
  const groupTable = view.groups.map(row => [row.id, row.name, row.type, row.messages, row.participants,
    row.firstSeen, row.lastSeen, row.accountMessages, row.accountFirstSeen, row.accountLastSeen]);
  const peopleTable = view.people.map(row => [row.id, row.name, clean(usernames[row.id]),
    row.sharedChats, row.messages, row.firstSeen, row.lastSeen]);

  writeCsv('telegram_groups_' + label + '.csv', ACCOUNT_GROUP_COLUMNS, groupTable);
  writeCsv('telegram_people_' + label + '.csv', ACCOUNT_PEOPLE_COLUMNS, peopleTable);
  return { groups: groupTable.length, people: peopleTable.length };
}

function parseArgs(argv) {
  const options = {};
  const positional = [];
  for (const item of argv) {
    const match = /^--(account|label)=(.+)$/.exec(item);
    if (match) options[match[1]] = match[2];
    else if (item.startsWith('--')) throw new Error('Unknown flag: ' + item);
    else positional.push(item);
  }
  return { options, positional };
}

function main() {
  const { options, positional } = parseArgs(process.argv.slice(2));
  const source = positional[0] ? path.resolve(positional[0]) : DEFAULT_SOURCE;
  const data = readExport(source);
  const usernames = readUsernames();
  const rows = buildRows(data);
  const counts = writeOutputs(rows, usernames);
  console.log('Wrote TXT and CSV in: ' + BASE_DIR);
  console.log('People and Saved Messages: ' + counts.people +
    '; groups and channels: ' + counts.groups +
    '; with username: ' + counts.withUsername);
  if (Object.keys(rows.skipped).length) {
    console.warn('Skipped unknown chat types:', rows.skipped);
  }

  if (options.account) {
    const accountId = String(options.account).replace(/\D/g, '');
    if (!accountId) throw new Error('--account needs a numeric Telegram user id, e.g. --account=123456789');
    const label = String(options.label || 'account-' + accountId).replace(/[^A-Za-z0-9_.-]/g, '_');
    const view = buildAccountView(data, accountId);
    if (!view.chatsTouched) {
      throw new Error('Account ' + accountId + ' sent no messages in this export, so there is nothing to slice.');
    }
    const written = writeAccountOutputs(view, label, usernames);
    console.log('');
    console.log('Account ' + accountId + ' → label "' + label + '"');
    console.log('Chats it posted in: ' + view.chatsTouched + ' (' + written.groups +
      ' group-type, ' + (view.chatsTouched - written.groups) + ' 1:1 or other)');
    console.log('Distinct other people across those chats: ' + written.people);
    console.log('Wrote telegram_groups_' + label + '.csv and telegram_people_' + label + '.csv');
  }
}

if (require.main === module) {
  try { main(); } catch (error) {
    console.error('Error:', error.message);
    process.exitCode = 1;
  }
}

module.exports = {
  DEFAULT_SOURCE, USERNAMES_FILE, readExport, readUsernames,
  buildRows, buildSenderIndex, buildChatStats, buildAccountView, writeOutputs,
};

