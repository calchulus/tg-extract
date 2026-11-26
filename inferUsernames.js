// Offline @username inference for the merged archive.
//
// Telegram Desktop exports contain no username field, so the only offline evidence is
// @handles that leak into message text. Those handles carry no user id, so every match
// here is inferred and is written to usernames_inferred.json — never to the authoritative
// usernames_by_id.json, which only a live Telegram lookup may write.
//
// Delimiter handling is the crux. A handle may separate words with '_', with camelCase,
// or not at all, and word ORDER may or may not follow the display name:
//   @john_smith, @JohnSmith, @SmithJohn, @smithjohn
// can all plausibly be "John | Smith". Tokenizing on '_' alone misses the camel
// forms entirely; treating tokens as an unordered set confuses @smith_john with
// @john_smith. So order is scored, not required, and single-token matches are guarded.
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const BASE_DIR = __dirname;
const DB_FILE = process.env.TG_ARCHIVE_DB || path.join(BASE_DIR, 'telegram_archive.db');
const INFERRED_FILE = path.join(BASE_DIR, 'usernames_inferred.json');
const REVIEW_CSV = path.join(BASE_DIR, 'username_candidates_review.csv');

// Handles you know for certain, used to report precision rather than assert it.
// Add your own [user_id, username] pairs here; empty means nothing is asserted.
const GROUND_TRUTH = [];

// B_dominant thresholds: a unique handle must be mentioned often enough to not be noise,
// and often enough relative to rival candidates to be a clear winner.
const DOMINANT_MIN_OCCURRENCES = 5;
const DOMINANT_RATIO = 3;
// Below this many mentions a name match alone is not enough to assert anything.
const MIN_OCCURRENCES = 3;
// A handle this short carries too little signal to assert on name similarity alone
// (@team, @info, @news). It can still win via an exact mention_name link.
const MIN_ASSERT_LENGTH = 6;

const STRENGTH = { B_ordered: 4, B_concat: 3, B_set: 2, B_single: 1 };

// Split on non-alphanumerics AND on lower/digit -> upper boundaries.
function tokenSequence(text) {
  return String(text || '')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .flatMap(part => part.split(/(?<=[a-z0-9])(?=[A-Z])/))
    .map(token => token.toLowerCase())
    .filter(token => token.length > 1);
}

function flatten(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function isContiguousSubsequence(needle, haystack) {
  if (!needle.length || needle.length > haystack.length) return false;
  for (let i = 0; i + needle.length <= haystack.length; i++) {
    let ok = true;
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) { ok = false; break; }
    }
    if (ok) return true;
  }
  return false;
}

function csvEscape(value) {
  const text = String(value == null ? '' : value);
  return /["\r\n,;]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
}

function aliasesOf(person) {
  const names = [person.name];
  try {
    for (const entry of JSON.parse(person.name_history || '[]')) {
      if (entry && entry.name) names.push(entry.name);
    }
  } catch (error) {
    // name_history is best-effort; a malformed entry must not abort inference
  }
  const union = new Set();
  for (const name of names) for (const token of tokenSequence(name)) union.add(token);
  return union;
}

function loadHandles(db) {
  const rows = db.prepare(`SELECT handle, MAX(display_handle) AS display_handle,
      SUM(occurrences) AS occurrences, MAX(user_id) AS user_id
    FROM handle_source GROUP BY handle`).all();
  return rows.map(r => {
    const display = r.display_handle || r.handle;
    return {
      handle: r.handle,
      display,
      occurrences: Number(r.occurrences || 0),
      userId: r.user_id ? String(r.user_id) : null,
      seq: tokenSequence(display),
      flat: flatten(display),
    };
  });
}

// Classify how strongly a handle matches one person's name.
function classify(handle, orderedNameSeq, nameTokenSet) {
  const seq = handle.seq;
  if (!seq.length) return null;
  const setMatch = seq.every(token => nameTokenSet.has(token));
  const concatMatch = handle.flat.length >= MIN_ASSERT_LENGTH &&
    (handle.flat === orderedNameSeq.join('') ||
     handle.flat === orderedNameSeq.slice().reverse().join(''));

  if (seq.length >= 2) {
    if (isContiguousSubsequence(seq, orderedNameSeq)) return 'B_ordered';
    if (concatMatch) return 'B_concat';
    if (setMatch) return 'B_set';
    return null;
  }
  // Single token: only the strict concatenation form, or a long distinctive token.
  if (concatMatch) return 'B_concat';
  if (setMatch && handle.flat.length >= MIN_ASSERT_LENGTH) return 'B_single';
  return null;
}

function infer(db) {
  const handles = loadHandles(db);
  const people = db.prepare('SELECT user_id, name, name_history, message_count FROM person').all();

  const results = new Map();
  const review = [];

  // Tier A — exact, from mention_name entities that carried a user_id.
  const personById = new Map(people.map(p => [String(p.user_id), p]));
  for (const handle of handles) {
    if (!handle.userId) continue;
    const person = personById.get(handle.userId);
    results.set(handle.userId, {
      username: '@' + handle.display,
      confidence: 'A_exact',
      evidence: 'a mention_name entity linked this exact handle to this user_id',
      occurrences: handle.occurrences,
      name: person ? person.name : '',
    });
  }

  const orderedSeq = new Map(people.map(p => [String(p.user_id), tokenSequence(p.name)]));
  const tokenSet = new Map(people.map(p => [String(p.user_id), aliasesOf(p)]));

  const tokenIndex = new Map();
  for (const [userId, tokens] of tokenSet) {
    for (const token of tokens) {
      if (!tokenIndex.has(token)) tokenIndex.set(token, new Set());
      tokenIndex.get(token).add(userId);
    }
  }

  const candidatesByPerson = new Map();
  const peopleByHandle = new Map();
  for (const handle of handles) {
    const tokens = new Set(handle.seq);
    if (!tokens.size) continue;
    let matches = null;
    for (const token of tokens) {
      const holders = tokenIndex.get(token);
      if (!holders || !holders.size) { matches = null; break; }
      if (matches === null) matches = new Set(holders);
      else for (const userId of Array.from(matches)) if (!holders.has(userId)) matches.delete(userId);
      if (!matches || !matches.size) { matches = null; break; }
    }
    if (!matches) continue;
    for (const userId of matches) {
      const strength = classify(handle, orderedSeq.get(userId) || [], tokenSet.get(userId) || new Set());
      if (!strength) continue;
      if (!candidatesByPerson.has(userId)) candidatesByPerson.set(userId, []);
      candidatesByPerson.get(userId).push({ handle, strength });
      if (!peopleByHandle.has(handle.handle)) peopleByHandle.set(handle.handle, []);
      peopleByHandle.get(handle.handle).push(userId);
    }
  }

  for (const [userId, candidates] of candidatesByPerson) {
    if (results.has(userId)) continue;
    const person = personById.get(userId);
    const unique = candidates.filter(c => (peopleByHandle.get(c.handle.handle) || []).length === 1);
    // Mention volume is far stronger evidence than word order: a handle mentioned
    // thousands of times must beat a rival mentioned once even though only the latter
    // matches the display-name order. Structure is only a tiebreak.
    unique.sort((a, b) => b.handle.occurrences - a.handle.occurrences ||
      STRENGTH[b.strength] - STRENGTH[a.strength]);

    const best = unique[0];
    const runnerUp = unique.length > 1 ? unique[1].handle.occurrences : 0;
    let why = null;
    if (!best) why = 'every candidate handle also matches other people';
    else if (best.handle.occurrences < MIN_OCCURRENCES) {
      why = 'best unique handle @' + best.handle.display + ' mentioned only ' +
        best.handle.occurrences + 'x (needs ' + MIN_OCCURRENCES + ')';
    } else if (unique.length > 1 && best.handle.occurrences < runnerUp * DOMINANT_RATIO) {
      why = 'top handle @' + best.handle.display + ' (' + best.handle.occurrences +
        'x) not ' + DOMINANT_RATIO + 'x the next candidate (' + runnerUp + 'x)';
    }

    if (!why) {
      results.set(userId, {
        username: '@' + best.handle.display,
        confidence: best.strength,
        evidence: 'tokens [' + best.handle.seq.join(',') + '] match this name uniquely; ' +
          best.handle.occurrences + ' mention(s)' +
          (unique.length > 1 ? ' vs ' + runnerUp + ' for the next candidate' : ''),
        occurrences: best.handle.occurrences,
        name: person ? person.name : '',
      });
      continue;
    }

    const ranked = candidates.sort((a, b) => STRENGTH[b.strength] - STRENGTH[a.strength] ||
      b.handle.occurrences - a.handle.occurrences);
    review.push([
      userId,
      person ? person.name : '',
      person ? person.message_count : 0,
      ranked.map(c => '@' + c.handle.display).join(' | '),
      ranked.map(c => c.handle.occurrences).join(' | '),
      ranked.map(c => c.strength).join(' | '),
      why,
    ]);
  }

  return { results, review, handleCount: handles.length, personCount: people.length };
}

function validate(results) {
  console.log('Ground-truth validation (the only handles known for certain):');
  let correct = 0;
  let asserted = 0;
  for (const [userId, expected] of GROUND_TRUTH) {
    const got = results.get(userId);
    const value = got ? got.username.replace(/^@/, '').toLowerCase() : null;
    if (value) asserted++;
    const ok = value === expected;
    if (ok) correct++;
    console.log('  ' + userId.padEnd(12) + ' true=@' + expected.padEnd(20) +
      ' inferred=' + (got ? got.username + ' (' + got.confidence + ')' : '(none)').padEnd(34) +
      (ok ? 'CORRECT' : value ? 'WRONG' : 'withheld'));
  }
  console.log('  asserted ' + asserted + '/' + GROUND_TRUTH.length + ', correct ' + correct + '/' + asserted +
    (asserted ? '' : ' — nothing asserted, so no false positives'));
  return { correct, asserted };
}

function main() {
  if (!fs.existsSync(DB_FILE)) throw new Error('Archive not found: ' + DB_FILE + ' — run mergeArchives.js ingest first.');
  const db = new DatabaseSync(DB_FILE);
  let outcome;
  try {
    outcome = infer(db);
  } finally {
    db.close();
  }

  const byTier = {};
  for (const record of outcome.results.values()) {
    byTier[record.confidence] = (byTier[record.confidence] || 0) + 1;
  }

  const payload = {};
  for (const [userId, record] of outcome.results) {
    payload[userId] = {
      username: record.username,
      confidence: record.confidence,
      evidence: record.evidence,
      occurrences: record.occurrences,
      name: record.name,
    };
  }
  fs.writeFileSync(INFERRED_FILE, JSON.stringify(payload, null, 2), 'utf8');

  const header = ['user_id', 'name', 'messages', 'candidate_handles', 'handle_occurrences', 'strength', 'why_ambiguous'];
  const body = [header, ...outcome.review].map(row => row.map(csvEscape).join(',')).join('\r\n');
  fs.writeFileSync(REVIEW_CSV, '\ufeff' + body + '\r\n', 'utf8');

  console.log('Handles harvested: ' + outcome.handleCount + ' | people in archive: ' + outcome.personCount);
  const order = ['A_exact', 'B_ordered', 'B_concat', 'B_set', 'B_single', 'B_dominant'];
  for (const tier of order) if (byTier[tier]) console.log('  ' + tier.padEnd(14) + byTier[tier]);
  for (const tier of Object.keys(byTier).sort()) if (!order.includes(tier)) console.log('  ' + tier.padEnd(14) + byTier[tier]);
  console.log('  ' + 'C_ambiguous'.padEnd(14) + outcome.review.length + '  (review file only, never asserted)');
  console.log('');
  validate(outcome.results);
  console.log('');
  console.log('Wrote ' + path.basename(INFERRED_FILE) + ' (' + Object.keys(payload).length + ' ids) and ' +
    path.basename(REVIEW_CSV) + ' (' + outcome.review.length + ' rows)');
  console.log('These are INFERRED. Only a live Telegram lookup writes usernames_by_id.json.');
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error('Error:', error.message);
    process.exitCode = 1;
  }
}

module.exports = { infer, tokenSequence, classify, GROUND_TRUTH };
