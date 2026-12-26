# PatchTrail — AI Blame, Prose Redline Diff & Safe Cross-Agent Handoff

Local-first, read-only session history, file-level **AI Blame**, bilingual **Prose Redline Diff** for Markdown/specs/prompts, cross-agent search, and **secret-redacted Handoff Packs** for VS Code, Cursor, Windsurf, and compatible editors.

No MCP rewiring. No cloud upload. No 7-day history lock.

## Why PatchTrail

- **100% read-only & zero telemetry**: Reads your local logs in place. Never modifies, deletes, or uploads session files, and sends zero background heartbeat pings.
- **Prose Redline Diff (`Prose | Code` toggle)**: Automatically renders inline word/character-level redline diffs (red strikethrough + green highlight) for `.md`, `.markdown`, `.mdx`, `.txt`, `.rst`, `.adoc`, `.org`, `.tex`, and `.prompt` files — switch back to line-by-line code diff in one click.
- **File AI Blame across ecosystems**: Right-click any file to see every session and prompt that edited it across:
  - **Claude Code** (`~/.claude/projects/`)
  - **Codex** (`~/.codex/sessions/` — both `apply_patch` and shell writes)
  - **Standalone Gemini CLI** (`~/.gemini/tmp/`)
  - **Antigravity** (`transcript.jsonl` / `transcript_full.jsonl`)
- **Secret-redacted Handoff Pack**: Copies a clean Markdown context pack to move work to another agent while redacting common secret patterns (`sk-`, `AIza`, `ghp_`, `creem_`, `AKIA`, `cfat_`/`cfut_`, `hf_`, `Bearer`, `x-api-key`, PEM private keys, DB URLs, and JWTs) to `[REDACTED]` (best-effort — always review before sharing).
- **Clean timeline by default**: Hides noisy subagent runs and probe pings automatically, with a toggle when you want everything.

## Free vs Pro (No Hostage History)

| Feature | Free ($0 forever) | Pro ($14 one-time) |
| :--- | :---: | :---: |
| Unlimited local history across all 4 agents | Yes | Yes |
| File AI Blame sidebar & cross-agent search | Yes | Yes |
| Prose Redline Diff & Code line diff toggle | Yes | Yes |
| Single-session secret-redacted Handoff copy | Yes | Yes |
| Cross-agent multi-session File Handoff Pack | — | Yes |
| Token usage stats across sessions | — | Yes |
| 3 devices · 72h offline grace · No subscription | — | Yes |

- Website & docs: [patchtrail.dev](https://patchtrail.dev)
- Buy PatchTrail Pro ($14 USD one-time via Creem): [Checkout](https://www.creem.io/product/prod_6tSWdGoR6BuQJLASYDWaAQ)

## What's new in 0.1.4

- Added read-only DSH session log support (`~/.dsh/sessions/`, including zstd check & bounded decoding).
- Prioritized newest logs (`mtime`) when scan caps are hit and surfaced scan `warnings` in CLI, Webview, and Orca.
- Filtered failed Codex `exec:write` and Antigravity tool calls to remove false-positive AI Blame entries, marking shell-inferred edits explicitly.
- Expanded best-effort secret redaction (PEM keys, DB URLs, bare JWTs, Cloudflare/HF tokens) and added website/Pro checkout links above.

## Session handoffs in 0.1.3

Session packs include the latest recorded assistant reply when available, with a timestamp and session ID. Review quoted conclusions against the current files before resuming. Very large JSONL logs use a bounded window from the beginning and end of the file. The pack flags partial history.

## Quick Usage

1. Click the **PatchTrail** icon in the Activity Bar to open **File AI Blame** and **Agent Sessions**, or run **`PatchTrail: Open Timeline & Search`** from the Command Palette.
2. Right-click any file in the editor and choose **`PatchTrail: Show File AI Blame`** or **`PatchTrail: Copy Redacted Handoff Pack`**.
3. On any edit card, toggle **`Prose | Code`** (document files default to `Prose`).
4. Optional: add extra local log folders under `patchtrail.extraLogDirs` in Settings.

## Privacy & Security

Session indexing and handoff generation run locally. PatchTrail contacts the license service when you activate, revalidate, or deactivate Pro and when the extension starts with a saved license. These requests use the license key and device identifier. A validated license supports up to 72 hours of offline use. Review the generated Markdown before sharing it. Redaction covers recognized patterns.

## Disclaimer

PatchTrail is an independent utility and is not affiliated with, endorsed by, or sponsored by Anthropic, OpenAI, Google, or Microsoft. Product names appear solely to describe compatible local log formats.
