// Claude Wrapped: helpers shared by the Claude Code scanner and the claude.ai chat export reader.

export const GAP_CAP_MS = 10 * 60 * 1000; // idle gaps longer than this do not count as active time

// Use-case "genres", scored from the first prompts of each session or chat.
export const CATEGORIES = [
  ['Building apps & sites', /\b(build|app|website|site|landing page|component|frontend|front-end|react|next\.?js|ui|page|feature|implement|dashboard|game|prototype|mvp|extension)\b/g],
  ['Fixing bugs', /\b(bug|bugs|error|errors|fix|fixing|broken|crash|crashing|failing|fails|doesn'?t work|not working|issue|traceback|exception|stack trace|debug)\b/g],
  ['Automation & agents', /\b(automate|automation|workflow|n8n|zapier|make\.com|agent|agents|cron|schedule|scheduled|webhook|integration|mcp|pipeline|bot|scrape|scraper)\b/g],
  ['Writing & content', /\b(write|writing|rewrite|script|post|linkedin|email|copy|blog|article|caption|newsletter|youtube|outline|tweet|thread|hook|title|description|proposal)\b/g],
  ['Data & analysis', /\b(data|analy[sz]e|analysis|csv|spreadsheet|sheet|excel|chart|report|metrics|sql|database|numbers|stats|dashboard|forecast)\b/g],
  ['Research & learning', /\b(research|explain|what is|how does|how do|learn|compare|summari[sz]e|understand|teach|why does|find out)\b/g],
  ['Design & media', /\b(design|logo|thumbnail|image|images|video|animation|animate|color|font|style|brand|branding|figma|render|edit|photo|music)\b/g],
  ['DevOps & setup', /\b(deploy|deployment|install|setup|set up|config|configure|server|docker|git|github|vercel|netlify|env|ssh|vps|aws|domain|dns|ci)\b/g],
  ['Refactoring & cleanup', /\b(refactor|clean ?up|organi[sz]e|rename|simplify|restructure|reorgani[sz]e|migrate|migration|tidy)\b/g],
  ['Testing & review', /\b(test|tests|testing|review|audit|verify|check|qa|lint|coverage)\b/g],
];

export function categorize(text) {
  if (!text) return 'Everything else';
  const t = text.toLowerCase();
  let cat = null, best = 0;
  for (const [name, re] of CATEGORIES) { const m = t.match(re); if (m && m.length > best) { best = m.length; cat = name; } }
  return cat || 'Everything else';
}

export const pad = n => (n < 10 ? '0' + n : '' + n);
export const dayKey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const inc = (o, k, n = 1) => { o[k] = (o[k] || 0) + n; };

export function wordCount(s) {
  let n = 0, inWord = false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const ws = c === 32 || c === 10 || c === 9 || c === 13;
    if (!ws && !inWord) { n++; inWord = true; } else if (ws) inWord = false;
  }
  return n;
}

export function newAgg() {
  return {
    files: 0, bytes: 0, subagentFiles: 0,
    models: {},               // model -> { msgs, input, output, cacheRead, cacheWrite }
    tools: {}, skills: {}, slash: {}, mcp: {}, agentTypes: {}, langs: {},
    hours: new Array(24).fill(0), weekdays: new Array(7).fill(0),
    days: {},                 // YYYY-MM-DD -> { prompts, msgs, minutes, tokens, sessions }
    sessions: [],
    prompts: 0, promptWords: 0, slashPrompts: 0,
    please: 0, thanks: 0, sorry: 0, swears: 0, pushback: 0, allCaps: 0, questions: 0, wow: 0,
    interrupts: 0, absolutelyRight: 0, greatQuestion: 0, claudeWords: 0, assistantTurns: 0,
    gitCommits: 0, gitPushes: 0, webSearches: 0, webFetches: 0, subagentsSpawned: 0, todoUpdates: 0,
    linesWritten: 0, filesTouched: 0,
    entrypoints: {}, versions: {},
    firstPrompt: null, longestPrompt: null,
  };
}

// Counts one human prompt into the aggregate: words, the receipts, questions, and ALL CAPS.
// Returns the prompt's word count.
export function scorePrompt(A, prompt) {
  const words = wordCount(prompt);
  A.promptWords += words;
  const low = prompt.toLowerCase();
  if (/\b(please|pls|plz)\b/.test(low)) A.please++;
  if (/\b(thank you|thanks|thx|ty|appreciate it)\b/.test(low)) A.thanks++;
  if (/\b(sorry|my bad|apologies)\b/.test(low)) A.sorry++;
  if (/\b(wtf|wth|ffs|fuck\w*|shit\w*|damn\w*|goddamn|ugh+|bruh)\b/.test(low)) A.swears++;
  if (/\b(that'?s wrong|still (not|broken|doesn'?t|isn'?t)|not what i (asked|wanted)|doesn'?t work|try again|you broke|nope)\b/.test(low)) A.pushback++;
  if (/\b(wow|amazing|incredible|perfect|beautiful|love it|nailed it|awesome|insane)\b/.test(low)) A.wow++;
  if (prompt.includes('?')) A.questions++;
  const letters = prompt.replace(/[^A-Za-z]/g, '');
  if (letters.length >= 12 && letters.replace(/[^A-Z]/g, '').length / letters.length > 0.75) A.allCaps++;
  return words;
}

// Counts one Claude reply's text: words and the catchphrases.
export function scoreReply(A, text) {
  A.claudeWords += wordCount(text);
  if (/absolutely right/i.test(text)) A.absolutelyRight++;
  if (/great question/i.test(text)) A.greatQuestion++;
}

// ====================== AI Wrapped additions (multi-tool) ======================

// Tools this skill can read. `name` is how each one is shown on the slides.
export const TOOLS = {
  claude: 'Claude Code', claudeapp: 'Claude app', codex: 'Codex (ChatGPT)', chatgpt: 'ChatGPT',
  cursor: 'Cursor', grokbot: 'Grok Bot', gemini: 'Gemini', other: 'Other AI tools',
};
export const toolName = k => TOOLS[k] || (k ? k.charAt(0).toUpperCase() + k.slice(1) : 'Other AI tools');

// Text a tool stores as a "user" message that the person did not type.
const NOISE = ['<', 'Caveat:', '[Request interrupted', 'This session is being continued', 'Base directory for this skill:',
  '[Image:', 'Another Claude session sent a message', 'Stop hook feedback:'];
export const isSystemNoise = t => NOISE.some(p => t.startsWith(p));

// Key used to spot scheduled and scripted runs: the same opening prompt, sent in many sessions.
// Numbers are blanked so "run 12 of 40" and "run 13 of 40" match. Short openers ("hey") never count.
export function autoKey(text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim().toLowerCase().replace(/\d+/g, '#').slice(0, 160);
  return t.length >= 25 ? t : null;
}
export const AUTO_MIN_SESSIONS = 5; // an opening prompt seen in this many sessions is treated as automated

// Per-session tally of everything that comes from the person's prompts. It is merged into the
// aggregate only after scheduled runs are identified, so cron jobs do not pass as the person.
export function newTally() {
  return {
    prompts: 0, promptWords: 0, slashPrompts: 0,
    please: 0, thanks: 0, sorry: 0, swears: 0, pushback: 0, allCaps: 0, questions: 0, wow: 0,
    hours: {}, weekdays: {}, days: {}, skills: {}, slash: {}, entrypoints: {},
    first: null, longestWords: 0, longestTs: 0,
  };
}
const TALLY_NUMS = ['prompts', 'promptWords', 'slashPrompts', 'please', 'thanks', 'sorry', 'swears', 'pushback', 'allCaps', 'questions', 'wow'];
export function applyTally(A, s) {
  const P = s.tally; if (!P) return;
  for (const k of TALLY_NUMS) A[k] = (A[k] || 0) + (P[k] || 0);
  for (const [h, n] of Object.entries(P.hours)) A.hours[h] += n;
  for (const [d, n] of Object.entries(P.weekdays)) A.weekdays[d] += n;
  for (const [k, n] of Object.entries(P.days)) (A.days[k] ||= { prompts: 0, msgs: 0, minutes: 0, tokens: 0, sessions: 0 }).prompts += n;
  for (const f of ['skills', 'slash', 'entrypoints']) for (const [k, n] of Object.entries(P[f])) inc(A[f] ||= {}, k, n);
  if (P.first && (!A.firstPrompt || P.first.ts < A.firstPrompt.ts)) A.firstPrompt = P.first;
  if (P.longestWords && (!A.longestPrompt || P.longestWords > A.longestPrompt.words)) A.longestPrompt = { ts: P.longestTs, words: P.longestWords };
}

// Counts one typed prompt into a session. Shared by every reader.
export function tallyPrompt(S, ts, prompt, project) {
  const P = S.tally, d = new Date(ts), dk = dayKey(d);
  P.prompts++; S.prompts++;
  inc(P.days, dk); inc(P.hours, d.getHours()); inc(P.weekdays, d.getDay());
  const words = scorePrompt(P, prompt);
  if (S.textPrompts < 3) { S.text += ' ' + prompt.slice(0, 1500); S.textPrompts++; }
  if (S.firstKey === undefined) S.firstKey = autoKey(prompt);
  if (!P.first || ts < P.first.ts) P.first = { ts, text: prompt.replace(/\s+/g, ' ').slice(0, 160), project: project || null };
  if (words > P.longestWords) { P.longestWords = words; P.longestTs = ts; }
  return words;
}
