import React, { useState, useEffect, useMemo } from 'react';
import { apiFetch } from '../api';

const ALL_TYPES = ['photo', 'video', 'audio', 'pdf', 'document', 'text', 'other'];
const box = { width: '100%', minWidth: 0, maxWidth: '100%', padding: 8, boxSizing: 'border-box' };
const field = { display: 'grid', gap: 6, marginBottom: 12, minWidth: 0 };

const fmtEta = (s) => {
  if (s == null || !isFinite(s)) return '–';
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
};

export default function CloneView({ chats, selectedChat, onClose }) {
  const [inputMode, setInputMode] = useState('chat'); // chat | links
  const [source, setSource] = useState(String(selectedChat?.id || ''));
  const [links, setLinks] = useState('');
  const [destination, setDestination] = useState('me');
  const [destTopic, setDestTopic] = useState('');
  const [mode, setMode] = useState('all');
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [topic, setTopic] = useState('');
  const [types, setTypes] = useState(ALL_TYPES);
  const [transferMode, setTransferMode] = useState('forward');
  const [dropAuthor, setDropAuthor] = useState(true);
  const [fallback, setFallback] = useState(true);
  const [authorized, setAuthorized] = useState(false);
  const [jobs, setJobs] = useState([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [search, setSearch] = useState('');

  const idFromLink = (v) => {
    const m = String(v).trim().match(/\/(\d+)\/?$/);
    return m ? m[1] : String(v).trim();
  };
  const refresh = () => apiFetch('/api/clone/jobs').then((r) => setJobs(r.jobs)).catch((e) => setError(e.message));
  useEffect(() => { refresh(); const t = setInterval(refresh, 1500); return () => clearInterval(t); }, []);

  const act = async (url, body) => {
    setBusy(true); setError('');
    try { await apiFetch(url, { method: 'POST', body: JSON.stringify(body || {}) }); await refresh(); }
    catch (e) { setError(e.message); }
    finally { setBusy(false); }
  };

  const options = useMemo(() => chats
    .filter((c) => !search || String(c.title).toLowerCase().includes(search.toLowerCase()) || [source, destination].includes(String(c.id)))
    .map((c) => <option key={c.id} value={String(c.id)}>{c.title}</option>), [chats, search, source, destination]);

  const title = (id) => (id === 'me' ? 'Saved Messages' : chats.find((c) => String(c.id) === String(id))?.title || id);

  const start_ = () => {
    const base = { destination, destTopic: destTopic || null, types, mode: transferMode, dropAuthor, fallback: transferMode === 'forward' && fallback, authorized };
    if (inputMode === 'links') return act('/api/clone/jobs', { ...base, links });
    return act('/api/clone/jobs', {
      ...base,
      items: [{
        chat: source, topic: topic || null,
        start: mode === 'all' ? null : idFromLink(start),
        end: mode === 'range' ? idFromLink(end) : null,
      }],
    });
  };

  const canStart = !busy && authorized && types.length
    && (inputMode === 'links' ? links.trim() : source && (mode === 'all' || start) && (mode !== 'range' || end));

  const jobTitle = (j) => {
    const first = j.items?.[0];
    const name = title(first?.chat ?? j.source);
    return `${name}${j.items?.length > 1 ? ` +${j.items.length - 1} more` : ''} → ${title(j.destination)}`;
  };

  return (
    <div className="modal-backdrop" style={{ padding: 12, boxSizing: 'border-box' }}>
      <section style={{ background: 'var(--bg, #18212b)', color: 'var(--text, #eee)', width: 'min(640px, 100%)', maxWidth: '100%', minWidth: 0, boxSizing: 'border-box', maxHeight: '88dvh', overflowY: 'auto', overflowX: 'hidden', padding: 16, borderRadius: 16, overflowWrap: 'anywhere' }}>
        <header style={{ display: 'flex', justifyContent: 'space-between' }}>
          <h2>AirGram Cloner</h2><button className="btn" onClick={onClose}>Close</button>
        </header>

        <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
          <button className="btn" disabled={inputMode === 'chat'} onClick={() => setInputMode('chat')}>Pick chat</button>
          <button className="btn" disabled={inputMode === 'links'} onClick={() => setInputMode('links')}>Links / playlist</button>
        </div>

        {inputMode === 'chat' ? (<>
          <label style={field}>Search chats<input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search source or destination" /></label>
          <label style={field}>Source<select style={box} value={source} onChange={(e) => setSource(e.target.value)}><option value="">Select chat</option>{options}</select></label>
          <label style={field}>Topic ID (forum groups, optional)<input style={box} inputMode="numeric" value={topic} onChange={(e) => setTopic(e.target.value.replace(/\D/g, ''))} placeholder="Leave empty for the whole chat" /></label>
          <label style={field}>Range
            <select style={box} value={mode} onChange={(e) => setMode(e.target.value)}>
              <option value="all">Complete chat</option>
              <option value="range">Message ID range (inclusive)</option>
              <option value="onwards">From message ID onwards</option>
            </select>
          </label>
          {mode !== 'all' && <label style={field}>Start ID or link<input style={box} value={start} onChange={(e) => setStart(e.target.value)} placeholder="Message ID or Telegram link" /></label>}
          {mode === 'range' && <label style={field}>End ID or link<input style={box} value={end} onChange={(e) => setEnd(e.target.value)} placeholder="Message ID or Telegram link" /></label>}
        </>) : (
          <label style={field}>
            Links, one per line (whole chat, single post, range or topic)
            <textarea style={{ ...box, minHeight: 130, fontFamily: 'monospace' }} value={links} onChange={(e) => setLinks(e.target.value)}
              placeholder={'https://t.me/channelname\nhttps://t.me/channelname/1001-1010\nhttps://t.me/c/1234567890/101 - 120\nhttps://t.me/c/1234567890/5/1   (topic 5)\n@anotherchannel'} />
          </label>
        )}

        <label style={field}>Destination<select style={box} value={destination} onChange={(e) => setDestination(e.target.value)}><option value="me">Saved Messages</option>{options}</select></label>
        <label style={field}>Destination topic ID (optional)<input style={box} inputMode="numeric" value={destTopic} onChange={(e) => setDestTopic(e.target.value.replace(/\D/g, ''))} placeholder="Only if destination is a forum group" /></label>

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, marginBottom: 12 }}>
          {ALL_TYPES.map((t) => <label key={t}><input type="checkbox" checked={types.includes(t)} onChange={(e) => setTypes((old) => (e.target.checked ? [...old, t] : old.filter((x) => x !== t)))} />{t}</label>)}
        </div>
        <label style={field}>Transfer mode
          <select style={box} value={transferMode} onChange={e => setTransferMode(e.target.value)}>
            <option value="forward">Forward (server-side, fastest)</option>
            <option value="reupload">Re-upload (authorized unrestricted media)</option>
          </select>
        </label>
        {transferMode === 'forward' && <>
          <label style={field}><span><input type="checkbox" checked={dropAuthor} onChange={(e) => setDropAuthor(e.target.checked)} /> Hide "Forwarded from" header</span></label>
          <label style={field}><span><input type="checkbox" checked={fallback} onChange={(e) => setFallback(e.target.checked)} /> Re-upload unrestricted media on explicit media errors</span></label>
        </>}
        <label style={field}><span><input type="checkbox" checked={authorized} onChange={(e) => setAuthorized(e.target.checked)} /> I have permission to copy this content.</span></label>
        <p style={{ opacity: 0.75, fontSize: 13 }}>{transferMode === 'forward' ? 'Server-side forwarding, up to 100 messages per request.' : 'Concurrent disk-backed downloads with ordered uploads and integrity validation.'} Protected sources and messages are not copied.</p>

        <button className="btn" disabled={!canStart} onClick={start_}>Start {transferMode === 'reupload' ? 're-upload' : 'forwarding'}</button>
        {error && <p role="alert">{error}</p>}

        <h3>Jobs</h3>
        {jobs.slice().reverse().map((j) => {
          const pct = j.total ? Math.min(100, Math.round((j.done / j.total) * 100)) : 0;
          return (
            <article key={j.id} style={{ border: '1px solid #64748b', borderRadius: 10, padding: 12, marginTop: 10 }}>
              <strong>{jobTitle(j)}</strong>
              <p>{j.status} · {j.mode || 'forward'}{j.items?.length > 1 ? ` · link ${Math.min(j.rangeIdx + 1, j.items.length)}/${j.items.length}` : ''}</p>
              <div style={{ height: 8, background: '#334155', borderRadius: 4, overflow: 'hidden' }}><div style={{ width: pct + '%', height: '100%', background: '#38bdf8' }} /></div>
              <p>{j.done}/{j.total || '?'} ({pct}%){j.status === 'running' && j.rate ? ` · ${j.rate.toFixed(0)} msg/s · ETA ${fmtEta(j.eta)}` : ''}</p>
              <p>Copied {j.forwarded} · Re-uploaded {j.uploaded} · Skipped {j.skipped}{j.protectedSkipped ? ` (${j.protectedSkipped} protected)` : ''}</p>
              {j.status === 'running' && j.fileProgress && <p style={{overflowWrap:'anywhere'}}>{j.fileProgress.phase === 'download' ? '↓' : '↑'} {j.fileProgress.name} · {j.fileProgress.total ? Math.min(100, Math.round(100*j.fileProgress.bytes/j.fileProgress.total))+'%' : Math.round(j.fileProgress.bytes/1024)+' KiB'}</p>}
              {j.status === 'running' && j.mode === 'reupload' && <p>Aggregate payload: {j.metrics && Date.now()-j.metrics.updatedAt < 5000 ? `↓ ${(j.metrics.downloadBps/1024).toFixed(0)} KiB/s · ↑ ${(j.metrics.uploadBps/1024).toFixed(0)} KiB/s` : 'No recent sample'}</p>}
              {j.note && <p>{j.note}</p>}
              {j.error && <p>{j.error}</p>}
              {j.inflight?.length > 0 && j.status === 'paused' && <p>Delivery uncertain: check the destination before resuming.</p>}
              {j.status === 'blocked' && <p>Source restricts saving content. Ask the owner for an authorized copy, or change protection settings if you administer it.</p>}
              {['running', 'queued', 'paused', 'blocked'].includes(j.status) && <button className="btn" disabled={busy} onClick={() => act(`/api/clone/jobs/${j.id}/cancel`)}>Cancel</button>}
              {['running', 'queued'].includes(j.status) && <button className="btn" disabled={busy} onClick={() => act(`/api/clone/jobs/${j.id}/pause`)}>Pause</button>}
              {j.status === 'paused' && !j.inflight?.length && !/protected content|CHAT_FORWARDS_RESTRICTED/i.test(j.error || '') && <button className="btn" disabled={busy} onClick={() => act(`/api/clone/jobs/${j.id}/resume`)}>Resume</button>}
              {j.status === 'paused' && j.inflight?.length > 0 && <button className="btn" disabled={busy} onClick={() => { if (window.confirm('The last batch may already be in the destination. Resuming can create duplicates. Continue?')) act(`/api/clone/jobs/${j.id}/resume`, { force: true }); }}>Resume anyway</button>}
              {!['running'].includes(j.status) && <button className="btn" disabled={busy} onClick={() => { if (window.confirm('Delete this job record? Transferred messages will remain.')) act(`/api/clone/jobs/${j.id}/delete`); }}>Delete job</button>}
            </article>
          );
        })}
      </section>
    </div>
  );
}
