// AI Wrapped: dictation. Counts the words you spoke instead of typed.
// Reads the recordings superwhisper keeps on this computer:
//   ~/Documents/superwhisper/recordings/<unix time>/meta.json  ->  { result, duration (ms) }
// Dictation is reported on its own. It is never added to the hours an AI spent working.
// Read-only, and nothing leaves the computer.
import fs from 'node:fs';
import path from 'node:path';

const words = s => { const t = String(s || '').trim(); return t ? t.split(/\s+/).length : 0; };

export function scanDictation(year, dirs) {
  const out = { recordings: 0, words: 0, minutes: 0, days: 0, sources: [] };
  const days = new Set();
  for (const dir of dirs) {
    let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    let found = 0;
    for (const e of ents) {
      if (!e.isDirectory() || !/^\d{9,11}$/.test(e.name)) continue;
      const at = new Date(Number(e.name) * 1000);
      if (at.getFullYear() !== year) continue;
      let j; try { j = JSON.parse(fs.readFileSync(path.join(dir, e.name, 'meta.json'), 'utf8')); } catch { continue; }
      const n = words(j.result || j.rawResult);
      if (!n) continue;
      found++; out.words += n; out.minutes += (Number(j.duration) || 0) / 60000;
      days.add(`${at.getFullYear()}-${at.getMonth() + 1}-${at.getDate()}`);
    }
    if (found) { out.recordings += found; if (!out.sources.includes('superwhisper')) out.sources.push('superwhisper'); }
  }
  out.days = days.size;
  out.minutes = Math.round(out.minutes);
  return out;
}

// Adds another computer's dictation totals (from an --export file) to this one's.
export function addDictation(a, b) {
  if (!b) return a;
  a.recordings += b.recordings || 0; a.words += b.words || 0; a.minutes += b.minutes || 0; a.days += b.days || 0;
  for (const s of b.sources || []) if (!a.sources.includes(s)) a.sources.push(s);
  return a;
}
