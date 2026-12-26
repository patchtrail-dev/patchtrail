#!/usr/bin/env node

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  SessionStore,
  buildSessionHandoff,
  buildFileHandoff,
  computeProseDiff,
  extractBeforeAfter,
  isProseFile,
} from "../core.mjs";

const VALID_AGENTS = new Set(["all", "claude", "codex", "gemini", "antigravity", "dsh"]);

const packageUrl = new URL("../package.json", import.meta.url);
const VERSION = JSON.parse(fs.readFileSync(packageUrl, "utf8")).version;

function printHelp() {
  const help = `patchtrail v${VERSION} — Read-only cross-agent AI Blame, Prose Diff & Handoff CLI

Usage:
  patchtrail <command> [options]

Commands:
  list [options]               List recent local AI agent sessions
  search <query> [options]     Search sessions by prompt, path, or branch
  blame <filePath> [options]   Show cross-agent AI edit timeline for a file
  handoff [options]            Generate a secret-redacted Markdown Handoff Pack

Options:
  --agent <name>               Filter by agent: all|claude|codex|gemini|antigravity|dsh (default: all)
  --limit <n>                  Max sessions to return for list/search (default: 20)
  --include-subagents          Include delegated subagent sessions (list/search)
  --include-noise              Include low-signal probe sessions (list/search)
  --prose                      Compute inline [-del/+add] prose diff stats (blame)
  --latest                     Handoff from the latest matching session (handoff)
  --session <id>               Handoff from a specific session ID (handoff)
  --file <filePath>            Handoff from cross-agent edits to a file (handoff)
  --extra-dir <dir>            Extra local log directory to scan (repeatable)
  --json                       Output structured JSON instead of text
  -h, --help                   Show this help message
  -v, --version                Show version

Strictly read-only. Zero network calls. Zero telemetry.
`;
  process.stdout.write(help);
}

function fail(message) {
  process.stderr.write(`patchtrail: ${message}\n`);
  process.exit(1);
}

function parseArgs(argv) {
  if (argv.length === 0) {
    return { command: "help", positionals: [], flags: { extraDirs: [] } };
  }

  const first = argv[0];
  if (first === "-h" || first === "--help" || first === "help") {
    return { command: "help", positionals: [], flags: { extraDirs: [] } };
  }
  if (first === "-v" || first === "--version" || first === "version") {
    return { command: "version", positionals: [], flags: { extraDirs: [] } };
  }
  if (first.startsWith("-")) {
    fail(`unknown option "${first}". Run "patchtrail --help" for usage.`);
  }

  const command = first;
  const positionals = [];
  const flags = {
    agent: "all",
    limit: 20,
    includeSubagents: false,
    includeNoise: false,
    prose: false,
    latest: false,
    session: "",
    file: "",
    extraDirs: [],
    json: false,
  };

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      return { command: "help", positionals: [], flags };
    }
    if (arg === "-v" || arg === "--version") {
      return { command: "version", positionals: [], flags };
    }

    if (!arg.startsWith("-")) {
      positionals.push(arg);
      continue;
    }

    let key = arg;
    let inlineVal;
    const eqIdx = arg.indexOf("=");
    if (eqIdx > -1) {
      key = arg.slice(0, eqIdx);
      inlineVal = arg.slice(eqIdx + 1);
    }

    const needValue = () => {
      if (inlineVal !== undefined) return inlineVal;
      if (i + 1 >= argv.length) {
        fail(`option "${key}" requires a value.`);
      }
      i += 1;
      return argv[i];
    };

    switch (key) {
      case "--agent": {
        const val = needValue().trim().toLowerCase();
        if (!VALID_AGENTS.has(val)) {
          fail(
            `invalid --agent "${val}". Expected one of: all, claude, codex, gemini, antigravity, dsh.`
          );
        }
        flags.agent = val;
        break;
      }
      case "--limit": {
        const raw = needValue();
        const n = Number(raw);
        if (!Number.isInteger(n) || n < 1) {
          fail(`invalid --limit "${raw}". Expected a positive integer.`);
        }
        flags.limit = n;
        break;
      }
      case "--include-subagents":
        if (inlineVal !== undefined) fail(`option "${key}" does not take a value.`);
        flags.includeSubagents = true;
        break;
      case "--include-noise":
        if (inlineVal !== undefined) fail(`option "${key}" does not take a value.`);
        flags.includeNoise = true;
        break;
      case "--prose":
        if (inlineVal !== undefined) fail(`option "${key}" does not take a value.`);
        flags.prose = true;
        break;
      case "--latest":
        if (inlineVal !== undefined) fail(`option "${key}" does not take a value.`);
        flags.latest = true;
        break;
      case "--session":
        flags.session = needValue().trim();
        if (!flags.session) fail(`--session cannot be empty.`);
        break;
      case "--file":
        flags.file = needValue();
        if (!flags.file.trim()) fail(`--file cannot be empty.`);
        break;
      case "--extra-dir": {
        const dir = needValue().trim();
        if (!dir) fail(`--extra-dir cannot be empty.`);
        flags.extraDirs.push(dir);
        break;
      }
      case "--json":
        if (inlineVal !== undefined) fail(`option "${key}" does not take a value.`);
        flags.json = true;
        break;
      default:
        fail(`unknown option "${key}" for "${command}".`);
    }
  }

  return { command, positionals, flags };
}

function formatProseInline(segments) {
  let out = "";
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.kind === "eq") {
      out += seg.text;
    } else if (seg.kind === "del") {
      const next = segments[i + 1];
      if (next && next.kind === "add") {
        out += `[-${seg.text}/+${next.text}]`;
        i += 1;
      } else {
        out += `[-${seg.text}]`;
      }
    } else if (seg.kind === "add") {
      out += `[+${seg.text}]`;
    }
  }
  return out;
}

function computeEventProseStats(event) {
  const { before, after } = extractBeforeAfter(
    event.beforeSnippet,
    event.afterSnippet,
    event.patchText
  );
  const diff = computeProseDiff(before, after);
  let removedChars = 0;
  let addedChars = 0;
  for (const seg of diff.segments) {
    if (seg.kind === "del") removedChars += seg.text.length;
    else if (seg.kind === "add") addedChars += seg.text.length;
  }
  return {
    isProseFile: isProseFile(event.filePath),
    hasDiff: diff.hasDiff,
    changedBlocks: diff.changedBlocks,
    removedUnits: diff.removedUnits,
    addedUnits: diff.addedUnits,
    removedChars,
    addedChars,
    isFullCreate: diff.isFullCreate,
    isFullDelete: diff.isFullDelete,
    inline: formatProseInline(diff.segments),
    segments: diff.segments,
  };
}

function serializeSession(s) {
  return {
    id: s.id,
    agent: s.agent,
    title: s.title,
    cwd: s.cwd,
    branch: s.branch,
    startedAt: s.startedAt,
    updatedAt: s.updatedAt,
    updatedIso: new Date(s.updatedAt).toISOString(),
    turns: s.turns,
    editsCount: s.edits.length,
    editedFiles: [...new Set(s.edits.map((e) => e.filePath))],
    tokens: s.tokens,
    isSubagent: Boolean(s.isSubagent),
    isNoise: Boolean(s.isNoise),
  };
}

function validateAllowedFlags(command, flags, allowed) {
  if (!allowed.has("includeSubagents") && flags.includeSubagents) {
    fail(`--include-subagents is not supported by "${command}".`);
  }
  if (!allowed.has("includeNoise") && flags.includeNoise) {
    fail(`--include-noise is not supported by "${command}".`);
  }
  if (!allowed.has("prose") && flags.prose) {
    fail(`--prose is not supported by "${command}".`);
  }
  if (!allowed.has("latest") && flags.latest) {
    fail(`--latest is not supported by "${command}".`);
  }
  if (!allowed.has("session") && flags.session) {
    fail(`--session is not supported by "${command}".`);
  }
  if (!allowed.has("file") && flags.file) {
    fail(`--file is not supported by "${command}".`);
  }
}

function runListOrSearch(store, command, positionals, flags) {
  validateAllowedFlags(
    command,
    flags,
    new Set(["includeSubagents", "includeNoise"])
  );

  let query = "";
  if (command === "search") {
    if (positionals.length === 0) {
      fail(`"search" requires a <query> argument.`);
    }
    query = positionals.join(" ").trim();
    if (!query) {
      fail(`search <query> cannot be empty.`);
    }
  } else if (positionals.length > 0) {
    fail(`unexpected argument "${positionals[0]}" for "list".`);
  }

  const summary = store.getSummary();
  const matches = store.searchSessions(query, flags.agent, {
    includeSubagents: flags.includeSubagents,
    includeNoise: flags.includeNoise,
  });
  const sliced = matches.slice(0, flags.limit);

  if (flags.json) {
    process.stdout.write(
      JSON.stringify(
        {
          command,
          query: query || undefined,
          agent: flags.agent,
          total: matches.length,
          returned: sliced.length,
          summary,
          sessions: sliced.map(serializeSession),
        },
        null,
        2
      ) + "\n"
    );
    return;
  }

  process.stdout.write(
    `PatchTrail ${command}: ${sliced.length}/${matches.length} matching sessions (scanned ${summary.scannedFiles} files, ${summary.totalSessions} total sessions, ${summary.totalEdits} edits)\n`
  );
  if (sliced.length === 0) {
    process.stdout.write("No matching sessions found.\n");
    return;
  }
  for (const s of sliced) {
    const iso = new Date(s.updatedAt).toISOString();
    const loc = s.cwd ? `  cwd:${s.cwd}` : "";
    const br = s.branch ? `  branch:${s.branch}` : "";
    process.stdout.write(
      `[${s.agent}] ${iso}  turns:${s.turns}  edits:${s.edits.length}  id:${s.id}\n  ${s.title}${loc}${br}\n`
    );
  }
}

function runBlame(store, positionals, flags) {
  validateAllowedFlags("blame", flags, new Set(["prose"]));
  if (positionals.length !== 1) {
    fail(`"blame" requires exactly one <filePath> argument.`);
  }
  const filePath = positionals[0];
  let events = store.getFileBlame(filePath);
  if (flags.agent !== "all") {
    events = events.filter((e) => e.agent === flags.agent);
  }

  const enriched = events.map((e) => {
    const row = {
      id: e.id,
      agent: e.agent,
      sessionId: e.sessionId,
      sessionTitle: e.sessionTitle,
      filePath: e.filePath,
      normalizedPath: e.normalizedPath,
      tool: e.tool,
      inferred: Boolean(e.inferred),
      timestamp: e.timestamp,
      timestampIso: new Date(e.timestamp).toISOString(),
      promptSummary: e.promptSummary,
      patchText: e.patchText,
    };
    if (flags.prose) {
      row.proseDiff = computeEventProseStats(e);
    }
    return row;
  });

  const warnings = store.getSummary().warnings || [];
  if (flags.json) {
    process.stdout.write(
      JSON.stringify(
        {
          filePath,
          agent: flags.agent,
          prose: flags.prose,
          isProseFile: isProseFile(filePath),
          total: enriched.length,
          warnings,
          events: enriched,
        },
        null,
        2
      ) + "\n"
    );
    return;
  }

  if (enriched.length === 0) {
    process.stdout.write(`No AI edit events found for: ${filePath}\n`);
    return;
  }

  process.stdout.write(
    `AI Blame for ${filePath} (${enriched.length} edit event(s)):\n`
  );
  for (const ev of enriched) {
    const inferredTag = ev.inferred ? " [inferred]" : "";
    process.stdout.write(
      `\n[${ev.agent}] ${ev.timestampIso}  ${ev.tool}${inferredTag}  session:${ev.agent}:${ev.sessionId}\n`
    );
    if (ev.promptSummary) {
      process.stdout.write(`  prompt: ${ev.promptSummary}\n`);
    }
    if (flags.prose && ev.proseDiff) {
      const d = ev.proseDiff;
      process.stdout.write(
        `  prose: -${d.removedUnits}/+${d.addedUnits} words/units (-${d.removedChars}/+${d.addedChars} chars), ${d.changedBlocks} block(s)\n`
      );
      if (d.inline) {
        process.stdout.write(`  inline: ${d.inline.replace(/\r?\n/g, " \\n ")}\n`);
      }
    } else if (ev.patchText) {
      process.stdout.write(`${ev.patchText}\n`);
    }
  }
}

function runHandoff(store, positionals, flags) {
  validateAllowedFlags("handoff", flags, new Set(["latest", "session", "file"]));
  if (positionals.length > 0) {
    fail(`unexpected argument "${positionals[0]}" for "handoff".`);
  }

  const modeCount =
    (flags.latest ? 1 : 0) + (flags.session ? 1 : 0) + (flags.file ? 1 : 0);
  if (modeCount > 1) {
    fail(`specify only one of --latest, --session <id>, or --file <filePath>.`);
  }

  let result;
  let meta;

  if (flags.file) {
    let events = store.getFileBlame(flags.file);
    if (flags.agent !== "all") {
      events = events.filter((e) => e.agent === flags.agent);
    }
    if (events.length === 0) {
      fail(`no AI edit events found for file "${flags.file}".`);
    }
    result = buildFileHandoff(flags.file, events);
    meta = { mode: "file", filePath: flags.file, eventsCount: events.length };
  } else if (flags.session) {
    let session = store.getSessionById(flags.session);
    if (!session) {
      const all = store.getVisibleSessions({
        includeSubagents: true,
        includeNoise: true,
      }).visible;
      const matches = all.filter((s) => {
        if (flags.agent !== "all" && s.agent !== flags.agent) return false;
        return s.id === flags.session || s.id.endsWith(`:${flags.session}`);
      });
      if (matches.length === 1) session = matches[0];
    }
    if (!session || (flags.agent !== "all" && session.agent !== flags.agent)) {
      fail(`session not found: "${flags.session}".`);
    }
    result = buildSessionHandoff(session);
    meta = { mode: "session", sessionId: session.id, agent: session.agent };
  } else {
    const candidates = store.searchSessions("", flags.agent, {
      includeSubagents: false,
      includeNoise: false,
    });
    if (candidates.length === 0) {
      fail(`no matching sessions found for handoff (agent=${flags.agent}).`);
    }
    const latest = candidates[0];
    result = buildSessionHandoff(latest);
    meta = { mode: "latest", sessionId: latest.id, agent: latest.agent };
  }

  const warnings = store.getSummary().warnings || [];
  if (flags.json) {
    process.stdout.write(
      JSON.stringify(
        {
          ...meta,
          redactedCount: result.redactedCount,
          warnings,
          markdown: result.markdown,
        },
        null,
        2
      ) + "\n"
    );
    return;
  }

  process.stdout.write(result.markdown + "\n");
}

function main() {
  const { command, positionals, flags } = parseArgs(process.argv.slice(2));

  if (command === "help") {
    printHelp();
    return;
  }
  if (command === "version") {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  if (
    command !== "list" &&
    command !== "search" &&
    command !== "blame" &&
    command !== "handoff"
  ) {
    fail(`unknown command "${command}". Run "patchtrail --help" for usage.`);
  }

  const store = new SessionStore();
  const scanSummary = store.loadFromLocalLogs(flags.extraDirs);
  if (!flags.json && Array.isArray(scanSummary.warnings)) {
    for (const warning of scanSummary.warnings) {
      process.stderr.write(`patchtrail warning: ${warning}\n`);
    }
  }

  if (command === "list" || command === "search") {
    runListOrSearch(store, command, positionals, flags);
  } else if (command === "blame") {
    runBlame(store, positionals, flags);
  } else if (command === "handoff") {
    runHandoff(store, positionals, flags);
  }

  // Local-only dogfood counter (no network, no prompts, no file paths).
  try {
    if (!process.env.PATCHTRAIL_NO_LOG) {
      const dir = path.join(os.homedir(), ".patchtrail");
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(
        path.join(dir, "usage.jsonl"),
        JSON.stringify({
          ts: Date.now(),
          cmd: command,
          agent: flags.agent,
          version: VERSION,
        }) + "\n"
      );
    }
  } catch {
    // Usage logging must never break the read-only CLI.
  }
}

main();
