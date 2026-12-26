# PatchTrail CLI (`v0.1.3`)

Zero-dependency, read-only CLI for cross-agent session search, file **AI Blame**, inline **Prose Redline Diff**, and **secret-redacted Handoff Packs** across **DSH**, **Claude Code**, **Codex**, **Gemini CLI**, and **Antigravity**.

> **License**: This package is distributed under the PatchTrail Software License in `LICENSE`. It is not MIT or open source. You may use the official package under that license, but you may not redistribute, resell, sublicense, or publish modified packaged copies without written permission.

- **Zero runtime dependencies** (Node.js >= 20 builtins only)
- **100% read-only** — reads local logs in place; never writes or modifies session files
- **Zero network / zero telemetry** — nothing ever leaves your machine

## Install / Run

```bash
# Run directly with npx
npx patchtrail list

# Or install globally
npm install -g patchtrail
patchtrail --help
```

## Commands

### `list`
List recent sessions across all detected local agents:
```bash
patchtrail list [--agent all|dsh|claude|codex|gemini|antigravity] [--limit 20] [--include-subagents] [--include-noise] [--extra-dir <dir>] [--json]
```

### `search`
Search sessions by prompt text, edited file path, workspace path, or branch:
```bash
patchtrail search "<query>" [--agent all|dsh|claude|codex|gemini|antigravity] [--limit 20] [--include-subagents] [--include-noise] [--extra-dir <dir>] [--json]
```

### `blame`
Show cross-agent AI edit history for a file. Add `--prose` for word/char change stats and inline `[-del/+add]` markers (ideal for `.md`, `.txt`, specs, and prompts):
```bash
patchtrail blame <filePath> [--prose] [--extra-dir <dir>] [--json]
```

### `handoff`
Emit a clean Markdown Handoff Pack to stdout with common secret patterns redacted to `[REDACTED]` (`sk-`, `AIza`, `ghp_`, `creem_`, `AKIA`, `cfat_`/`cfut_`, `hf_`, `Bearer`, `x-api-key`, PEM private keys, DB URLs, JWTs — best-effort, always review before sharing):
```bash
patchtrail handoff [--latest | --session <id> | --file <filePath>] [--agent all|dsh|claude|codex|gemini|antigravity] [--extra-dir <dir>] [--json]
```

`--extra-dir` is repeatable (`--extra-dir /path/a --extra-dir /path/b`).

## Session handoffs in 0.1.3

Session packs include the latest recorded assistant reply when available, with a timestamp and session ID. Review quoted conclusions against the current files before resuming. Very large JSONL logs use a bounded window from the beginning and end of the file. The pack flags partial history.

## Agent Skill

A cross-tool Agent Skill (`SKILL.md`) is included in this package (`cli/SKILL.md` and `skills/patchtrail/SKILL.md`) so Claude Code, Codex, Antigravity, DSH, and OpenCode can automatically inspect prior file edits and pull redacted handoff context.
