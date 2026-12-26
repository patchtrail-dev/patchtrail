---
name: patchtrail
description: Read-only cross-agent session history, file AI Blame, Prose Redline Diff, and secret-redacted Handoff Packs via the patchtrail CLI. Use automatically when resuming work from another coding agent (DSH, Claude Code, Codex, Gemini CLI, Antigravity), inspecting who/what edited a file, or handing context off without leaking secrets.
---

# PatchTrail

Use `patchtrail` (strictly read-only, zero network, secret-redacted) to recover cross-agent context before editing files or continuing work started in another AI tool.

## When to Run Automatically

1. **Resuming work across agents** (e.g., user says "continue from DSH/Codex/Claude/Antigravity" or switches tools mid-task):
   ```bash
   patchtrail handoff --latest --agent <dsh|claude|codex|gemini|antigravity|all>
   ```
2. **Inspecting prior AI edits to a file before modifying it** (or when asked "why was this changed?"):
   ```bash
   patchtrail blame <filePath>
   patchtrail blame <filePath> --prose   # inline [-del/+add] redline & word/char stats for docs
   ```
3. **Finding a prior session or prompt across agents**:
   ```bash
   patchtrail list --limit 20
   patchtrail search "<query>" --agent all --json
   ```
4. **Preparing a file-scoped context pack across multiple agents**:
   ```bash
   patchtrail handoff --file <filePath>
   ```

## Guardrails

- Prefer `--json` when parsing session IDs or edit events programmatically; use plain `handoff` output directly as Markdown context.
- Pass `--extra-dir <dir>` (repeatable) if logs live outside standard `~/.dsh`, `~/.claude`, `~/.codex`, or `~/.gemini` directories.
- Treat handoff output as historical context only: verify the current file contents in the workspace before applying edits.
- Secret redaction is best-effort (covers common key/token/PEM/DB URL/JWT patterns); review generated Markdown before sharing externally.
