'use strict';
// Telegram link parsing for the cloner (port of AirSaver helpers/msg.py).
//
// Supported inputs
//   https://t.me/username                 -> whole public chat
//   https://t.me/username/123             -> single message
//   https://t.me/username/5/123           -> message 123 inside topic 5
//   https://t.me/c/1234567890/123         -> private channel/group message
//   https://t.me/c/1234567890/5/123       -> private forum topic message
//   https://t.me/c/1234567890             -> whole private chat
//   https://t.me/b/botusername/123        -> chat with a bot
//   @username, username, -1001234567890   -> whole chat
//   "<link> - <link>"                     -> inclusive range (same chat/topic)

const MAX_ID = 2147483646;

function toId(v, label) {
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_ID) throw new Error(`Invalid ${label || 'message ID'}: ${v}`);
  return n;
}

// Returns { chat, topic, msgId } where chat is a marked numeric id string
// (e.g. "-1001234567890") or a "@username" string. msgId is null for chat-only refs.
function parseRef(input) {
  let s = String(input || '').trim();
  if (!s) throw new Error('Empty link');
  s = s.split('?')[0].replace(/\/+$/, '');

  if (/^-?\d+$/.test(s)) return { chat: s, topic: null, msgId: null };
  if (/^@?[A-Za-z][A-Za-z0-9_]{3,}$/.test(s) && !/t\.me/i.test(s)) {
    return { chat: '@' + s.replace(/^@/, ''), topic: null, msgId: null };
  }

  const m = s.match(/^(?:https?:\/\/)?(?:www\.)?(?:t|telegram)\.(?:me|dog)\/(.+)$/i);
  if (!m) throw new Error(`Not a Telegram link: ${s}`);
  const p = m[1].split('/').filter(Boolean);
  const nums = (arr) => arr.every((x) => /^\d+$/.test(x));

  if (p[0] === 'c') {
    if (!/^\d+$/.test(p[1] || '')) throw new Error(`Could not parse link: ${s}`);
    const chat = '-100' + p[1];
    const rest = p.slice(2);
    if (!rest.length) return { chat, topic: null, msgId: null };
    if (rest.length > 2 || !nums(rest)) throw new Error(`Could not parse link: ${s}`);
    if (rest.length === 1) return { chat, topic: null, msgId: toId(rest[0]) };
    return { chat, topic: toId(rest[0], 'topic ID'), msgId: toId(rest[1]) };
  }

  const isBot = p[0] === 'b';
  const name = isBot ? p[1] : p[0];
  if (!/^[A-Za-z][A-Za-z0-9_]{3,}$/.test(name || '')) throw new Error(`Could not parse link: ${s}`);
  const rest = p.slice(isBot ? 2 : 1);
  const chat = '@' + name;
  if (!rest.length) return { chat, topic: null, msgId: null };
  if (rest.length > 2 || !nums(rest)) throw new Error(`Could not parse link: ${s}`);
  if (rest.length === 1) return { chat, topic: null, msgId: toId(rest[0]) };
  return { chat, topic: toId(rest[0], 'topic ID'), msgId: toId(rest[1]) };
}

// One playlist line -> { chat, topic, start, end } (start/end null = whole chat/topic)
// Accepts: "<link>", "<link> - <link>", "<link> - <endId>", "<link>/1001-1010"
function parseLine(line) {
  let txt = String(line).trim();
  // shorthand: t.me/chan/1001-1010 (no spaces) -> "t.me/chan/1001 - 1010"
  const short = txt.match(/^(.*\/\d+)\s*-\s*(\d+)$/);
  if (short && /t\.(me|dog)|telegram\./i.test(short[1])) txt = `${short[1]} - ${short[2]}`;
  const parts = txt.split(/\s+-\s+/);
  if (parts.length === 2) {
    const a = parseRef(parts[0]);
    if (a.msgId == null) throw new Error('Range must start with a message link');
    let b;
    if (/^\d+$/.test(parts[1].trim())) b = { chat: a.chat, topic: a.topic, msgId: toId(parts[1].trim()) };
    else b = parseRef(parts[1]);
    if (b.msgId == null) throw new Error('Both ends of a range must be message links');
    if (a.chat !== b.chat) throw new Error('Both links must be from the same chat');
    if ((a.topic || null) !== (b.topic || null)) throw new Error('Both links must be from the same topic');
    if (a.msgId > b.msgId) throw new Error('Start message must come before end message');
    return { chat: a.chat, topic: a.topic, start: a.msgId, end: b.msgId };
  }
  if (parts.length > 2) throw new Error(`Too many " - " separators: ${txt}`);
  const r = parseRef(txt);
  return { chat: r.chat, topic: r.topic, start: r.msgId, end: r.msgId };
}

// Multi-line playlist -> { items, errors }
function parsePlaylist(text) {
  const items = [];
  const errors = [];
  String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).forEach((line, i) => {
    try { items.push(parseLine(line)); } catch (e) { errors.push(`Line ${i + 1}: ${e.message}`); }
  });
  return { items, errors };
}

module.exports = { parseRef, parseLine, parsePlaylist, MAX_ID };
