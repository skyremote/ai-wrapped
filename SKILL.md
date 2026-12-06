---
name: ai-wrapped
description: Use when someone says "ai wrapped", "/ai-wrapped", "my AI Wrapped", "my year with AI", "wrap all my AI tools", or asks for a Spotify Wrapped style recap across more than one AI tool (Claude Code, Codex, ChatGPT, Cursor, Grok Bot and others). Reads the history those tools keep on this computer, plus any exports or import files the person points at, counts them on one clock, then builds a Wrapped-style story page with music, an "AI stack" slide, a personality and a shareable 1080x1920 card. Nothing is uploaded. Built on Claude Wrapped by Nate Herk.
argument-hint: [--chatgpt <export zip>] [--chat <claude.ai export zip>] [--import <folder>] [--merge <file>] [--year 2026] [--name Alex]
---

# AI Wrapped

One command turns a person's history across their AI tools into a Spotify Wrapped style story, then a share card they can save and post. Everything runs on their computer. No API key, no install, no upload.

It reads, when present:

- **Claude Code** session logs (`~/.claude/projects`). Always read.
- **Codex** rollouts (`~/.codex/sessions`, `~/.codex/archived_sessions`). This is the ChatGPT coding agent.
- **Cursor** agent transcripts (`~/.cursor/projects/*/agent-transcripts`).
- **Dictation** from superwhisper (`~/Documents/superwhisper/recordings`). Shown on its own slide and never added to the AI hours.
- **A ChatGPT export** (`--chatgpt`) and **a claude.ai export** (`--chat`), only when the person provides one.
- **An import folder** (`--import`) of plain JSONL rows, for Grok Bot, Gemini or any tool with no reader.
- **Another computer's file** (`--merge`), made there with `--export`.

## Run it

1. Check Node is there (18 or newer; 22.15 or newer if they use Codex, because Codex compresses its older sessions and older Node cannot open them):

   ```bash
   node --version
   ```

   If it is missing, tell them to install Node LTS from nodejs.org and stop.

2. Work out what to add:
   - A path to a ChatGPT export goes in `--chatgpt`. A path to a claude.ai export goes in `--chat`. Both accept the zip, the unzipped folder or `conversations.json`.
   - If they say they downloaded an export but gave no path, look for the newest matching zip in their Downloads folder, tell them which file you found, and confirm before using it. It holds their private chats.
   - If they name a tool with no reader (Grok Bot, Gemini, a company bot), offer the import folder: the README's "Import folder" section has the three row shapes. The quickest way to fill it is to ask that tool to write one JSON line per chat.
   - If they have a second computer, tell them to run `--export <file>` there and pass the file here with `--merge`.
   - Otherwise run with no extra arguments. Do not ask about exports unless they bring them up or step 3 finds no history.

3. Build it. Pass any other arguments they gave (`--year`, `--name`). The script prints progress to stderr and the finished page path to stdout, then opens the page in their browser.

   ```bash
   node "<this skill folder>/scripts/wrapped.mjs" [--chatgpt "<zip>"] [--chat "<zip>"] [--import "<folder>"] [--merge "<file>"]
   ```

   - Big histories take a minute or two. Run it in the background if your harness allows, and tell them it is scanning.
   - `--no-open` skips opening the browser. `--out <dir>` changes where files go (default `~/ai-wrapped/`).
   - `--skip codex,cursor` leaves tools out. `--keep-automated` counts scheduled runs as theirs.
   - If it exits saying there is no history, walk them through the exports in the README.

4. Read the JSON written next to the page (`ai-wrapped-<year>.json`) and give them a short teaser without spoiling the reveals: their hours, how many tools are in `stack`, and that a personality is waiting at the end. Then give the page path and tell them to turn the sound on and tap through.

5. Say plainly what is not in it. Read `stack` and tell them which of their tools has no row. If `automation.sessions` is above zero, say how many scheduled sessions were left out of their prompts and skills. If `coverage.partial` is true, say that Claude Code deletes sessions older than 30 days by default and that `"cleanupPeriodDays": 400` in `~/.claude/settings.json` keeps a full year. Do not change their settings unless they ask.

## How the numbers are counted

- Hours are wall-clock hours with an AI working or being prompted, gaps over 10 minutes cut, and a minute with two tools running counted once. `totals.claudeHours` is the summed total across side-by-side sessions.
- An opening prompt that starts five or more sessions marks those sessions as scheduled or scripted. Their hours stay. Their prompts and skills are left out.
- Cursor's working time is read from Cursor's own database when Node 22.5 or newer is present. On older Node only the person's turns carry a time, so Cursor hours are a floor.
- Value and top-percent are Claude Code only (Anthropic list prices and Anthropic's published benchmark). Other tools' tokens are shown, not priced.
- Never estimate a missing tool. A tool with no data has no row.

## Privacy

- The scan reads the folders listed above and the files the person points it at. Nothing leaves the machine.
- The page shows the first prompt of the year, project folder names and the title of their longest chat. The share card never shows prompt text, project names or chat titles, so it is safe to post.
- An `--export` file holds counts and times only: no prompt text, no project names.

## Files

- `scripts/wrapped.mjs`: finds the history, runs the Claude scan on worker threads, runs the other readers, merges, filters scheduled runs, computes the stats, writes the JSON and the page.
- `scripts/scan-worker.mjs`: parses Claude Code transcripts.
- `scripts/tools.mjs`: readers for Codex, Cursor, a ChatGPT export and the import folder.
- `scripts/chat-export.mjs`: reads a claude.ai export.
- `scripts/dictation.mjs`: counts dictated words and hours from superwhisper recordings.
- `scripts/common.mjs`: scoring rules every reader shares.
- `assets/template.html`: the story player, music engine and share card. The data is inlined, so the output is one self-contained HTML file.
