// Streaming reader for Telegram Desktop JSON exports.
//
// Node caps strings at ~512 MB (buffer.constants.MAX_STRING_LENGTH), so a 1 GB export
// cannot be JSON.parse'd at all. JSON escapes newlines inside string values, so every
// literal newline in the file is structural and string state always begins and ends
// false within a single line. That makes line-oriented scanning safe without a full
// JSON tokenizer.
//
// Two layouts occur in the wild and they indent differently:
//   Telegram Lite — one space per level:  ' "chats": {'  '  "list": ['  '   {'
//   Telegram.app  — top level at column 0: '"chats": {'  '"list": ['    '{'
// so chat objects are located by DEPTH, never by leading whitespace. Depth is also what
// separates a chat's '{' from a message's '{' — Telegram.app writes both at column 0.
const fs = require('fs');
const { StringDecoder } = require('string_decoder');

const MAX_CHAT_BYTES = 400 * 1024 * 1024;

// root { -> "chats" { -> "list" [ -> chat {
const CHAT_DEPTH = 4;

function* streamLines(fd, chunkSize = 16 * 1024 * 1024) {
  const buffer = Buffer.allocUnsafe(chunkSize);
  // StringDecoder, not Buffer.toString: a chunk boundary can split a multi-byte
  // character, and these exports are full of Cyrillic, CJK and emoji.
  const decoder = new StringDecoder('utf8');
  let leftover = '';
  let position = 0;
  for (;;) {
    const bytesRead = fs.readSync(fd, buffer, 0, chunkSize, position);
    if (bytesRead <= 0) break;
    position += bytesRead;
    const text = leftover + decoder.write(buffer.subarray(0, bytesRead));
    let start = 0;
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) === 10) {
        yield text.slice(start, i);
        start = i + 1;
      }
    }
    leftover = start > 0 ? text.slice(start) : text;
  }
  const tail = leftover + decoder.end();
  if (tail) yield tail;
}

// Matches the key on any line opening with "key": , at any indentation and with or
// without a space before the colon — Telegram Lite writes `"key":` for structural keys
// while Telegram.app writes `"key" :` for message fields.
const LINE_KEY = /^\s*"([A-Za-z_][A-Za-z0-9_]*)"\s*:/;

// Yields { chat, status } for every entry of chats.list and left_chats.list.
function* streamChatEntries(sourcePath, options = {}) {
  const fd = fs.openSync(sourcePath, 'r');
  try {
    const onChat = options.onChat;
    let depth = 0;
    // keyStack[d] holds the key whose value opened the container now at depth d, so a
    // depth-4 '{' is only a chat when it sits inside chats.list or left_chats.list —
    // contacts.list and frequent_contacts.list open at the same depth and must be skipped.
    const keyStack = [];
    let block = null;
    let blockBytes = 0;
    let blockOwner = null;
    let yielded = 0;

    for (const raw of streamLines(fd)) {
      const keyMatch = LINE_KEY.exec(raw);
      const lineKey = keyMatch ? keyMatch[1] : null;
      let keyClaimed = false;
      let opened = false;
      let closed = false;
      let inString = false;
      let escaped = false;

      for (let i = 0; i < raw.length; i++) {
        const c = raw[i];
        if (inString) {
          if (escaped) escaped = false;
          else if (c === '\\') escaped = true;
          else if (c === '"') inString = false;
          continue;
        }
        if (c === '"') { inString = true; continue; }
        if (c === '{' || c === '[') {
          depth++;
          if (lineKey !== null && !keyClaimed) { keyStack[depth] = lineKey; keyClaimed = true; }
          else keyStack[depth] = null;
          if (depth === CHAT_DEPTH && block === null && keyStack[3] === 'list' &&
              (keyStack[2] === 'chats' || keyStack[2] === 'left_chats')) {
            opened = true;
            blockOwner = keyStack[2];
          }
          continue;
        }
        if (c === '}' || c === ']') {
          if (depth === CHAT_DEPTH && block !== null) closed = true;
          keyStack[depth] = null;
          depth--;
        }
      }

      if (opened) {
        block = [raw];
        blockBytes = raw.length + 1;
      } else if (block !== null) {
        blockBytes += raw.length + 1;
        if (blockBytes > MAX_CHAT_BYTES) {
          throw new Error('A single chat object in ' + sourcePath + ' exceeds ' +
            Math.round(MAX_CHAT_BYTES / 1048576) + ' MB and cannot be parsed in one piece.');
        }
        block.push(raw);
      }

      if (closed) {
        // The closing line is '}' or '},'; strip the array separator before parsing. A
        // chat written on one line also lands here, so strip rather than assume a layout.
        const chat = JSON.parse(block.join('\n').replace(/,\s*$/, ''));
        yielded++;
        if (onChat) onChat(blockBytes, chat);
        yield { chat, status: blockOwner === 'left_chats' ? 'left' : 'active' };
        block = null;
        blockBytes = 0;
        blockOwner = null;
      }
    }

    if (block) {
      throw new Error('Truncated export: ' + sourcePath +
        ' ends inside an unterminated chat object (' + Math.round(blockBytes / 1048576) + ' MB read so far).');
    }
    if (!yielded) {
      throw new Error('No chats found while streaming ' + sourcePath +
        '. Expected Telegram Desktop JSON containing a chats.list array.');
    }
  } finally {
    fs.closeSync(fd);
  }
}

// Telegram.app (Telegram Desktop) and Telegram Lite emit different JSON, and — far more
// consequentially — different chat-id encodings. Telegram.app leaks Desktop's internal
// PeerId, which ORs a type marker into the high bits; Telegram Lite writes the bare id.
// The layout is the cheap way to tell them apart and is visible in the first line after
// the opening brace: Telegram Lite indents every top-level key by one space, Telegram.app
// starts it at column 0.
function detectExportDialect(sourcePath, headBytes = 4096) {
  const fd = fs.openSync(sourcePath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(size, headBytes));
    fs.readSync(fd, buffer, 0, buffer.length, 0);
    const lines = buffer.toString('utf8').split('\n');
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) continue;
      return line.startsWith('"') ? 'telegram-app' : 'telegram-lite';
    }
    throw new Error('Cannot detect export dialect in ' + sourcePath +
      ': no top-level key found in the first ' + headBytes + ' bytes.');
  } finally {
    fs.closeSync(fd);
  }
}

// personal_information sits near the top, so read a head slice rather than the whole file.
function readHeadMeta(sourcePath, headBytes = 1024 * 1024) {
  const fd = fs.openSync(sourcePath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, headBytes);
    const buffer = Buffer.allocUnsafe(length);
    fs.readSync(fd, buffer, 0, length, 0);
    const text = buffer.toString('utf8');
    const start = text.indexOf('"personal_information"');
    if (start < 0) return {};
    const brace = text.indexOf('{', start);
    if (brace < 0) return {};
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = brace; i < text.length; i++) {
      const c = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (c === '\\') escaped = true;
        else if (c === '"') inString = false;
        continue;
      }
      if (c === '"') inString = true;
      else if (c === '{') depth++;
      else if (c === '}') {
        depth--;
        if (depth === 0) {
          try {
            return JSON.parse(text.slice(brace, i + 1));
          } catch (error) {
            return {};
          }
        }
      }
    }
    return {};
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = { streamChatEntries, streamLines, readHeadMeta, detectExportDialect, MAX_CHAT_BYTES, CHAT_DEPTH };
