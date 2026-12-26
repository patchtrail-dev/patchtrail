# PatchTrail

> **Source and licensing**: PatchTrail source is proprietary. Official packages are governed by their included license files. See the repository LICENSE before copying, modifying, or redistributing anything.

Local-first, read-only AI coding history, file-level **AI Blame**, cross-agent search, and **secret-redacted Handoff Packs** for VS Code, Cursor, Windsurf, and compatible editors.

> **Disclaimer**: PatchTrail is an independent utility and is not affiliated with, endorsed by, or sponsored by Anthropic, OpenAI, Google, or Microsoft. Product names are used solely to indicate log-format compatibility.

## Why PatchTrail

- **100% read-only & local**: Never modifies, moves, or deletes your session files. Zero background heartbeat telemetry.
- **Native multi-agent support**: Reads local logs from DSH (`~/.dsh/sessions/`), Claude Code (`~/.claude/projects/`), Codex (`~/.codex/sessions/`), standalone Gemini CLI (`~/.gemini/tmp/`), and Antigravity (`transcript.jsonl` / `transcript_full.jsonl`).
- **Prose Redline Diff**: Bilingual word/character-level inline diff for Markdown, specs, and prompts (`.md`, `.txt`, `.mdx`, `.rst`, etc.), with one-click toggle to traditional line-by-line code diff.
- **Secret-redacted Handoff Pack**: One click turns any session or file timeline into a clean Markdown handoff pack with common secret patterns (API keys, Bearer tokens, PEM private keys, DB connection URLs, JWTs) redacted (`[REDACTED]`, best-effort — review before sharing) — no MCP server rewiring required.
- **Zero-server licensing**: Pro unlock uses Creem License Keys routed through your own Cloudflare Worker proxy (`worker/`).

## Session handoffs in 0.1.3

Session packs include the latest recorded assistant reply when available, with a timestamp and session ID. Review quoted conclusions against the current files before resuming. Very large JSONL logs use a bounded window from the beginning and end of the file. The pack flags partial history.

## Repository Layout (1 Core, 3 Shells)

- `extension/` — VS Code / Open VSX extension (`patchtrail-0.1.3.vsix`) for commercial distribution; also holds the shared local parsing/blame/prose-diff/handoff core (`src/core-entry.ts`).
- `orca-plugin/` — Native read-only Orca right-sidebar plugin (`local.patchtrail`) sharing the bundled core (`src/core.mjs`) for immediate in-Orca testing and daily dogfooding.
- `cli/` + `skills/patchtrail/SKILL.md` — Zero-dependency read-only CLI (`list`, `search`, `blame --prose`, `handoff --latest`) and Agent Skill so Claude Code, Codex, Antigravity, DSH, or OpenCode can pull redacted handoffs automatically without MCP rewiring.
- `worker/` — Zero-cost Cloudflare Worker proxy for Creem License API v1
- `landing/` — Minimal static landing page (`index.html`) + legal pages (`privacy.html`, `terms.html`, `refund.html`)

## Quick Start

```powershell
# 1. Build, test & bundle shared core for Orca
cd extension
npm install
npm run compile
npm test
npm run build:orca

# 2. Load native read-only plugin into Orca
orca plugin validate "../orca-plugin"
orca plugin dev load "../orca-plugin"
orca plugin open local.patchtrail

# 3. Package .vsix & install locally in VS Code
npm run package
code --install-extension "./patchtrail-0.1.3.vsix" --force
```
