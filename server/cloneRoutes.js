'use strict';
/*
 * AirGram Cloner v2
 *
 * Fast path (what makes it fast):
 *   - messages.forwardMessages with up to 100 ids per call, server-side: nothing is
 *     downloaded or uploaded, so speed is limited only by Telegram's API rate.
 *   - dropAuthor=true by default (clean copies, no "Forwarded from" header).
 *   - message lookup is pipelined: the next CLONE_PREFETCH chunks of 200 ids are being
 *     fetched while the current chunk is being forwarded.
 *   - automatic FLOOD_WAIT / SLOWMODE handling with adaptive pacing (no manual restarts).
 *   - jobs queue: several users clone in parallel (CLONE_MAX_JOBS), one job per user.
 *
 * Features: whole chat / id range / single link / playlist of many links, forum topics
 * (source and destination), type filters, resumable checkpoints, pause/resume/cancel,
 * live speed + ETA.
 *
 * Content protection ("restrict saving content") is respected: protected sources and
 * protected messages are never copied.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bigInt = require('big-integer');
const { Api, utils } = require('telegram');
const { generateRandomBigInt } = require('telegram/Helpers');
const { CustomFile } = require('telegram/client/uploads');
const { parseRef, parsePlaylist, parseLine, MAX_ID } = require('./cloneLinks');

const root = path.resolve(process.env.CLONE_DATA_DIR || 'clone-data');
const MAX_JOBS = Math.max(1, Number(process.env.CLONE_MAX_JOBS || 3));
const PER_USER = Math.max(1, Number(process.env.CLONE_PER_USER || 1));
const PREFETCH = Math.max(1, Number(process.env.CLONE_PREFETCH || 3));
const MAX_AUTO_WAIT = Number(process.env.CLONE_MAX_AUTO_WAIT || 300); // seconds
const REUPLOAD_PARALLEL = Math.max(1, Math.min(4, Math.floor(Number(process.env.CLONE_REUPLOAD_PARALLEL) || 3)));
const RECOVERY_RETRIES = Math.max(0, Math.min(3, Number(process.env.CLONE_RECOVERY_RETRIES ?? 2) || 0));
const FETCH = 200;   // ids per getMessages call
const FWD = 100;     // Telegram hard limit per forwardMessages call
const ALL_TYPES = ['photo', 'video', 'audio', 'pdf', 'document', 'text', 'other'];

const jobs = new Map();
const sessions = new Map(); // jobId -> session (runtime only, never persisted)
const active = new Set();
const payloadWindows = new WeakMap();
const pace = new Map();     // destination key -> { delay, ok }

const RESTRICTED = /CHAT_FORWARDS_RESTRICTED|protected content/i;
const MEDIA_ERR = /FILE_REFERENCE_EXPIRED|MEDIA_EMPTY|MEDIA_INVALID/;
const DEFINITE = /CHAT_WRITE_FORBIDDEN|CHAT_ADMIN_REQUIRED|USER_BANNED_IN_CHANNEL|PEER_ID_INVALID|MESSAGE_ID_INVALID|TOPIC_CLOSED|TOPIC_DELETED|CHANNEL_PRIVATE|CHAT_SEND_.*FORBIDDEN/;

const errorText = (e) => String(e?.errorMessage || e?.message || e);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function save(j) {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const p = path.join(root, j.id + '.json');
  fs.writeFileSync(p + '.tmp', JSON.stringify(j), { mode: 0o600 });
  fs.renameSync(p + '.tmp', p);
}

function load() {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  for (const f of fs.readdirSync(root).filter((f) => f.endsWith('.json'))) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(root, f), 'utf8'));
      if (!j.items) { // v1 checkpoint -> v2 shape
        j.items = [{ chat: j.source, topic: null, start: j.start, end: j.requestedEnd ?? null, last: j.end }];
        j.rangeIdx = 0; j.done = j.done || 0; j.failed = j.failed || 0; j.dropAuthor = true; j.destTopic = null;
      }
      if (j.status === 'running' || j.status === 'queued') {
        j.status = 'paused';
        j.recoverOnLogin = !j.inflight?.length;
        j.note = j.recoverOnLogin ? 'Waiting for authenticated reconnect to resume from checkpoint' : 'Delivery uncertain; review destination before retrying';
      }
      jobs.set(j.id, j);
    } catch (e) { console.error('Clone checkpoint unreadable', f); }
  }
}

function kind(m) {
  if (m.media?.photo) return 'photo';
  const d = m.media?.document;
  const mime = d?.mimeType || '';
  if (d) return mime.startsWith('video/') ? 'video' : mime.startsWith('audio/') ? 'audio' : mime === 'application/pdf' ? 'pdf' : 'document';
  return m.media && m.media.className !== 'MessageMediaWebPage' ? 'other' : 'text';
}

function inTopic(m, topic) {
  const r = m.replyTo;
  if (topic === 1) return !r || !r.forumTopic || r.replyToTopId === 1 || r.replyToMsgId === 1;
  return m.id === topic || r?.replyToTopId === topic || (r?.forumTopic && r?.replyToMsgId === topic);
}

function floodSeconds(e) {
  if (e && typeof e.seconds === 'number') return e.seconds;
  const m = /(?:FLOOD_WAIT|SLOWMODE_WAIT|FLOOD_PREMIUM_WAIT)_?(\d+)/.exec(errorText(e));
  return m ? Number(m[1]) : null;
}

// Sleep in short slices so pause/cancel stay responsive during long flood waits.
async function waitRunning(j, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end && j.status === 'running') await sleep(Math.min(500, end - Date.now()));
}

// Runs fn(); on FLOOD_WAIT sleeps and retries (a flood rejection means nothing was sent,
// so retrying is safe). Also adapts pacing per destination to avoid the next flood wait.
async function withFlood(j, key, fn) {
  const p = pace.get(key) || { delay: 0, ok: 0 };
  pace.set(key, p);
  for (;;) {
    if (j.status !== 'running') throw Object.assign(new Error('STOPPED'), { stopped: true });
    if (p.delay) await waitRunning(j, p.delay);
    if (j.status !== 'running') throw Object.assign(new Error('STOPPED'), { stopped: true });
    try {
      const r = await fn();
      if (++p.ok >= 20) { p.ok = 0; p.delay = p.delay < 60 ? 0 : p.delay * 0.7; }
      j.note = '';
      return r;
    } catch (e) {
      const sec = floodSeconds(e);
      if (sec == null) throw e;
      p.ok = 0; p.delay = Math.min(Math.max(p.delay * 1.5, 300), 5000);
      if (sec > MAX_AUTO_WAIT) { j.note = ''; throw Object.assign(e, { longWait: sec }); }
      j.note = `Telegram rate limit: waiting ${sec}s`;
      j.waitUntil = Date.now() + sec * 1000;
      await waitRunning(j, (sec + Math.max(1, Math.ceil(sec * 0.1))) * 1000);
    }
  }
}

// Only retry operations that cannot send a message. A timeout during send is ambiguous.
function retryableRead(e) {
  if (e?.stopped || RESTRICTED.test(errorText(e))) return false;
  return /ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|EAI_AGAIN|TIMEOUT|Timed out|Not connected|Connection closed|Disconnected|Incomplete media download|FILE_REFERENCE_EXPIRED/i.test(errorText(e) + ' ' + (e?.code || ''));
}
async function retryRead(j, fn, wait = waitRunning) {
  for (let attempt = 0; ; attempt++) {
    ensureRunning(j);
    try { return await fn(); }
    catch (e) {
      if (attempt >= RECOVERY_RETRIES || !retryableRead(e) || j.status !== 'running') throw e;
      j.note = 'Retrying read from checkpoint (' + (attempt + 1) + '/' + RECOVERY_RETRIES + ')';
      save(j);
      await wait(j, 1500 * 2 ** attempt);
      ensureRunning(j);
    }
  }
}

const peerOf = (id) => (id === 'me' ? 'me' : /^-?\d+$/.test(String(id)) ? bigInt(String(id)) : String(id));

async function resolveEntity(c, ref) {
  try { return await c.getEntity(peerOf(ref)); }
  catch (e) { throw new Error(`Cannot access ${ref}: your account must be a member of that chat (${errorText(e)})`); }
}

const peerKey = (ent) => {
  try { return String(utils.getPeerId(ent)); } catch (e) { return `${ent.className}:${ent.id}`; }
};

function recomputeTotal(j) {
  let t = 0;
  for (const it of j.items) {
    const end = it.last ?? it.end;
    if (end != null) t += Math.max(0, end - (it.start || 1) + 1);
  }
  j.total = t;
}

function tick(j, slots) {
  const now = Date.now();
  j.done += slots;
  const dt = (now - (j.lastTick || j.runStart || now)) / 1000;
  if (dt > 0) {
    const inst = slots / dt;
    j.rate = j.rate ? 0.7 * j.rate + 0.3 * inst : inst;
  }
  j.lastTick = now;
  j.eta = j.rate > 0 && j.total ? Math.round(Math.max(0, j.total - j.done) / j.rate) : null;
}

// Pipelined chunk producer: keeps PREFETCH getMessages calls in flight.
async function* chunks(c, j, src, from, to) {
  const queue = [];
  let next = from;
  const launch = () => {
    if (next > to) return;
    const hi = Math.min(next + FETCH - 1, to);
    const ids = Array.from({ length: hi - next + 1 }, (_, i) => next + i);
    const p = retryRead(j, () => withFlood(j, 'fetch:' + peerKey(src), () => c.getMessages(src, { ids })));
    p.catch(() => {}); // avoid unhandled rejection if the job stops early
    queue.push({ hi, p });
    next = hi + 1;
  };
  for (let i = 0; i < PREFETCH; i++) launch();
  while (queue.length) {
    const { hi, p } = queue.shift();
    launch();
    yield { msgs: await p, hi };
  }
}

async function forwardIds(c, j, srcInput, dstInput, ids) {
  return c.invoke(new Api.messages.ForwardMessages({
    fromPeer: srcInput,
    toPeer: dstInput,
    id: ids,
    randomId: ids.map(() => generateRandomBigInt()),
    dropAuthor: j.dropAuthor !== false,
    topMsgId: j.destTopic || undefined,
  }));
}

// Bounded disk-backed preparation; callers must have checked the source.
function recordPayload(j, direction, value) {
  let prev = 0;
  return (n) => {
    const bytes = Number(n) || 0;
    const now = Date.now();
    let w = payloadWindows.get(j);
    if (!w) { w = { since: now, download: 0, upload: 0 }; payloadWindows.set(j, w); }
    w[direction] += Math.max(0, bytes - prev); prev = bytes;
    if (now - w.since >= 1000) {
      const elapsed = (now - w.since) / 1000;
      j.metrics = { downloadBps: Math.round(w.download / elapsed), uploadBps: Math.round(w.upload / elapsed), updatedAt: now };
      w.since = now; w.download = 0; w.upload = 0;
      save(j);
    }
    if (value) value(bytes);
  };
}
function ensureRunning(j) {
  if (j.status !== 'running') throw Object.assign(new Error('STOPPED'), { stopped: true });
}
function cleanup(item) {
  if (item?.dir) fs.rmSync(item.dir, { recursive: true, force: true });
}
async function prepareMedia(c, j, m) {
  if (m.noforwards) throw new Error('Protected content');
  ensureRunning(j);
  const size = Number(m.media?.document?.size || 0);
  const maxBytes = 512 * 1024 * 1024;
  if (size > maxBytes) throw new Error('File exceeds 512 MiB test limit');
  const dir = fs.mkdtempSync(path.join(root, 'transfer-'));
  try {
    if (fs.statfsSync) {
      const st = fs.statfsSync(root);
      if (st.bavail * st.bsize < maxBytes * REUPLOAD_PARALLEL + 1024 * 1024 * 1024) throw new Error('Insufficient disk space');
    }
    const name = path.basename(m.media?.document?.attributes?.find(a => a.fileName)?.fileName || ('media-' + m.id + (m.media?.photo ? '.jpg' : '.bin')));
    const file = path.join(dir, 'payload');
    const handle = await fs.promises.open(file, 'w', 0o600);
    let written = 0;
    const progress = recordPayload(j, 'download', bytes => { j.fileProgress = { phase: 'download', msgId: m.id, name, bytes, total: size || null }; });
    try {
      const writer = { async write(chunk) {
        ensureRunning(j);
        if (!Buffer.isBuffer(chunk) || written + chunk.length > maxBytes) throw new Error('Invalid media chunk or size limit exceeded');
        let at = 0;
        while (at < chunk.length) {
          const { bytesWritten } = await handle.write(chunk, at, chunk.length - at, written + at);
          if (!bytesWritten) throw new Error('Incomplete disk write');
          at += bytesWritten;
        }
        written += chunk.length; progress(written);
      } };
      await c.downloadMedia(m, { outputFile: writer });
    } finally { await handle.close(); }
    const actual = fs.statSync(file).size;
    if (!actual || actual !== written || (m.media?.document && size !== actual)) throw new Error('Incomplete media download: expected ' + size + ', actual ' + actual + ' bytes (message ' + m.id + ')');
    return { dir, file, name, size: actual, m };
  } catch (e) { cleanup({ dir }); throw e; }
}
async function sendPrepared(c, j, dstInput, item) {
  ensureRunning(j);
  const { m, name, file, size } = item;
  if (m.noforwards) throw new Error('Protected content');
  const progress = recordPayload(j, 'upload', bytes => { j.fileProgress = { phase: 'upload', msgId: m.id, name, bytes, total: size }; });
  await c.sendFile(dstInput, {
    file: new CustomFile(name, size, file), caption: m.message || '', formattingEntities: m.entities || [],
    forceDocument: !!m.media.document, workers: 2, replyTo: j.destTopic || undefined,
    progressCallback: fraction => progress(Math.max(0, Math.min(size, Math.round(Number(fraction) * size)))),
  });
}
async function reupload(c, j, dstInput, m) {
  const item = await retryRead(j, () => prepareMedia(c, j, m));
  try { await sendPrepared(c, j, dstInput, item); } finally { cleanup(item); }
}
// Prepare at most REUPLOAD_PARALLEL files together; commit sends in message order.
// Download failures never create an uncertain delivery marker.
async function reuploadGroup(c, j, dstInput, batch) {
  const pending = batch.map(m => (
    m.media?.document || m.media?.photo
      ? retryRead(j, () => prepareMedia(c, j, m))
      : Promise.resolve({ m, textOnly: true })
  ).then(item => ({ item }), error => ({ error })));
  try {
    for (let i = 0; i < pending.length; i++) {
      const result = await pending[i];
      if (result.error) throw result.error;
      ensureRunning(j);
      const item = result.item, m = item.m;
      if (m.noforwards) throw new Error('Protected content');
      // Do not submit a blank or unsupported non-file message.
      if (item.textOnly && ((m.media && m.media.className !== 'MessageMediaWebPage') || !String(m.message || '').trim())) {
        j.skipped++; j.cursor = m.id; save(j); continue;
      }
      j.inflight = [m.id]; save(j);
      try {
        if (item.textOnly) {
          await c.sendMessage(dstInput, { message: m.message, formattingEntities: m.entities || [], replyTo: j.destTopic || undefined });
          j.forwarded++;
        } else {
          await sendPrepared(c, j, dstInput, item); j.uploaded++;
        }
      } catch (e) {
        // Explicit empty-message rejection means Telegram did not accept this send.
        // Keep the checkpoint and allow manual retry; never skip nonempty media.
        if (/^MESSAGE_EMPTY$/.test(errorText(e))) { j.inflight = []; save(j); }
        throw e;
      }
      j.inflight = []; j.cursor = m.id; save(j);
      cleanup(item); item.dir = null;
    }
  } finally { for (const r of await Promise.all(pending)) cleanup(r.item); }
}

async function forwardBatch(c, j, srcInput, dstInput, dstKey, batch) {
  const ids = batch.map((m) => m.id);
  j.inflight = ids; save(j);
  try {
    await withFlood(j, 'fwd:' + dstKey, () => forwardIds(c, j, srcInput, dstInput, ids));
    j.forwarded += ids.length; j.inflight = [];
    j.cursor = Math.max(j.cursor || 0, ids[ids.length - 1]); // never re-send after a pause
  } catch (e) {
    const err = errorText(e);
    if (e.stopped) { j.inflight = []; throw e; }
    if (RESTRICTED.test(err) || DEFINITE.test(err) || e.longWait) { j.inflight = []; throw e; }
    if (!j.fallback || !MEDIA_ERR.test(err)) throw e; // ambiguous: keep inflight for manual review
    // Retry one by one; only messages that still fail with media errors are re-uploaded.
    j.inflight = [];
    for (const m of batch) {
      if (j.status !== 'running') throw Object.assign(new Error('STOPPED'), { stopped: true });
      j.inflight = [m.id];
      try {
        await withFlood(j, 'fwd:' + dstKey, () => forwardIds(c, j, srcInput, dstInput, [m.id]));
        j.forwarded++;
      } catch (e2) {
        if (!MEDIA_ERR.test(errorText(e2))) throw e2;
        await reupload(c, j, dstInput, m);
        j.uploaded++;
      }
      j.inflight = [];
      j.cursor = Math.max(j.cursor || 0, m.id);
    }
  }
  save(j);
}

async function runRange(c, j, it, dst, dstInput, dstKey) {
  const src = await resolveEntity(c, it.chat);
  if (peerKey(src) === peerKey(dst) && !(j.destTopic && j.destTopic !== it.topic)) {
    throw new Error('Source and destination must differ');
  }
  if (src.noforwards) throw new Error('Source has protected content');
  const srcInput = await c.getInputEntity(src);

  let last = it.last ?? it.end;
  if (last == null) {
    const latest = await retryRead(j, () => withFlood(j, 'fetch:' + peerKey(src), () => c.getMessages(src, { limit: 1 })));
    last = latest[0]?.id || 0;
  }
  it.last = last; recomputeTotal(j); save(j);

  const from = Math.max(it.start || 1, (j.cursor || 0) + 1);
  if (from > last) return;
  let prev = from - 1;

  for await (const { msgs, hi } of chunks(c, j, src, from, last)) {
    if (j.status !== 'running') break;
    const batch = [];
    let skipped = 0;
    const span = hi - prev;
    prev = hi;
    for (const m of msgs) {
      if (!m || m.className !== 'Message') { skipped++; continue; }
      if (it.topic && !inTopic(m, it.topic)) { skipped++; continue; }
      if (m.noforwards) { skipped++; j.protectedSkipped = (j.protectedSkipped || 0) + 1; continue; }
      if (!j.types.includes(kind(m))) { skipped++; continue; }
      batch.push(m);
    }
    const groupSize = j.mode === 'reupload' ? REUPLOAD_PARALLEL : FWD;
    for (let i = 0; i < batch.length; i += groupSize) {
      if (j.status !== 'running') break;
      const group = batch.slice(i, i + groupSize);
      if (j.mode === 'reupload') await reuploadGroup(c, j, dstInput, group);
      else await forwardBatch(c, j, srcInput, dstInput, dstKey, group);
    }
    if (j.status !== 'running') break; // do not advance the checkpoint past unsent messages
    j.skipped += skipped;
    j.cursor = hi;
    tick(j, span);
    save(j);
  }
}

async function run(j, session) {
  active.add(j.id);
  j.status = 'running'; j.error = ''; j.note = ''; j.recoverOnLogin = false;
  j.runStart = Date.now(); j.lastTick = j.runStart; j.rate = 0;
  j.metrics = null; j.fileProgress = null; payloadWindows.delete(j);
  j.startedAt = j.startedAt || j.runStart;
  save(j);
  const c = session.client;
  try {
    await retryRead(j, () => c.getDialogs({ limit: 150 })); // warm the entity cache
    const dst = await resolveEntity(c, j.destination);
    const dstInput = await c.getInputEntity(dst);
    const dstKey = j.destination === 'me' ? 'me' : peerKey(dst);
    for (; j.rangeIdx < j.items.length && j.status === 'running'; j.rangeIdx++) {
      await runRange(c, j, j.items[j.rangeIdx], dst, dstInput, dstKey);
      if (j.status !== 'running') break;
      j.cursor = 0;
    }
    if (j.status === 'running') { j.status = 'completed'; j.eta = 0; j.finishedAt = Date.now(); }
  } catch (e) {
    if (e.stopped) { /* paused or cancelled by the user */ }
    else {
      j.error = e.longWait ? `Telegram asked to wait ${e.longWait}s. Resume later.` : errorText(e);
      if (j.status !== 'cancelled') j.status = RESTRICTED.test(j.error) || /protected content/i.test(j.error) ? 'blocked' : 'paused';
    }
  } finally {
    active.delete(j.id);
    payloadWindows.delete(j);
    save(j);
    pump();
  }
}

// Scheduler: up to MAX_JOBS in parallel globally, PER_USER per account.
function pump() {
  for (const j of jobs.values()) {
    if (active.size >= MAX_JOBS) return;
    if (j.status !== 'queued' || active.has(j.id)) continue;
    const mine = [...active].filter((id) => jobs.get(id)?.owner === j.owner).length;
    if (mine >= PER_USER) continue;
    const s = sessions.get(j.id);
    if (!s) { j.status = 'paused'; j.error = 'Session expired, resume from the app'; save(j); continue; }
    run(j, s).catch(console.error);
  }
}

function sanitizeTypes(t) {
  const types = ALL_TYPES.filter((x) => Array.isArray(t) && t.includes(x));
  if (!types.length) throw new Error('Select content types');
  return types;
}

function buildItems(b) {
  if (typeof b.links === 'string' && b.links.trim()) {
    const { items, errors } = parsePlaylist(b.links);
    if (errors.length) throw new Error(errors.slice(0, 3).join('; '));
    if (!items.length) throw new Error('No valid links');
    return items.map((i) => ({ chat: i.chat, topic: i.topic || null, start: i.start, end: i.end }));
  }
  if (Array.isArray(b.items) && b.items.length) {
    return b.items.map((i) => {
      const r = parseRef(i.chat);
      const start = i.start ? Number(i.start) : null;
      const end = i.end ? Number(i.end) : null;
      for (const v of [start, end]) if (v !== null && (!Number.isSafeInteger(v) || v < 1 || v > MAX_ID)) throw new Error('Invalid message ID');
      if (start && end && end < start) throw new Error('End must be at least start');
      return { chat: r.chat, topic: i.topic ? Number(i.topic) : r.topic, start, end };
    });
  }
  // v1 payload
  const source = String(b.source || '');
  if (!/^-?\d+$/.test(source)) throw new Error('Select a source chat');
  const start = b.start ? Number(b.start) : null;
  const end = b.end ? Number(b.end) : null;
  if (end !== null && start !== null && end < start) throw new Error('End must be at least start');
  return [{ chat: source, topic: null, start, end }];
}

module.exports = function register(app, auth) {
  load();
  const owner = (req) => String(req.tgSession.user.id);

  app.get('/api/clone/jobs', auth, (req, res) => {
    // A server restart loses in-memory Telegram sessions. Resume only after the
    // owning user reconnects, and only if there is no uncertain outgoing send.
    for (const j of jobs.values()) {
      if (j.owner === owner(req) && j.status === 'paused' && j.recoverOnLogin && !j.inflight?.length && !active.has(j.id)) {
        j.recoverOnLogin = false; j.status = 'queued';
        sessions.set(j.id, req.tgSession); save(j);
      }
    }
    pump();
    res.json({ jobs: [...jobs.values()].filter((j) => j.owner === owner(req)), limits: { maxJobs: MAX_JOBS, perUser: PER_USER, reuploadParallel: REUPLOAD_PARALLEL } });
  });

  // Paste a t.me link / @username / chat id -> resolved chat (title, id, topic, message range).
  app.post('/api/clone/resolve', auth, async (req, res) => {
    try {
      const line = String(req.body.input || '').trim();
      let ref;
      if (/\s-\s/.test(line)) ref = parseLine(line); else { const r = parseRef(line); ref = { chat: r.chat, topic: r.topic, start: r.msgId, end: r.msgId }; }
      const c = req.tgSession.client;
      await c.getDialogs({ limit: 150 });
      const ent = await resolveEntity(c, ref.chat);
      res.json({
        chat: String(utils.getPeerId(ent)),
        title: ent.title || [ent.firstName, ent.lastName].filter(Boolean).join(' ') || ent.username || String(ent.id),
        protected: !!ent.noforwards,
        forum: !!ent.forum,
        topic: ref.topic, start: ref.start, end: ref.end,
      });
    } catch (e) { res.status(400).json({ error: errorText(e) }); }
  });

  app.post('/api/clone/jobs', auth, (req, res) => {
    try {
      const b = req.body || {};
      if (b.authorized !== true) throw new Error('Confirm permission to copy content');
      const items = buildItems(b);
      const destination = String(b.destination || 'me');
      if (!(destination === 'me' || /^-?\d+$/.test(destination) || /^@[A-Za-z][A-Za-z0-9_]{3,}$/.test(destination))) throw new Error('Invalid destination');
      const destTopic = b.destTopic ? Number(b.destTopic) : null;
      if (destTopic !== null && (!Number.isSafeInteger(destTopic) || destTopic < 1)) throw new Error('Invalid destination topic');
      const types = sanitizeTypes(b.types);
      const mode = b.mode === 'reupload' ? 'reupload' : 'forward';
      const sig = JSON.stringify([items, destination, destTopic, types, mode]);
      if ([...jobs.values()].some((j) => j.owner === owner(req) && ['running', 'queued', 'paused', 'blocked'].includes(j.status) && j.sig === sig)) {
        throw new Error('Matching job already exists; review or delete it first');
      }
      const j = {
        id: crypto.randomUUID(), owner: owner(req), sig, items, rangeIdx: 0,
        destination, destTopic, types, mode,
        dropAuthor: b.dropAuthor !== false, fallback: b.fallback === true,
        cursor: 0, done: 0, total: 0, forwarded: 0, uploaded: 0, skipped: 0, failed: 0,
        inflight: [], status: 'queued', createdAt: Date.now(),
      };
      recomputeTotal(j);
      jobs.set(j.id, j); sessions.set(j.id, req.tgSession); save(j); pump();
      res.json({ job: j });
    } catch (e) { res.status(400).json({ error: errorText(e) }); }
  });

  app.post('/api/clone/jobs/:id/:action', auth, (req, res) => {
    const j = jobs.get(req.params.id);
    if (!j || j.owner !== owner(req)) return res.status(404).json({ error: 'Job not found' });
    const a = req.params.action;
    if (a === 'cancel' && ['running', 'paused', 'blocked', 'queued'].includes(j.status)) { j.status = 'cancelled'; j.recoverOnLogin = false; save(j); pump(); return res.json({ job: j }); }
    if (a === 'delete' && !active.has(j.id)) { try { fs.unlinkSync(path.join(root, j.id + '.json')); } catch (e) {} jobs.delete(j.id); sessions.delete(j.id); return res.json({ ok: true }); }
    if (a === 'pause' && (j.status === 'running' || j.status === 'queued')) { j.status = 'paused'; j.recoverOnLogin = false; save(j); return res.json({ job: j }); }
    if (a === 'resume' && j.status === 'paused' && !active.has(j.id) && (!j.inflight.length || req.body?.force === true)) {
      j.inflight = []; j.recoverOnLogin = false; j.status = 'queued'; j.error = ''; sessions.set(j.id, req.tgSession); save(j); pump();
      return res.json({ job: j });
    }
    return res.status(409).json({ error: j.inflight?.length ? 'Uncertain delivery: review the destination, then resume with confirmation' : 'Action unavailable' });
  });
};

module.exports.__test = { kind, inTopic, floodSeconds, chunks, forwardBatch, runRange, recomputeTotal, jobs, prepareMedia, reuploadGroup, buildItems, retryRead, retryableRead, load };
