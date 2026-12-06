// AI Wrapped: readers for the tools that are not Claude Code.
//   Codex (the ChatGPT coding agent)  ~/.codex/sessions and ~/.codex/archived_sessions
//   ChatGPT                            a chatgpt.com data export (zip, folder or conversations.json)
//   Cursor                             ~/.cursor/projects/*/agent-transcripts
//   Anything else                      a folder of plain JSONL rows (see README, "Import folder")
// Every reader produces sessions in the same shape as the Claude scanner, plus one wall-clock
// minute map per tool. Read-only, and nothing leaves the computer.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import readline from 'node:readline';
import { GAP_CAP_MS, categorize, dayKey, inc, newAgg, scoreReply, newTally, tallyPrompt, isSystemNoise } from './common.mjs';
import { loadChatExport } from './chat-export.mjs';

export function makeCtx(year) {
  return {
    year, Y0: new Date(year, 0, 1).getTime(), A: newAgg(),
    maps: {},            // tool -> Uint8Array of wall-clock minutes
    extra: {},           // tool -> { tokens, models: {name: msgs}, files }
    seen: new Set(),     // tool:sessionId, so a session copied to two places counts once
    seenMsg: new Set(),  // message ids, so replayed history in a forked session counts once
    notes: [],
  };
}
const mapFor = (ctx, tool) => (ctx.maps[tool] ||= new Uint8Array(367 * 1440));
const extraFor = (ctx, tool) => (ctx.extra[tool] ||= { tokens: 0, models: {}, files: 0 });
const day = (ctx, k) => (ctx.A.days[k] ||= { prompts: 0, msgs: 0, minutes: 0, tokens: 0, sessions: 0 });

function markMinutes(ctx, tool, from, to) {
  const m = mapFor(ctx, tool);
  const a = Math.max(0, Math.floor((from - ctx.Y0) / 60000)), b = Math.min(m.length - 1, Math.floor((to - ctx.Y0) / 60000));
  for (let i = a; i <= b; i++) m[i] = 1;
}

function newSession(tool, id, cwd) {
  return { tool, id, cwd: cwd || null, project: null, start: 0, end: 0, last: 0, activeMs: 0, prompts: 0, msgs: 0, tokens: 0,
    text: '', textPrompts: 0, tally: newTally(), firstKey: undefined, days: new Set(), sub: false, model: null };
}

// Registers activity at `ts`. Idle gaps longer than GAP_CAP_MS count as GAP_CAP_MS, the same rule
// the Claude scanner uses. Returns false when the moment is outside the year.
function touch(ctx, S, ts) {
  if (!ts || Number.isNaN(ts)) return false;
  const d = new Date(ts);
  if (d.getFullYear() !== ctx.year) return false;
  if (!S.start || ts < S.start) S.start = ts;
  if (ts > S.end) S.end = ts;
  if (S.last && ts > S.last) {
    const add = Math.min(ts - S.last, GAP_CAP_MS);
    S.activeMs += add;
    if (!S.sub) { day(ctx, dayKey(d)).minutes += add / 60000; markMinutes(ctx, S.tool, ts - add, ts); }
  }
  if (ts > S.last) S.last = ts;
  return true;
}

function projectName(cwd) {
  if (!cwd) return null;
  return path.basename(String(cwd).split(/[\\/]\.claude[\\/]worktrees[\\/]/)[0]).replace(/[-_][0-9a-f]{6,}$/i, '') || null;
}

function addPrompt(ctx, S, ts, text) {
  const t = String(text || '').trim();
  if (!touch(ctx, S, ts)) return;
  if (!t || S.sub || isSystemNoise(t)) return;
  const key = t.length + ':' + t.slice(0, 80);
  if (S.lastPromptKey === key && ts - S.lastPromptTs < 10000) return; // same turn logged twice
  S.lastPromptKey = key; S.lastPromptTs = ts;
  S.days.add(dayKey(new Date(ts)));
  tallyPrompt(S, ts, t, S.project || projectName(S.cwd));
}

function addReply(ctx, S, ts, text, id) {
  if (ts && !touch(ctx, S, ts)) return;
  if (!ts && !S.start) return;
  if (id) { if (ctx.seenMsg.has(id)) return; ctx.seenMsg.add(id); }
  if (text) scoreReply(ctx.A, text);
  if (S.model) inc(extraFor(ctx, S.tool).models, S.model);
  if (!S.sub) {
    ctx.A.assistantTurns++; S.msgs++;
    const at = ts || S.last;
    if (at) { const k = dayKey(new Date(at)); day(ctx, k).msgs++; S.days.add(k); }
  }
}

function finish(ctx, S) {
  const ex = extraFor(ctx, S.tool);
  ex.tokens += S.tokens || 0;
  if (S.sub || !S.start) return;
  for (const k of S.days) day(ctx, k).sessions++;
  ctx.A.sessions.push({
    project: S.project || projectName(S.cwd) || 'unknown', cwd: S.cwd, start: S.start, end: S.end,
    activeMin: Math.round(S.activeMs / 60000), prompts: S.prompts, msgs: S.msgs, tokens: 0,
    entry: S.tool, cat: categorize(S.text), weekday: new Date(S.start).getDay(),
    tool: S.tool, id: S.id, firstKey: S.firstKey || null, tally: S.tally,
  });
}

const claim = (ctx, tool, id) => { const k = tool + ':' + id; if (ctx.seen.has(k)) return false; ctx.seen.add(k); return true; };

function walk(dir, test, out = [], depth = 8) {
  let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (depth > 0) walk(p, test, out, depth - 1); }
    else if (test(e.name)) out.push(p);
  }
  return out;
}

async function* linesOf(file) {
  let input = fs.createReadStream(file);
  if (file.endsWith('.zst')) {
    if (typeof zlib.createZstdDecompress !== 'function') throw new Error('this Node cannot read .zst files (needs Node 22.15 or newer)');
    input = input.pipe(zlib.createZstdDecompress());
  }
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  for await (const l of rl) yield l;
}

// ====================== Codex (ChatGPT's coding agent) ======================
const textOf = content => (Array.isArray(content) ? content : []).filter(b => b && typeof b.text === 'string' && (b.type === 'text' || b.type === 'input_text' || b.type === 'output_text')).map(b => b.text).join('\n');

export async function scanCodex(ctx, dir, onFile) {
  const files = [
    ...walk(path.join(dir, 'sessions'), n => /^rollout-.*\.jsonl(\.zst)?$/.test(n)), // Codex compresses older sessions in place
    ...walk(path.join(dir, 'archived_sessions'), n => /^rollout-.*\.jsonl(\.zst)?$/.test(n)),
  ];
  let skippedZst = 0;
  for (const file of files) {
    const base = path.basename(file).replace(/\.jsonl(\.zst)?$/, '');
    const id = base.slice(-36);
    if (!claim(ctx, 'codex', id)) continue;
    const S = newSession('codex', id, null);
    extraFor(ctx, 'codex').files++;
    try {
      let n = 0;
      for await (const l of linesOf(file)) {
        if (!l.startsWith('{"timestamp":"')) continue;
        const ts = Date.parse(l.slice(14, 38));
        const head = l.slice(38, 420);
        if (head.includes('"type":"session_meta"')) {
          // Only the first meta line describes this session; a forked session replays its parent's.
          if (n++ === 0) { try { const p = JSON.parse(l).payload || {}; S.cwd = p.cwd || null; if (p.source && p.source.subagent) S.sub = true; } catch {} }
          continue;
        }
        if (head.includes('"type":"item_completed"') && l.includes('"type":"UserMessage"')) {
          try { const it = JSON.parse(l).payload.item; if (it && it.type === 'UserMessage') addPrompt(ctx, S, ts, textOf(it.content)); } catch {}
          continue;
        }
        if (head.includes('"type":"user_message"')) { // older Codex versions
          try { const p = JSON.parse(l).payload; if (p && p.type === 'user_message') addPrompt(ctx, S, ts, p.message); } catch {}
          continue;
        }
        if (head.includes('"type":"thread_settings_applied"')) {
          const m = l.match(/"model":"([^"]+)"/); if (m) S.model = m[1];
          touch(ctx, S, ts); continue;
        }
        if (head.includes('"type":"token_count"')) {
          const m = l.match(/"total_token_usage":\{[^}]*"total_tokens":(\d+)/); if (m) S.tokens = Math.max(S.tokens, Number(m[1]));
          touch(ctx, S, ts); continue;
        }
        if (head.includes('"type":"response_item"') && head.includes('"type":"message"')) {
          if (head.includes('"role":"assistant"')) { try { const p = JSON.parse(l).payload; addReply(ctx, S, ts, textOf(p.content), p.id); } catch {} }
          continue; // user and developer rows here are replays and injected context, never typed prompts
        }
        touch(ctx, S, ts);
      }
    } catch (e) { if (file.endsWith('.zst')) skippedZst++; else ctx.notes.push(`Codex: could not read ${path.basename(file)} (${e.message})`); }
    finish(ctx, S);
    if (onFile) onFile();
  }
  if (skippedZst) ctx.notes.push(`Codex: ${skippedZst} compressed session${skippedZst === 1 ? '' : 's'} could not be opened, so Codex is undercounted. Compressed (.zst) sessions need Node 22.15 or newer.`);
  return files.length;
}

// ====================== Cursor ======================
// Cursor's agent transcripts carry a clock time on the person's turns only, so Cursor hours are a
// floor: the time between two prompts counts (capped per gap), the agent's own working time does not.
function cursorTime(text) {
  const m = text.match(/<timestamp>([^<]+)<\/timestamp>/); if (!m) return 0;
  const p = m[1].match(/^\w+,\s+(\w+ \d+, \d{4}),\s+(\d+:\d+(?::\d+)?\s*[AP]M)\s*(?:\((?:UTC|GMT)([+-][\d:]+)?\))?/);
  if (!p) return 0;
  const t = Date.parse(`${p[1]} ${p[2]} GMT${p[3] || ''}`);
  return Number.isNaN(t) ? 0 : t;
}
const cursorQuery = text => { const m = text.match(/<user_query>\s*([\s\S]*?)\s*<\/user_query>/); return (m ? m[1] : text.replace(/<timestamp>[^<]*<\/timestamp>/, '')).trim(); };
const cursorProject = folder => folder.replace(/^Users-[^-]+-/, '').replace(/^Documents-GitHub-/, '').replace(/^Volumes-/, '') || folder;

// Cursor's own database times every message the agent wrote, which the transcripts do not.
// When this Node can open it (node:sqlite, Node 22.5 or newer), the agent's working time counts too.
async function cursorMessageTimes() {
  const home = process.env.HOME || process.env.USERPROFILE || '';
  const file = [
    path.join(home, 'Library', 'Application Support', 'Cursor', 'User', 'globalStorage', 'state.vscdb'),
    path.join(home, '.config', 'Cursor', 'User', 'globalStorage', 'state.vscdb'),
    path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Cursor', 'User', 'globalStorage', 'state.vscdb'),
  ].find(f => fs.existsSync(f));
  if (!file) return null;
  let db = null;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    db = new DatabaseSync(file, { readOnly: true });
    const rows = db.prepare("SELECT substr(key, 10, 36) AS id, json_extract(value, '$.createdAt') AS at FROM cursorDiskKV WHERE key >= 'bubbleId:' AND key < 'bubbleId;'").all();
    const map = new Map();
    for (const r of rows) { const t = Date.parse(r.at); if (!t) continue; let a = map.get(r.id); if (!a) map.set(r.id, a = []); a.push(t); }
    for (const a of map.values()) a.sort((x, y) => x - y);
    return map;
  } catch { return null; } finally { try { db && db.close(); } catch {} }
}

export async function scanCursor(ctx, dir, onFile) {
  const files = walk(path.join(dir, 'projects'), n => n.endsWith('.jsonl')).filter(f => /[\\/]agent-transcripts[\\/]/.test(f));
  const times = ctx.cursorTimes === undefined ? (ctx.cursorTimes = await cursorMessageTimes()) : ctx.cursorTimes;
  if (!times) ctx.notes.push("Cursor: only your own turns carry a time here, so Cursor hours are a floor (Node 22.5 or newer reads the agent's times too).");
  for (const file of files) {
    const id = path.basename(file, '.jsonl');
    if (!claim(ctx, 'cursor', id)) continue;
    const S = newSession('cursor', id, null);
    S.sub = /[\\/]subagents[\\/]/.test(file);
    S.project = cursorProject(file.split(/[\\/]projects[\\/]/)[1]?.split(/[\\/]/)[0] || 'unknown');
    extraFor(ctx, 'cursor').files++;
    let mtime = 0; try { mtime = fs.statSync(file).mtimeMs; } catch {}
    const prompts = [], replies = [];
    let lastTs = 0;
    try {
      for await (const l of linesOf(file)) {
        if (!l.startsWith('{"role":"')) continue;
        let o; try { o = JSON.parse(l); } catch { continue; }
        const text = textOf(o.message && o.message.content);
        if (o.role === 'user') { lastTs = cursorTime(text) || lastTs || mtime; prompts.push({ ts: lastTs, text: cursorQuery(text) }); }
        else if (o.role === 'assistant') replies.push(text.replace(/\[REDACTED\]/g, ''));
      }
    } catch (e) { ctx.notes.push(`Cursor: could not read ${path.basename(file)} (${e.message})`); }
    // Your turns and the agent's message times, in clock order.
    const events = prompts.map(p => ({ ts: p.ts, text: p.text }));
    for (const t of (times && times.get(id)) || []) events.push({ ts: t });
    events.sort((a, b) => a.ts - b.ts);
    for (const e of events) { if (e.text !== undefined) addPrompt(ctx, S, e.ts, e.text); else touch(ctx, S, e.ts); }
    for (const r of replies) addReply(ctx, S, 0, r, null);
    finish(ctx, S);
    if (onFile) onFile();
  }
  // Chats that exist in Cursor's database but have no transcript file: time only, no prompts.
  if (times) for (const [id, ts] of times) {
    if (!claim(ctx, 'cursor', id)) continue;
    const S = newSession('cursor', id, null);
    for (const t of ts) touch(ctx, S, t);
    finish(ctx, S);
  }
  return files.length;
}

// ====================== ChatGPT data export ======================
// chatgpt.com > Settings > Data controls > Export data. Each conversation holds a `mapping` of
// nodes; a node's message has author.role, create_time (seconds) and content.parts.
export function scanChatGPT(ctx, input) {
  const { conversations } = loadChatExport(input);
  if (!Array.isArray(conversations)) throw new Error('conversations.json is not a list of chats');
  let read = 0;
  for (const c of conversations) {
    if (!c || !c.mapping) continue;
    const id = c.conversation_id || c.id || String(c.create_time);
    if (!claim(ctx, 'chatgpt', id)) continue;
    const S = newSession('chatgpt', id, null);
    const msgs = Object.values(c.mapping).map(n => n && n.message).filter(m => m && m.author && m.create_time)
      .sort((a, b) => a.create_time - b.create_time);
    for (const m of msgs) {
      if (m.metadata && m.metadata.is_visually_hidden_from_conversation) continue;
      const parts = m.content && Array.isArray(m.content.parts) ? m.content.parts.filter(p => typeof p === 'string').join('\n') : (m.content && typeof m.content.text === 'string' ? m.content.text : '');
      const ts = Math.round(m.create_time * 1000);
      if (m.author.role === 'user') addPrompt(ctx, S, ts, parts);
      else if (m.author.role === 'assistant') { if (m.metadata && m.metadata.model_slug) S.model = m.metadata.model_slug; addReply(ctx, S, ts, parts, m.id); }
    }
    if (S.start) read++;
    finish(ctx, S);
  }
  extraFor(ctx, 'chatgpt').files += read;
  return { seen: conversations.length, read };
}

// ====================== Import folder (any other tool, or another computer) ======================
// One JSON object per line:
//   {"tool":"grokbot","session":"abc","ts":"2026-03-04T09:15:00Z","role":"user","text":"..."}
//   {"tool":"grokbot","session":"abc","ts":"2026-03-04T09:15:40Z","role":"assistant","text":"...","model":"grok-5"}
// For a tool that can only report totals per chat, one summary row per chat:
//   {"tool":"grokbot","session":"abc","role":"summary","start":"2026-03-04T09:15:00Z","end":"2026-03-04T10:02:00Z","prompts":14,"messages":29}
// For a tool that only exposes usage events (one row per model request, no text):
//   {"tool":"grokbot","session":"abc","role":"event","ts":"2026-03-04T09:15:12Z","tokens":4210,"model":"grok-5"}
// An assistant row may carry "words": 812 in place of "text" when you do not want to store the reply.
// Optional on any row: "cwd" (project folder), "meta": true (activity that is not a typed prompt),
// "sub": true (the session belongs to a helper agent, so only its tokens count).
const toMs = v => (typeof v === 'number' ? (v < 1e12 ? v * 1000 : v) : Date.parse(v));

export async function scanImport(ctx, dir, onFile) {
  const files = fs.statSync(dir).isDirectory() ? walk(dir, n => n.endsWith('.jsonl')) : [dir];
  let rows = 0;
  for (const file of files) {
    const open = new Map(); // session id -> session, or null when it was already counted elsewhere
    try {
      for await (const l of linesOf(file)) {
        if (!l || l[0] !== '{') continue;
        let o; try { o = JSON.parse(l); } catch { continue; }
        const tool = String(o.tool || 'other').toLowerCase().replace(/[^a-z0-9]/g, '');
        const sid = String(o.session || o.session_id || path.basename(file, '.jsonl'));
        const key = tool + ':' + sid;
        if (!open.has(key)) open.set(key, claim(ctx, tool, sid) ? newSession(tool, sid, o.cwd || null) : null);
        const S = open.get(key); if (!S) continue;
        rows++;
        if (o.cwd && !S.cwd) S.cwd = o.cwd;
        if (o.model) S.model = String(o.model);
        if (o.tokens) S.tokens += Number(o.tokens) || 0;
        if (o.role === 'event' && o.model) inc(extraFor(ctx, tool).models, String(o.model));
        if (o.role === 'summary') {
          const start = toMs(o.start), end = toMs(o.end) || start, msgs = Math.max(1, Number(o.messages) || Number(o.prompts) || 1);
          if (!touch(ctx, S, start)) continue;
          // Active time is unknown here, so count the chat's span, capped at one idle gap per message.
          const span = Math.min(Math.max(0, end - start), msgs * GAP_CAP_MS);
          for (let t = start + 60000; t <= start + span; t += 60000) touch(ctx, S, t);
          const n = Math.max(0, Number(o.prompts) || 0), d = new Date(start), dk = dayKey(d);
          S.tally.prompts += n; S.prompts += n; inc(S.tally.days, dk, n); inc(S.tally.hours, d.getHours(), n); inc(S.tally.weekdays, d.getDay(), n);
          S.days.add(dk);
          const replies = Math.max(0, (Number(o.messages) || 0) - n);
          ctx.A.assistantTurns += replies; S.msgs += replies; day(ctx, dk).msgs += replies;
          continue;
        }
        const ts = toMs(o.ts ?? o.timestamp);
        if (o.sub) S.sub = true; // a helper agent's session: its time and prompts are not the person's
        if (o.meta) touch(ctx, S, ts);
        else if (o.role === 'user') addPrompt(ctx, S, ts, o.text);
        else if (o.role === 'assistant') { addReply(ctx, S, ts, o.text, null); if (!o.text && o.words) ctx.A.claudeWords += Number(o.words) || 0; }
        else touch(ctx, S, ts);
      }
    } catch (e) { ctx.notes.push(`Import: could not read ${path.basename(file)} (${e.message})`); }
    for (const S of open.values()) if (S) { extraFor(ctx, S.tool).files++; finish(ctx, S); }
    if (onFile) onFile();
  }
  return { files: files.length, rows };
}
