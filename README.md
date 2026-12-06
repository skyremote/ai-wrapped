# AI Wrapped

Your year with AI, told like Spotify Wrapped. Not one tool: all of them. Claude Code, Codex (the ChatGPT coding agent), ChatGPT, Cursor, and anything else you can export, counted together on one clock.

Type `/ai-wrapped` in Claude Code and it reads the history your AI tools already keep on your computer, then builds a story you tap through: your hours, your AI stack, your top model, your most-played skills, your biggest day, the receipts, and your personality, with its own music and a share card at the end.

Built on [Claude Wrapped](https://github.com/nateherkai/claude-wrapped) by Nate Herk. That project covers Claude. This fork adds the other tools. An unofficial fan project, not affiliated with Anthropic, OpenAI, Cursor, xAI or Spotify.

![AI Wrapped slides: cover, your AI stack, hours, personality and the share card](docs/hero.jpg)

## What it reads

| Tool | Where the history comes from | You need to do |
|---|---|---|
| Claude Code | `~/.claude/projects` on this computer | Nothing |
| Codex (ChatGPT's coding agent) | `~/.codex/sessions` and `~/.codex/archived_sessions` | Nothing |
| Cursor | `~/.cursor/projects/*/agent-transcripts`, plus message times from Cursor's `state.vscdb` | Nothing |
| ChatGPT (the app and chatgpt.com) | Your data export | Export it, then add `--chatgpt <zip>` |
| Claude app (claude.ai) | Your data export | Export it, then add `--chat <zip>` |
| Grok Bot, Gemini, anything else | An import folder you fill | See "Import folder" below |
| Dictation (superwhisper) | `~/Documents/superwhisper/recordings` | Nothing |
| Your other computers | A file made with `--export` | See "More than one computer" below |

Tools without history are skipped. If you only use Claude Code, you get the same story Claude Wrapped gives you.

## Install

You need [Claude Code](https://claude.com/claude-code) and Node 18 or newer (`node --version`). Use Node 22.15 or newer if you use Codex: Codex compresses its older sessions, and older Node versions cannot open them.

**Easiest:** open Claude Code and paste this:

```
Install the skill from https://github.com/skyremote/ai-wrapped into my ~/.claude/skills/ai-wrapped folder
```

**Or do it yourself:**

```bash
git clone https://github.com/skyremote/ai-wrapped ~/.claude/skills/ai-wrapped
```

## Run

Start a new Claude Code chat and type:

```
/ai-wrapped
```

Or run it without Claude:

```bash
node ~/.claude/skills/ai-wrapped/scripts/wrapped.mjs
```

The page is saved to `~/ai-wrapped/ai-wrapped-<year>.html`. It is one file, so you can open it again any time. Turn the sound on and tap through.

Options:

| Option | What it does |
|---|---|
| `--year 2025` | Build an earlier year |
| `--name Alex` | The name on the cover |
| `--chatgpt <export>` | Add a ChatGPT data export (zip, folder or `conversations.json`) |
| `--chat <export>` | Add a claude.ai data export |
| `--import <folder>` | Add rows from any other tool (see below) |
| `--merge <file>` | Add another computer's `--export` file |
| `--export <file>` | Write this computer's counts to one file, then stop |
| `--claude-dir`, `--codex-dir`, `--cursor-dir <dir>` | Read an extra copy of a tool's folder. Repeatable |
| `--dictation-dir <dir>` | Read an extra copy of a superwhisper recordings folder. Repeatable |
| `--skip codex,cursor,dictation` | Leave tools out |
| `--keep-automated` | Count scheduled and scripted runs as yours |
| `--out <dir>`, `--no-open` | Where the page goes, and whether it opens |

## How the numbers are counted

- **Hours are wall-clock hours with an AI working or being prompted.** Gaps over 10 minutes are cut. Two tools running in the same minute count once. The page also shows the summed total ("your agents logged X hours"), which is higher when you run sessions side by side.
- **Scheduled runs do not count as you.** If the same opening prompt starts five or more sessions, those sessions are treated as a cron job or a script. Their hours stay, because the AI did the work. Their prompts and skills are left out, so a nightly job cannot become your top skill. `--keep-automated` switches this off.
- **Cursor's working time comes from Cursor's own database** (`state.vscdb`), which times every message the agent wrote. That needs Node 22.5 or newer. On older Node only your own turns carry a time, so Cursor hours are a floor.
- **Value and top-percent are Claude Code only.** They use Anthropic's list prices and Anthropic's published Claude Code benchmark. Tokens from other tools are shown on the stack slide and are not priced.
- **Dictation is counted on its own.** The words you spoke and the hours you spent speaking get their own slide. They are never added to the hours an AI spent working.
- **A session counts once.** A copied session folder, a forked Codex session that replays its parent, and the same chat in two exports are all counted once.

## ChatGPT and Claude app chats

Your coding agents keep history on your computer. Your chat apps keep it in the cloud, so you export it first.

- **ChatGPT:** chatgpt.com > Settings > Data controls > Export data. OpenAI emails a download link. Run `/ai-wrapped` and say where the zip is, or add `--chatgpt ~/Downloads/<the zip>`.
- **Claude app:** claude.ai > Settings > Privacy > Export data. Then add `--chat ~/Downloads/<the zip>`.

You do not need to unzip either file.

Neither export format is published. The ChatGPT reader was checked against live ChatGPT conversation data and a sample export file. If your export reads as zero chats, the script says what it found. Please open an issue with that output (not your chats).

## Import folder

Any tool this skill has no reader for can still be counted. Put one or more `.jsonl` files in a folder, one JSON object per line, and add `--import <folder>`.

A chat, message by message:

```json
{"tool":"grokbot","session":"abc","ts":"2026-03-04T09:15:00Z","role":"user","text":"draft the weekly report"}
{"tool":"grokbot","session":"abc","ts":"2026-03-04T09:15:40Z","role":"assistant","text":"Here it is...","model":"grok-5"}
```

A tool that can only give totals per chat:

```json
{"tool":"grokbot","session":"abc","role":"summary","start":"2026-03-04T09:15:00Z","end":"2026-03-04T10:02:00Z","prompts":14,"messages":29}
```

A tool that only shows usage events (one row per model request):

```json
{"tool":"grokbot","session":"abc","role":"event","ts":"2026-03-04T09:15:12Z","tokens":4210,"model":"grok-5"}
```

`tool` is any short name. `ts` is an ISO time or a Unix time. Optional on any row: `"cwd"` for the project folder, `"meta": true` for activity that is not a typed prompt, `"sub": true` for a helper agent's session. An assistant row may carry `"words": 812` in place of `"text"`.

The easiest way to fill the folder is to ask the tool itself: "Write one JSON line per chat I had in 2026 in this format".

## More than one computer

On each other computer:

```bash
node ~/.claude/skills/ai-wrapped/scripts/wrapped.mjs --export ~/ai-wrapped-export.json
```

The file holds counts and times only. It has no prompt text and no project names. Copy it to your main computer and run:

```bash
node ~/.claude/skills/ai-wrapped/scripts/wrapped.mjs --merge ~/ai-wrapped-export.json
```

`--merge` is repeatable, so three computers are two files.

## Privacy

Everything runs on your computer and nothing is uploaded. The scripts have no network calls: you can check with `grep -n "fetch\|http" scripts/*.mjs`. The page loads two fonts from Google Fonts and nothing else.

The page shows your first prompt of the year, your project folder names and your longest chat's title. The share card leaves all of those out, so it is safe to post.

## Want a full year next time?

Claude Code deletes sessions older than 30 days by default. To keep a whole year, add this to `~/.claude/settings.json`:

```json
{ "cleanupPeriodDays": 400 }
```

## Licence and credit

MIT. Claude Wrapped is by Nate Herk, and this fork keeps his licence and his copyright line. The AIS logo from the original is a trademark of AI Automation Society and is not part of this fork. The multi-tool readers, the import folder, the export and merge path and the scheduled-run filter were added by Daniel Wright at [NavAIgate](https://navaigate.dev).
