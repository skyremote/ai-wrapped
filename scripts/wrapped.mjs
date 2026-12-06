#!/usr/bin/env node
// AI Wrapped: reads the history your AI tools keep on this computer (Claude Code, Codex, Cursor),
// plus any exports you point it at (ChatGPT, claude.ai) and an import folder for everything else,
// and builds a Wrapped-style story page. Everything stays on this computer.
//
//   node wrapped.mjs [--year 2026] [--name Alex] [--out <dir>] [--no-open]
//                    [--chat <claude.ai export>] [--chatgpt <ChatGPT export>]
//                    [--claude-dir <dir>] [--codex-dir <dir>] [--cursor-dir <dir>]   (repeatable: other computers' copies)
//                    [--import <folder of .jsonl>] [--merge <file from --export>] [--export <file>]
//                    [--dictation-dir <dir>] [--skip codex,cursor,dictation] [--keep-automated]
//
// Built on Claude Wrapped by Nate Herk (MIT).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { execSync, spawn } from 'node:child_process';
import { scanChatExport } from './chat-export.mjs';
import { AUTO_MIN_SESSIONS, applyTally, toolName } from './common.mjs';
import { makeCtx, scanCodex, scanCursor, scanChatGPT, scanImport } from './tools.mjs';
import { scanDictation, addDictation } from './dictation.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL = path.resolve(HERE, '..');

// ---------- args ----------
const argv = process.argv.slice(2);
const arg = (name, def) => { const i = argv.indexOf('--' + name); return i === -1 ? def : (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : true); };
const args = name => argv.flatMap((a, i) => (a === '--' + name && argv[i + 1] && !argv[i + 1].startsWith('--') ? [argv[i + 1]] : []));
const YEAR = Number(arg('year', new Date().getFullYear()));
const OPEN = !argv.includes('--no-open');
const KEEP_AUTO = argv.includes('--keep-automated');
const CHAT = (v => (v && v !== true ? String(v) : null))(arg('chat', null));
const SKIP = new Set(String(arg('skip', '') === true ? '' : arg('skip', '')).split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
const OUT_DIR = path.resolve(String(arg('out', path.join(os.homedir(), 'ai-wrapped'))));
const EXPORT = (v => (v && v !== true ? path.resolve(String(v)) : null))(arg('export', null));
const home = os.homedir();
const dirs = (first, more) => [...new Set([first, ...more].filter(Boolean).map(d => path.resolve(String(d).replace(/^~(?=$|[\\/])/, home))))].filter(d => fs.existsSync(d));
const CLAUDE_DIRS = SKIP.has('claude') ? [] : dirs(process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), args('claude-dir'));
const CODEX_DIRS = SKIP.has('codex') ? [] : dirs(process.env.CODEX_HOME || path.join(home, '.codex'), args('codex-dir'));
const CURSOR_DIRS = SKIP.has('cursor') ? [] : dirs(path.join(home, '.cursor'), args('cursor-dir'));
const DICTATION_DIRS = SKIP.has('dictation') ? [] : dirs(path.join(home, 'Documents', 'superwhisper', 'recordings'), args('dictation-dir'));
const CHATGPT = args('chatgpt'), IMPORTS = args('import'), MERGES = args('merge');
const log = (...a) => process.stderr.write(a.join(' ') + '\n');

// ---------- find Claude Code transcripts ----------
function walk(dir, out) {
  let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.jsonl')) {
      try { const st = fs.statSync(p); if (new Date(st.mtimeMs).getFullYear() >= YEAR) out.push({ p, size: st.size }); } catch {}
    }
  }
  return out;
}
const groups = [];
const seenRel = new Set(); // the same transcript reached through two folders counts once
for (const cd of CLAUDE_DIRS) {
  const projectsDir = path.join(cd, 'projects');
  for (const d of (fs.existsSync(projectsDir) ? fs.readdirSync(projectsDir, { withFileTypes: true }) : [])) {
    if (!d.isDirectory()) continue;
    const files = walk(path.join(projectsDir, d.name), []).filter(f => { const k = path.basename(f.p) + ':' + f.size; if (seenRel.has(k)) return false; seenRel.add(k); return true; });
    if (files.length) groups.push({ files, size: files.reduce((a, f) => a + f.size, 0) });
  }
}
const totalFiles = groups.reduce((a, g) => a + g.files.length, 0);
const totalBytes = groups.reduce((a, g) => a + g.size, 0);
log(`AI Wrapped ${YEAR}`);
if (totalFiles) log(`  Claude Code: reading ${totalFiles} session files (${(totalBytes / 1e9).toFixed(2)} GB) from ${CLAUDE_DIRS.map(d => path.join(d, 'projects')).join(', ')}`);
const noHistory = () => {
  log(`\nNo AI sessions from ${YEAR} were found on this computer, so there's nothing to wrap yet.`);
  log(`Use Claude Code, Codex or Cursor for a few days and run this again. Older years: add --year ${YEAR - 1}.`);
  log(`Chat app user? Export your data (claude.ai: Settings > Privacy > Export data, chatgpt.com: Settings > Data controls > Export data) and add --chat <zip> or --chatgpt <zip>.`);
  process.exit(2);
};

// ---------- scan Claude Code in parallel (one project folder never splits across workers) ----------
const nWorkers = Math.max(1, Math.min(8, (os.cpus()?.length || 2) - 1, groups.length));
const buckets = Array.from({ length: nWorkers }, () => ({ files: [], size: 0 }));
groups.sort((a, b) => b.size - a.size);
for (const g of groups) { const b = buckets.reduce((m, x) => (x.size < m.size ? x : m)); b.files.push(...g.files.map(f => f.p)); b.size += g.size; }

const t0 = Date.now();
let doneFiles = 0, lastPct = 0;
const N_MIN = 367 * 1440;
const maps = {}; // tool -> wall-clock minutes with that tool active
const mapFor = t => (maps[t] ||= new Uint8Array(N_MIN));
const orInto = (dst, src) => { for (let i = 0; i < dst.length; i++) dst[i] |= src[i]; };
const parts = await Promise.all(buckets.filter(b => b.files.length).map(b => new Promise((resolve, reject) => {
  const w = new Worker(path.join(HERE, 'scan-worker.mjs'), { workerData: { files: b.files, year: YEAR } });
  w.on('message', m => {
    if (m.progress) {
      doneFiles++;
      const pct = Math.floor((doneFiles / totalFiles) * 10) * 10;
      if (pct > lastPct) { lastPct = pct; log(`    ${pct}%`); }
    } else if (m.done) { orInto(mapFor('claude'), m.minuteMap); resolve(m.done); }
  });
  w.on('error', reject);
})));
if (totalFiles) log(`    scanned in ${((Date.now() - t0) / 1000).toFixed(1)}s`);

// ---------- merge ----------
function mergeAgg(acc, p) {
  for (const [k, v] of Object.entries(p)) {
    if (typeof v === 'number') acc[k] = (acc[k] || 0) + v;
    else if (Array.isArray(v) && k === 'sessions') acc[k] = (acc[k] || []).concat(v);
    else if (Array.isArray(v)) acc[k] = (acc[k] || new Array(v.length).fill(0)).map((x, i) => x + v[i]);
    else if (k === 'firstPrompt') { if (v && (!acc[k] || v.ts < acc[k].ts)) acc[k] = v; }
    else if (k === 'longestPrompt') { if (v && (!acc[k] || v.words > acc[k].words)) acc[k] = v; }
    else if (v && typeof v === 'object') {
      acc[k] ||= {};
      for (const [kk, vv] of Object.entries(v)) {
        if (typeof vv === 'number') acc[k][kk] = (acc[k][kk] || 0) + vv;
        else { const t = (acc[k][kk] ||= {}); for (const [a, b] of Object.entries(vv)) t[a] = (t[a] || 0) + b; }
      }
    }
  }
  return acc;
}
const A = parts.reduce(mergeAgg, {});
A.hours ||= new Array(24).fill(0); A.weekdays ||= new Array(7).fill(0);
A.prompts ||= 0; A.sessions ||= []; A.days ||= {}; A.models ||= {};
const pad = n => (n < 10 ? '0' + n : '' + n);
const dayKey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
// Days that have a Claude Code transcript. history.jsonl only fills the days that do not.
const claudeDays = new Set(Object.keys(A.days).filter(k => A.days[k].msgs));

// ---------- the other tools ----------
const ctx = makeCtx(YEAR);
const extra = ctx.extra; // tool -> { tokens, models, files }
const timed = async (label, fn) => { const t = Date.now(); try { const r = await fn(); log(`  ${label}${r ? ': ' + r : ''} (${((Date.now() - t) / 1000).toFixed(1)}s)`); } catch (e) { log(`  ${label}: could not be read (${e.message})`); } };
for (const d of CODEX_DIRS) await timed(`Codex, ${d}`, async () => `${await scanCodex(ctx, d)} session files`);
for (const d of CURSOR_DIRS) await timed(`Cursor, ${d}`, async () => `${await scanCursor(ctx, d)} transcripts`);
for (const f of CHATGPT) await timed(`ChatGPT export, ${f}`, async () => { const r = scanChatGPT(ctx, f); if (!r.read) throw new Error(`${r.seen} chats in the file, none from ${YEAR} could be read`); return `${r.read} chats from ${YEAR}`; });
for (const d of IMPORTS) await timed(`Import, ${d}`, async () => { const r = await scanImport(ctx, d); return `${r.rows.toLocaleString()} rows in ${r.files} files`; });
for (const n of ctx.notes) log('  note: ' + n);
mergeAgg(A, ctx.A);
for (const [t, m] of Object.entries(ctx.maps)) orInto(mapFor(t), m);

// ---------- claude.ai chat export (optional) ----------
let chat = null;
if (CHAT) {
  try {
    const t1 = Date.now();
    const r = scanChatExport(CHAT, YEAR);
    if (!r.chat.conversations) {
      // The file was read but nothing in it was usable: say why instead of building an empty chat slide.
      const sn = r.seen, yrs = Object.keys(sn.years).sort().reverse();
      if (!sn.conversations) log(`\nThe chat export has no conversations in it.`);
      else if (!sn.inYear && yrs.length) log(`\nThe chat export has ${sn.conversations.toLocaleString()} chats, but none from ${YEAR}. It has chats from ${yrs.join(', ')}. Try --year ${yrs[0]}.`);
      else {
        log(`\nThe chat export has ${sn.conversations.toLocaleString()} chats and ${sn.messages.toLocaleString()} messages, but none could be read as your prompts. The export format may have changed.`);
        log(`  chat fields: ${(sn.convKeys || []).join(', ') || 'none'}`);
        log(`  message fields: ${(sn.msgKeys || []).join(', ') || 'none'}`);
      }
      throw new Error('nothing to add from it');
    }
    for (const s of r.agg.sessions || []) s.tool = 'claudeapp';
    mergeAgg(A, r.agg);
    orInto(mapFor('claudeapp'), r.minuteMap);
    chat = r.chat;
    log(`  claude.ai export: ${chat.conversations.toLocaleString()} chats from ${YEAR} read in ${((Date.now() - t1) / 1000).toFixed(1)}s`);
  } catch (e) {
    log(`\nCouldn't read the claude.ai export: ${e.message}`);
    log('Continuing with the rest of your history.');
  }
}

// ---------- typed prompts Claude Code keeps outside transcripts (history.jsonl) ----------
// Kept as timestamps so they can travel in an --export file without the prompt text.
const history = []; // { ts, text?, project? }
{
  const seen = new Set();
  for (const cd of CLAUDE_DIRS) {
    try {
      for (const l of fs.readFileSync(path.join(cd, 'history.jsonl'), 'utf8').split('\n')) {
        if (!l) continue;
        let o; try { o = JSON.parse(l); } catch { continue; }
        const t = String(o.display || '').trim();
        if (!t || new Date(o.timestamp).getFullYear() !== YEAR) continue;
        const k = o.timestamp + ':' + t.length; if (seen.has(k)) continue; seen.add(k);
        history.push({ ts: Number(o.timestamp), text: t.replace(/\s+/g, ' ').slice(0, 160), project: o.project ? path.basename(o.project) : null });
      }
    } catch {}
  }
}
const statsDaily = [];
for (const cd of CLAUDE_DIRS) { try { statsDaily.push(...(JSON.parse(fs.readFileSync(path.join(cd, 'stats-cache.json'), 'utf8')).dailyActivity || [])); } catch {} }

// ---------- dictation (words spoken instead of typed; kept apart from AI hours) ----------
const dictation = scanDictation(YEAR, DICTATION_DIRS);
if (dictation.recordings) log(`  Dictation: ${dictation.recordings.toLocaleString()} recordings, ${dictation.words.toLocaleString()} words`);

// ---------- other computers (--merge files written by --export) ----------
const b64map = m => zlib.gzipSync(Buffer.from(m.buffer, m.byteOffset, m.byteLength)).toString('base64');
for (const f of MERGES) {
  try {
    const m = JSON.parse(fs.readFileSync(path.resolve(f), 'utf8'));
    if (m.kind !== 'ai-wrapped-export' || m.year !== YEAR) throw new Error(m.kind !== 'ai-wrapped-export' ? 'not an AI Wrapped export file' : `it is for ${m.year}, not ${YEAR}`);
    mergeAgg(A, m.A);
    for (const [t, b] of Object.entries(m.maps || {})) orInto(mapFor(t), new Uint8Array(zlib.gunzipSync(Buffer.from(b, 'base64'))));
    for (const [t, e] of Object.entries(m.extra || {})) { const x = (extra[t] ||= { tokens: 0, models: {}, files: 0 }); x.tokens += e.tokens || 0; x.files += e.files || 0; for (const [k, n] of Object.entries(e.models || {})) x.models[k] = (x.models[k] || 0) + n; }
    for (const k of m.claudeDays || []) claudeDays.add(k);
    for (const h of m.history || []) history.push({ ts: h, remote: true });
    addDictation(dictation, m.dictation);
    log(`  merged ${path.basename(f)}: ${(m.A.sessions || []).length.toLocaleString()} sessions from another computer`);
  } catch (e) { log(`  --merge ${f}: skipped (${e.message})`); }
}

// ---------- one session, one count ----------
{
  const seen = new Set();
  A.sessions = A.sessions.filter(s => { s.tool ||= s.entry === 'claude.ai' ? 'claudeapp' : 'claude'; if (!s.id) return true; const k = s.tool + ':' + s.id; if (seen.has(k)) return false; seen.add(k); return true; });
  // Opening prompts are compared as hashes, so an --export file never carries prompt text.
  for (const s of A.sessions) if (s.firstKey && !/^h:/.test(s.firstKey)) s.firstKey = 'h:' + crypto.createHash('sha1').update(s.firstKey).digest('hex').slice(0, 16);
  for (const s of A.sessions) if (s.tool === 'claude' && s.tally) for (const k of Object.keys(s.tally.days)) claudeDays.add(k);
}

// ---------- --export: this computer's history as one file, for --merge on another computer ----------
if (EXPORT) {
  const strip = s => ({ ...s, cwd: null, project: 'Another computer', tally: s.tally ? { ...s.tally, first: null } : undefined });
  const out = { kind: 'ai-wrapped-export', version: 1, year: YEAR, host: os.hostname(), generatedAt: new Date().toISOString(),
    A: { ...A, sessions: A.sessions.map(strip), firstPrompt: null }, maps: Object.fromEntries(Object.entries(maps).map(([t, m]) => [t, b64map(m)])),
    extra, dictation, claudeDays: [...claudeDays], history: history.filter(h => !h.remote).map(h => h.ts) };
  fs.mkdirSync(path.dirname(EXPORT), { recursive: true });
  fs.writeFileSync(EXPORT, JSON.stringify(out));
  log(`\nExported ${A.sessions.length.toLocaleString()} sessions to ${EXPORT}`);
  log('It holds counts and times only: no prompt text, no project names. On your main computer, add --merge <this file>.');
  console.log(EXPORT);
  process.exit(0);
}

// ---------- scheduled and scripted runs ----------
// The same opening prompt in many sessions is a cron job or a script, not the person. Those
// sessions keep their hours (the AI did work) but their prompts and skills are left out.
const keyCount = {};
for (const s of A.sessions) if (s.firstKey) keyCount[s.firstKey] = (keyCount[s.firstKey] || 0) + 1;
const automation = { sessions: 0, prompts: 0 };
for (const s of A.sessions) {
  s.auto = !KEEP_AUTO && !!s.firstKey && keyCount[s.firstKey] >= AUTO_MIN_SESSIONS;
  if (s.auto) { automation.sessions++; automation.prompts += s.tally?.prompts || s.prompts || 0; s.prompts = 0; }
  else applyTally(A, s);
}
if (automation.sessions) log(`  left out ${automation.sessions.toLocaleString()} scheduled or scripted sessions (${automation.prompts.toLocaleString()} prompts). --keep-automated counts them.`);

// ---------- fill days that have typed prompts but no transcript ----------
let extraDays = 0, extraPrompts = 0;
const historyDays = new Set();
for (const h of history) {
  const d = new Date(h.ts);
  const k = dayKey(d);
  if (claudeDays.has(k)) continue;
  const dd = (A.days[k] ||= { prompts: 0, msgs: 0, minutes: 0, tokens: 0, sessions: 0, history: true });
  dd.prompts++; A.prompts++; extraPrompts++; historyDays.add(k);
  A.hours[d.getHours()]++; A.weekdays[d.getDay()]++;
  if (h.text && (!A.firstPrompt || h.ts < A.firstPrompt.ts)) A.firstPrompt = { ts: h.ts, text: h.text, project: h.project };
}
for (const a of statsDaily) {
  if (!a.date?.startsWith(String(YEAR)) || claudeDays.has(a.date)) continue;
  const dd = (A.days[a.date] ||= { prompts: 0, msgs: 0, minutes: 0, tokens: 0, sessions: 0, history: true });
  if (!dd.sessions && a.sessionCount) { dd.sessions = a.sessionCount; A.extraSessions = (A.extraSessions || 0) + a.sessionCount; }
  if (!dd.msgs && a.messageCount) dd.msgs = Math.round(a.messageCount / 2);
}
for (const k of Object.keys(A.days)) if (A.days[k].history) extraDays++;
// Claude Code coverage, before chats fill in the rest of the year.
const codeDayKeys = [...new Set([...claudeDays, ...historyDays])].sort();
if (!A.prompts) noHistory();

// ---------- models & value ----------
const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
function prettyModel(id) {
  const s = id.replace(/^claude-/, '').replace(/-\d{8}$/, '').replace(/\[.*\]$/, '');
  let m = s.match(/^(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2}))?(?:-|$)/);
  if (m) return { family: m[1], ver: Number(m[2] + '.' + (m[3] || 0)), name: `${cap(m[1])} ${m[2]}${m[3] ? '.' + m[3] : ''}` };
  m = s.match(/^(\d+)(?:-(\d))?-(opus|sonnet|haiku)/);
  if (m) return { family: m[3], ver: Number(m[1] + '.' + (m[2] || 0)), name: `${cap(m[3])} ${m[1]}${m[2] ? '.' + m[2] : ''}` };
  return { family: 'other', ver: 0, name: id };
}
// USD per million tokens: [input, output, cache read]. Cache writes are billed at 1.25x input.
function price(family, v) {
  switch (family) {
    case 'fable': case 'mythos': return v >= 5.2 ? [8, 40, 0.2] : v >= 5.1 ? [10, 50, 0.25] : [10, 50, 1];
    case 'opus': return v >= 5.5 ? [4, 20, 0.2] : v >= 4.5 ? [5, 25, 0.5] : [15, 75, 1.5];
    case 'sonnet': return v >= 5.5 ? [2, 10, 0.1] : v >= 5 ? [2, 10, 0.2] : [3, 15, 0.3];
    case 'haiku': return v >= 5.5 ? [0.1, 0.5, 0.01] : v >= 4.5 ? [1, 5, 0.1] : v >= 3.5 ? [0.8, 4, 0.08] : [0.25, 1.25, 0.03];
    default: return [3, 15, 0.3];
  }
}
const modelRows = {};
let usd = 0, tokIn = 0, tokOut = 0, tokCR = 0, tokCW = 0;
for (const [id, m] of Object.entries(A.models)) {
  const pm = prettyModel(id);
  const [pi, po, pr] = price(pm.family, pm.ver);
  const cost = (m.input * pi + m.output * po + m.cacheRead * pr + m.cacheWrite * pi * 1.25) / 1e6;
  usd += cost; tokIn += m.input; tokOut += m.output; tokCR += m.cacheRead; tokCW += m.cacheWrite;
  const r = (modelRows[pm.name] ||= { name: pm.name, family: pm.family, msgs: 0, tokens: 0, output: 0, usd: 0 });
  r.msgs += m.msgs; r.tokens += m.input + m.output + m.cacheRead + m.cacheWrite; r.output += m.output; r.usd += cost;
}
const totalMsgs = Object.values(modelRows).reduce((a, r) => a + r.msgs, 0) || 1;
const models = Object.values(modelRows).sort((a, b) => b.msgs - a.msgs)
  .map(r => ({ ...r, share: r.msgs / totalMsgs, usd: Math.round(r.usd) }));

// ---------- days, streaks, time ----------
const activeDayKeys = Object.keys(A.days).filter(k => A.days[k].prompts || A.days[k].msgs).sort();
let longest = 0, run = 0, prev = null, longestEnd = null;
for (const k of activeDayKeys) {
  const d = new Date(k + 'T12:00:00');
  run = prev && Math.round((d - prev) / 864e5) === 1 ? run + 1 : 1;
  if (run > longest) { longest = run; longestEnd = k; }
  prev = d;
}
const activeMinutes = A.sessions.reduce((a, s) => a + s.activeMin, 0); // Claude-time, parallel sessions add up
// Wall-clock time: a minute with two tools running counts once.
const wall = new Uint8Array(N_MIN);
for (const m of Object.values(maps)) orInto(wall, m);
let wallMinutes = 0; const wallByDay = {};
const Y0 = new Date(YEAR, 0, 1).getTime();
for (let i = 0; i < wall.length; i++) if (wall[i]) { wallMinutes++; const k = dayKey(new Date(Y0 + i * 60000)); wallByDay[k] = (wallByDay[k] || 0) + 1; }
const tokenDays = activeDayKeys.filter(k => A.days[k].tokens > 0).length || 1;
const biggest = activeDayKeys.reduce((b, k) => (!b || A.days[k].prompts > A.days[b].prompts ? k : b), null);
const sessionsMain = A.sessions.filter(s => s.prompts > 0);
const longestSession = sessionsMain.reduce((b, s) => (!b || s.activeMin > b.activeMin ? s : b), null);
const sortedLens = sessionsMain.map(s => s.activeMin).sort((a, b) => a - b);
const medianSession = sortedLens.length ? sortedLens[Math.floor(sortedLens.length / 2)] : 0;

// ---------- projects, use cases, tools ----------
const projMap = {};
for (const s of sessionsMain) {
  const name = s.project || 'unknown';
  const p = (projMap[name] ||= { name, minutes: 0, sessions: 0, prompts: 0 });
  p.minutes += s.activeMin; p.sessions++; p.prompts += s.prompts;
}
const projects = Object.values(projMap).sort((a, b) => b.minutes - a.minutes || b.prompts - a.prompts);
const caseMap = {};
for (const s of sessionsMain) { const c = (caseMap[s.cat] ||= { name: s.cat, sessions: 0, prompts: 0 }); c.sessions++; c.prompts += s.prompts; }
const caseTotal = sessionsMain.reduce((a, s) => a + s.prompts, 0) || 1;
const useCases = Object.values(caseMap).sort((a, b) => b.prompts - a.prompts).map(c => ({ ...c, share: c.prompts / caseTotal }));
const top = (o, n = 10) => Object.entries(o || {}).sort((a, b) => b[1] - a[1]).slice(0, n).map(([name, count]) => ({ name, count }));
const toolTotal = Object.values(A.tools || {}).reduce((a, b) => a + b, 0);
const langTotal = Object.values(A.langs || {}).reduce((a, b) => a + b, 0) || 1;
const langs = top(A.langs, 8).map(l => ({ ...l, share: l.count / langTotal }));

// ---------- percentile (estimate) ----------
// Benchmark: Anthropic's Claude Code cost docs say the average is about $13 per developer per
// active day, under $30 for 90% of users. Modeled as a log-normal with median $8.33, sigma 1.0.
function phi(z) { const t = 1 / (1 + 0.2316419 * Math.abs(z)); const d = 0.3989423 * Math.exp(-z * z / 2); const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274)))); return z > 0 ? 1 - p : p; }
const perDay = usd / tokenDays;
const topRaw = perDay > 0 ? (1 - phi((Math.log(perDay) - Math.log(8.33)) / 1.0)) * 100 : 100;
const BUCKETS = [0.01, 0.1, 0.5, 1, 2, 3, 5, 10, 15, 20, 25, 30, 40, 50];
const topPct = BUCKETS.find(b => topRaw <= b) ?? null;

// ---------- personality ----------
const T = A.tools || {};
const builds = (T.Edit || 0) + (T.Write || 0) + (T.MultiEdit || 0) + (T.NotebookEdit || 0);
const reads = (T.Read || 0) + (T.Grep || 0) + (T.Glob || 0) + (T.WebFetch || 0) + (T.WebSearch || 0) + (T.LS || 0);
const hoursTotal = A.hours.reduce((a, b) => a + b, 0) || 1;
const share = (from, to) => { let n = 0; for (let h = from; h !== to; h = (h + 1) % 24) n += A.hours[h]; return n / hoursTotal; };
const sessionsN = Math.max(1, sessionsMain.length);
const activeDaysN = Math.max(1, activeDayKeys.length);
const clamp = x => Math.max(0, Math.min(1, x));
const caseShare = name => (caseMap[name]?.prompts || 0) / caseTotal;
const traits = {
  build: builds / Math.max(1, builds + reads),
  night: share(21, 4),
  early: share(5, 10),
  delegate: clamp((A.subagentsSpawned || 0) / sessionsN / 3),
  marathon: clamp(medianSession / 90),
  polite: clamp(((A.please || 0) + (A.thanks || 0)) / Math.max(1, A.prompts) / 0.25),
  toolsmith: clamp((((T.Skill || 0) + (T.MCP || 0)) / Math.max(1, toolTotal)) / 0.08 + (A.slashPrompts || 0) / Math.max(1, A.prompts) * 2),
  shipper: clamp((A.gitCommits || 0) / activeDaysN / 3),
  research: reads / Math.max(1, builds + reads),
  variety: clamp(projects.length / 25),
  speed: clamp(sessionsN / activeDaysN / 8),
};
const ARCHETYPES = [
  { key: 'architect', name: 'The Architect', score: traits.build * 0.6 + traits.marathon * 0.4, colors: ['#FF6B35', '#FFD23F'],
    tagline: 'You came to build, and you built a lot.', desc: 'Most of your Claude time went into making things: new files, big edits, whole systems. You think in blueprints and let Claude lay the bricks.' },
  { key: 'owl', name: 'The Night Owl', score: traits.night * 1.6, colors: ['#5B2EFF', '#00E5FF'],
    tagline: 'Your best ideas show up after dark.', desc: 'A big share of your prompts landed after 9 PM. While everyone else slept, you and Claude were shipping.' },
  { key: 'lark', name: 'The Early Bird', score: traits.early * 1.4, colors: ['#FFB703', '#FF5D8F'],
    tagline: 'Coffee, then Claude.', desc: 'You get your best work done before most people open their laptops. Your mornings are where the magic happens.' },
  { key: 'delegator', name: 'The Delegator', score: traits.delegate * 1.1, colors: ['#00C2A8', '#B4FF39'],
    tagline: 'Why do it alone when you can run a team?', desc: 'You spun up subagents like a manager with an unlimited hiring budget. You run Claude like a team, not a chat.' },
  { key: 'shipper', name: 'The Shipper', score: traits.shipper, colors: ['#FF3D71', '#FFC93C'],
    tagline: 'If it is not committed, it did not happen.', desc: 'Your sessions end in commits. You treat Claude as a teammate who has to get things out the door.' },
  { key: 'toolsmith', name: 'The Toolsmith', score: traits.toolsmith * 0.9, colors: ['#7B2FF7', '#F72585'],
    tagline: 'You built the tools that build the things.', desc: 'Skills, slash commands, and connectors run your workflow. You have turned Claude into your own custom machine.' },
  { key: 'marathoner', name: 'The Marathoner', score: traits.marathon * 0.85, colors: ['#0EAD69', '#3BCEAC'],
    tagline: 'You do not start a session. You move in.', desc: 'Your sessions run long and deep. Once you pick up a problem, you stay with it until it is done.' },
  { key: 'speedrunner', name: 'The Speedrunner', score: (1 - traits.marathon) * 0.45 + traits.speed * 0.45, colors: ['#FF006E', '#3A86FF'],
    tagline: 'In, done, next.', desc: 'Lots of short, sharp sessions. You know exactly what you want, you ask for it, and you move on.' },
  { key: 'wordsmith', name: 'The Wordsmith', score: caseShare('Writing & content') * 1.8, colors: ['#E63946', '#F1FAEE'],
    tagline: 'Your keyboard has a voice.', desc: 'Scripts, posts, emails, and outlines. Claude was your writing partner more than your coding partner.' },
  { key: 'detective', name: 'The Detective', score: caseShare('Fixing bugs') * 1.8 + traits.research * 0.15, colors: ['#2EC4B6', '#CBF3F0'],
    tagline: 'No bug survives you.', desc: 'You spent the year hunting down what was broken and why. Error messages do not scare you. They tell you where to look.' },
  { key: 'explorer', name: 'The Explorer', score: traits.variety * 0.6 + traits.research * 0.3, colors: ['#FB8500', '#8ECAE6'],
    tagline: 'A new project every time you blink.', desc: 'You bounced across more projects than most people touch in a career. Curiosity is your operating system.' },
  { key: 'diplomat', name: 'The Diplomat', score: traits.polite * 0.8, colors: ['#FF8FAB', '#FFE5EC'],
    tagline: 'Manners, even with machines.', desc: 'You said please and thank you more than almost anyone. When the AI takes over, you are on the safe list.' },
];
const persona = ARCHETYPES.reduce((b, a) => (a.score > b.score ? a : b));
const runnerUp = ARCHETYPES.filter(a => a !== persona).reduce((b, a) => (a.score > b.score ? a : b));
const meanHour = A.hours.reduce((a, n, h) => a + n * h, 0) / hoursTotal;
const code = [
  traits.build >= 0.3 ? 'B' : 'R',
  (A.subagentsSpawned || 0) / sessionsN >= 0.5 ? 'D' : 'S',
  traits.night > traits.early || meanHour >= 15 ? 'O' : 'L',
  medianSession >= 20 ? 'M' : 'Q',
].join('');
const codeLegend = {
  B: ['Builder', 'You write more than you read.'], R: ['Reader', 'You explore before you touch anything.'],
  D: ['Delegator', 'You hand work to subagents.'], S: ['Solo', 'You and Claude, one on one.'],
  O: ['Owl', 'You peak late.'], L: ['Lark', 'You peak early.'],
  M: ['Marathon', 'Long, deep sessions.'], Q: ['Quick', 'Short, sharp sessions.'],
};

// ---------- the stack: one row per tool ----------
const stackMap = {};
const st = t => (stackMap[t] ||= { key: t, name: toolName(t), sessions: 0, prompts: 0, activeMin: 0, days: new Set(), wallMin: 0, tokens: 0, topModel: null });
for (const s of A.sessions) {
  const x = st(s.tool || 'claude');
  x.activeMin += s.activeMin || 0;
  if (s.auto || !(s.prompts > 0)) continue;
  x.sessions++; x.prompts += s.prompts;
  if (s.tally) for (const k of Object.keys(s.tally.days)) x.days.add(k); else x.days.add(dayKey(new Date(s.start)));
}
if (extraPrompts) { const x = st('claude'); x.prompts += extraPrompts; for (const k of historyDays) x.days.add(k); }
for (const [t, m] of Object.entries(maps)) {
  let n = 0; const wd = new Set();
  for (let i = 0; i < m.length; i++) if (m[i]) { n++; wd.add(Math.floor(i / 1440)); }
  if (n || stackMap[t]) { const x = st(t); x.wallMin = n; x.wallDays = wd.size; }
}
if (stackMap.claude) { stackMap.claude.tokens = tokIn + tokOut + tokCR + tokCW; stackMap.claude.topModel = models[0]?.name || null; }
for (const [t, e] of Object.entries(extra)) {
  if (!stackMap[t]) continue;
  stackMap[t].tokens += e.tokens || 0;
  const tm = Object.entries(e.models || {}).sort((a, b) => b[1] - a[1])[0];
  if (tm) stackMap[t].topModel = tm[0];
}
const stack = Object.values(stackMap).filter(x => x.prompts || x.wallMin)
  .map(x => ({ key: x.key, name: x.name, hours: Math.round(x.wallMin / 6) / 10, agentHours: Math.round(x.activeMin / 6) / 10, prompts: x.prompts, sessions: x.sessions, days: x.days.size || x.wallDays || 0, tokens: x.tokens, topModel: x.topModel }))
  .sort((a, b) => b.hours - a.hours || b.prompts - a.prompts);
const stackHours = stack.reduce((a, x) => a + x.hours, 0) || 1;
for (const x of stack) x.share = x.hours / stackHours;

// ---------- name ----------
let name = arg('name', null);
if (!name || name === true) {
  try { name = execSync('git config --global user.name', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim().split(/\s+/)[0]; } catch {}
  if (!name) { try { name = os.userInfo().username; } catch { name = 'You'; } }
  name = cap(String(name));
}

// ---------- assemble ----------
const heat = {};
for (const k of activeDayKeys) heat[k] = A.days[k].prompts || Math.max(1, Math.round((A.days[k].msgs || 0) / 4));
const peakHour = A.hours.indexOf(Math.max(...A.hours));
const fmtHour = h => `${h % 12 || 12} ${h < 12 ? 'AM' : 'PM'}`;
const clockLabel = peakHour >= 21 || peakHour < 4 ? 'Night Owl' : peakHour < 10 ? 'Early Bird' : peakHour < 13 ? 'Morning Builder' : peakHour < 18 ? 'Afternoon Grinder' : 'Evening Shipper';
const firstDay = activeDayKeys[0] || null;
const yearStart = `${YEAR}-01-01`;
const codeFirstDay = codeDayKeys[0] || null;
const coverageGap = codeFirstDay ? Math.round((new Date(codeFirstDay) - new Date(yearStart)) / 864e5) : 0;

const data = {
  version: 2, year: YEAR, name, generatedAt: new Date().toISOString(),
  stack, multi: stack.length > 1, automation,
  dictation: dictation.words ? { recordings: dictation.recordings, words: dictation.words, hours: Math.round(dictation.minutes / 6) / 10, days: dictation.days, sources: dictation.sources } : null,
  coverage: { firstDay, lastDay: activeDayKeys.at(-1) || null, codeFirstDay, partial: coverageGap > 20, fromHistoryDays: extraDays, files: totalFiles, chat: !!chat },
  totals: {
    sessions: sessionsMain.length + (A.extraSessions || 0), prompts: A.prompts || 0, replies: A.assistantTurns || 0,
    activeHours: Math.round(wallMinutes / 60), minutes: Math.round(wallMinutes), claudeHours: Math.round(activeMinutes / 60), activeDays: activeDayKeys.length, longestStreak: longest, streakEnd: longestEnd,
    tokens: tokIn + tokOut + tokCR + tokCW, input: tokIn, output: tokOut, cacheRead: tokCR, cacheWrite: tokCW,
    claudeWords: A.claudeWords || 0, promptWords: A.promptWords || 0, linesWritten: A.linesWritten || 0,
    filesTouched: A.filesTouched || 0, subagents: A.subagentsSpawned || 0, commits: A.gitCommits || 0, pushes: A.gitPushes || 0,
    webSearches: A.webSearches || 0, webFetches: A.webFetches || 0, toolCalls: toolTotal, projects: projects.length,
    versions: Object.keys(A.versions || {}).length, medianSessionMin: medianSession,
    chats: chat?.conversations || 0, codeSessions: sessionsMain.filter(s => s.entry !== 'claude.ai').length,
    stackHoursSum: Math.round(stack.reduce((a, x) => a + x.hours, 0)),
  },
  chat,
  value: { usd: Math.round(usd), perActiveDay: Math.round(perDay * 100) / 100, topPct, benchmark: 'Anthropic: about $13 per developer per active day, under $30 for 90% of users' },
  models: models.slice(0, 6),
  projects: projects.slice(0, 5).map(p => ({ name: p.name, hours: Math.round(p.minutes / 6) / 10, sessions: p.sessions, prompts: p.prompts })),
  skills: top(A.skills, 5), slash: top(A.slash, 5), tools: top(A.tools, 8),
  mcp: top(Object.fromEntries(Object.entries(A.mcp || {}).filter(([k]) => !/^[0-9a-f]{8}-[0-9a-f]{4}/i.test(k))), 5), agentTypes: top(A.agentTypes, 5),
  langs, useCases: useCases.slice(0, 8),
  clock: { hours: A.hours, peakHour, peakLabel: fmtHour(peakHour), label: clockLabel }, weekdays: A.weekdays,
  heat,
  biggestDay: biggest ? { date: biggest, prompts: A.days[biggest].prompts, hours: Math.round((wallByDay[biggest] || 0) / 6) / 10, claudeHours: Math.round(A.days[biggest].minutes / 6) / 10, sessions: A.days[biggest].sessions } : null,
  longestSession: longestSession ? { project: longestSession.project, minutes: longestSession.activeMin, date: dayKey(new Date(longestSession.start)), prompts: longestSession.prompts } : null,
  receipts: {
    absolutelyRight: A.absolutelyRight || 0, greatQuestion: A.greatQuestion || 0, please: A.please || 0, thanks: A.thanks || 0,
    sorry: A.sorry || 0, swears: A.swears || 0, pushback: A.pushback || 0, interrupts: A.interrupts || 0, allCaps: A.allCaps || 0,
    questions: A.questions || 0, wow: A.wow || 0,
  },
  firstPrompt: A.firstPrompt ? { date: dayKey(new Date(A.firstPrompt.ts)), text: A.firstPrompt.text, project: A.firstPrompt.project } : null,
  entrypoints: A.entrypoints || {},
  personality: { key: persona.key, name: persona.name, tagline: persona.tagline, desc: persona.desc, colors: persona.colors, runnerUp: runnerUp.name,
    code, legend: code.split('').map(c => ({ letter: c, word: codeLegend[c][0], line: codeLegend[c][1] })),
    traits: [
      { label: 'Builder', value: traits.build }, { label: 'Night owl', value: traits.night },
      { label: 'Delegator', value: traits.delegate }, { label: 'Marathoner', value: traits.marathon },
    ] },
};

// ---------- render ----------
fs.mkdirSync(OUT_DIR, { recursive: true });
const jsonPath = path.join(OUT_DIR, `ai-wrapped-${YEAR}.json`);
fs.writeFileSync(jsonPath, JSON.stringify(data, null, 2));
const tpl = fs.readFileSync(path.join(SKILL, 'assets', 'template.html'), 'utf8');
const html = tpl.replace('/*__WRAPPED_DATA__*/null', JSON.stringify(data).replace(/</g, '\\u003c'));
const htmlPath = path.join(OUT_DIR, `ai-wrapped-${YEAR}.html`);
fs.writeFileSync(htmlPath, html);

const t = data.totals;
log('');
log(`Done. ${t.prompts.toLocaleString()} prompts, ${t.activeHours.toLocaleString()} hours, ${t.activeDays} active days, top model ${models[0]?.name || 'n/a'}, personality ${persona.name}.`);
if (stack.length > 1) {
  log('');
  log('  tool                 hours   prompts   days');
  for (const x of stack) log(`  ${x.name.padEnd(18)} ${String(x.hours.toLocaleString()).padStart(7)} ${String(x.prompts.toLocaleString()).padStart(9)} ${String(x.days).padStart(6)}`);
  log(`  Hours overlap when two tools run at once, so the total above (${t.activeHours.toLocaleString()}) is lower than the sum of the rows.`);
}
if (chat) log(`Claude app: ${chat.conversations.toLocaleString()} chats, ${chat.messages.toLocaleString()} messages, ${chat.artifacts} artifacts.`);
if (data.dictation) log(`Dictation: ${data.dictation.words.toLocaleString()} words spoken over ${data.dictation.hours} hours (kept apart from the AI hours).`);
if (data.coverage.partial) log(`Note: your Claude Code history starts ${codeFirstDay}. Claude Code deletes transcripts after 30 days unless cleanupPeriodDays is raised.`);
console.log(htmlPath);

if (OPEN) {
  try {
    if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', htmlPath], { detached: true, stdio: 'ignore' }).unref();
    else if (process.platform === 'darwin') spawn('open', [htmlPath], { detached: true, stdio: 'ignore' }).unref();
    else spawn('xdg-open', [htmlPath], { detached: true, stdio: 'ignore' }).unref();
  } catch {}
}
