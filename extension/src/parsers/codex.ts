import * as os from "node:os";
import * as path from "node:path";
import { AgentSession, FileEditEvent, TokenUsage } from "../types";
import {
  clipBlock,
  fileMtimeMs,
  normalizeFilePath,
  parseTimestamp,
  readJsonlLines,
  safeTextFromContent,
  truncate,
  walkFiles,
} from "../utils";

export function defaultCodexDirs(): string[] {
  const dirs = [path.join(os.homedir(), ".codex", "sessions")];
  if (process.env.APPDATA) {
    dirs.push(
      path.join(process.env.APPDATA, "orca", "codex-runtime-home", "home", "sessions")
    );
  }
  return dirs;
}

interface ParsedPatchFile {
  filePath: string;
  action: "Update" | "Add" | "Delete";
  patchText: string;
}

export function parseApplyPatchText(patchText: string): ParsedPatchFile[] {
  const results: ParsedPatchFile[] = [];
  const lines = patchText.split(/\r?\n/);
  let current: ParsedPatchFile | null = null;
  let body: string[] = [];

  const flush = () => {
    if (current) {
      current.patchText = clipBlock(body.join("\n"));
      results.push(current);
      current = null;
      body = [];
    }
  };

  for (const line of lines) {
    const m = line.match(/^\*\*\*\s+(Update|Add|Delete)\s+File:\s+(.+)$/);
    if (m) {
      flush();
      current = {
        action: m[1] as "Update" | "Add" | "Delete",
        filePath: m[2].trim(),
        patchText: "",
      };
      continue;
    }
    if (line.startsWith("*** End Patch")) {
      flush();
      break;
    }
    if (current) {
      body.push(line);
    }
  }
  flush();
  return results;
}

function resolveFilePath(fp: string, cwd: string): string {
  if (!fp) return fp;
  if (/^[A-Za-z]:[\\/]/.test(fp) || fp.startsWith("/")) return fp;
  return cwd ? path.join(cwd, fp) : fp;
}

function cleanExtractedPath(raw: string): string {
  let s = raw.trim().replace(/^['"`]+|['"`]+$/g, "");
  s = s.replace(/\\\\/g, "\\");
  // Reject obvious non-file tokens, URLs, or template placeholders
  if (
    !s ||
    s.length < 3 ||
    s.length > 260 ||
    /^https?:\/\//i.test(s) ||
    s.includes("${") ||
    s.includes("\n") ||
    !/[./\\]/.test(s)
  ) {
    return "";
  }
  return s;
}

export function extractExecWrittenFiles(raw: string): string[] {
  const found = new Set<string>();
  const patterns: RegExp[] = [
    // PowerShell: Set-Content / Out-File / Add-Content (-LiteralPath / -Path / positional)
    /(?:Set-Content|Out-File|Add-Content)(?:\s+-(?:LiteralPath|Path|FilePath))?\s+(['"`])([^'"`]+)\1/gi,
    // .NET: WriteAllText("path", ...)
    /WriteAllText\s*\(\s*(['"`])([^'"`]+)\1/gi,
    // Node.js: fs.writeFileSync("path", ...) / fs.writeFile("path", ...)
    /writeFile(?:Sync)?\s*\(\s*(['"`])([^'"`]+)\1/gi,
    // Python: open(r"path", "w") / open("path", "w", ...)
    /open\s*\(\s*(?:r|R)?(['"])([^'"]+)\1\s*,\s*['"][wa][b+t]*['"]/g,
    // Python Path("path").write_text(...) / write_bytes(...)
    /Path\s*\(\s*(?:r|R)?(['"])([^'"]+)\1\s*\)\s*\.write_(?:text|bytes)\s*\(/g,
    // Explicit Windows/Unix file redirection (> "path" or > H:\path\file.ext)
    /(?:^|[^>&2])>\s*(['"])([A-Za-z]:[\\/][^'"]+|\/[^'"]+)\1/gm,
    /(?:^|[^>&2])>\s*([A-Za-z]:[\\/][^\s;|&"'`<>]+\.[A-Za-z0-9]+)/gm,
  ];

  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(raw)) !== null && found.size < 5) {
      const candidate = m[2] !== undefined ? m[2] : m[1];
      const cleaned = cleanExtractedPath(candidate);
      if (cleaned) found.add(cleaned);
    }
    if (found.size >= 5) break;
  }

  return [...found];
}

export function parseCodexSessionFile(filePath: string): AgentSession | null {
  const rows = readJsonlLines(filePath);
  if (rows.length === 0) return null;

  const fallbackTime = fileMtimeMs(filePath);
  let sessionId = path.basename(filePath, ".jsonl");
  let cwd = "";
  const branch = "";
  let startedAt = Number.MAX_SAFE_INTEGER;
  let updatedAt = 0;
  let turns = 0;
  let lastPrompt = "";
  const userPrompts: string[] = [];
  const edits: FileEditEvent[] = [];
  const tokens: TokenUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
  let seenTokenRecord = false;

  for (const raw of rows) {
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    const ts = parseTimestamp(rec.timestamp, fallbackTime);
    if (ts > 0) {
      startedAt = Math.min(startedAt, ts);
      updatedAt = Math.max(updatedAt, ts);
    }
    const type = String(rec.type || "");
    const payload = rec.payload && typeof rec.payload === "object"
      ? (rec.payload as Record<string, unknown>)
      : null;
    if (!payload) continue;

    if (type === "session_meta") {
      if (typeof payload.id === "string" && payload.id) sessionId = payload.id;
      else if (typeof payload.session_id === "string" && payload.session_id) {
        sessionId = payload.session_id;
      }
      if (typeof payload.cwd === "string") cwd = payload.cwd;
      const metaTs = parseTimestamp(payload.timestamp, 0);
      if (metaTs > 0) {
        startedAt = Math.min(startedAt, metaTs);
        updatedAt = Math.max(updatedAt, metaTs);
      }
    }

    if (type === "token_usage_record") {
      const u = payload.usage && typeof payload.usage === "object"
        ? (payload.usage as Record<string, unknown>)
        : null;
      if (u) {
        seenTokenRecord = true;
        tokens.inputTokens += Number(u.input_tokens || 0);
        tokens.outputTokens += Number(u.output_tokens || 0);
        tokens.cacheReadTokens += Number(u.cached_input_tokens || u.cache_read_input_tokens || 0);
      }
    }

    if (!seenTokenRecord && type === "event_msg" && payload.type === "token_count") {
      const info = payload.info && typeof payload.info === "object"
        ? (payload.info as Record<string, unknown>)
        : null;
      const total = info?.total_token_usage && typeof info.total_token_usage === "object"
        ? (info.total_token_usage as Record<string, unknown>)
        : null;
      if (total) {
        tokens.inputTokens = Math.max(tokens.inputTokens, Number(total.input_tokens || 0));
        tokens.outputTokens = Math.max(tokens.outputTokens, Number(total.output_tokens || 0));
        tokens.cacheReadTokens = Math.max(
          tokens.cacheReadTokens,
          Number(total.cached_input_tokens || 0)
        );
      }
    }

    if (type === "response_item" && payload.role === "user") {
      const text = safeTextFromContent(payload.content).trim();
      if (
        text &&
        !text.startsWith("# AGENTS.md") &&
        !text.startsWith("<environment_context>") &&
        !text.startsWith("<permissions instructions>")
      ) {
        turns++;
        lastPrompt = truncate(text, 220);
        if (userPrompts.length < 30) userPrompts.push(lastPrompt);
      }
    }

    if (type === "event_msg" && payload.type === "item_completed") {
      const item = payload.item && typeof payload.item === "object"
        ? (payload.item as Record<string, unknown>)
        : null;
      if (item?.type === "UserMessage") {
        const text = safeTextFromContent(item.content).trim();
        if (text && !userPrompts.includes(truncate(text, 220))) {
          turns++;
          lastPrompt = truncate(text, 220);
          if (userPrompts.length < 30) userPrompts.push(lastPrompt);
        }
      }
    }

    // Parse apply_patch from function_call / custom_tool_call
    if (
      payload.type === "function_call" ||
      payload.type === "custom_tool_call"
    ) {
      const name = String(payload.name || "");
      let patchCandidate = "";
      if (name === "apply_patch") {
        if (typeof payload.input === "string") {
          patchCandidate = payload.input;
        } else if (typeof payload.arguments === "string") {
          try {
            const parsedArgs = JSON.parse(payload.arguments) as Record<string, unknown>;
            patchCandidate = String(parsedArgs.input || parsedArgs.patch || payload.arguments);
          } catch {
            patchCandidate = payload.arguments;
          }
        }
      } else if (name === "exec" || name === "exec_command" || name === "shell_command") {
        const rawArg = typeof payload.input === "string"
          ? payload.input
          : typeof payload.arguments === "string"
            ? payload.arguments
            : "";
        if (rawArg.includes("*** Begin Patch")) {
          patchCandidate = rawArg.slice(rawArg.indexOf("*** Begin Patch"));
        }
      }

      if (patchCandidate && (patchCandidate.includes("*** Update File:") || patchCandidate.includes("*** Add File:") || patchCandidate.includes("*** Delete File:"))) {
        for (const pf of parseApplyPatchText(patchCandidate)) {
          const fullFp = resolveFilePath(pf.filePath, cwd);
          edits.push({
            id: `codex:${sessionId}:${edits.length}`,
            agent: "codex",
            sessionId,
            sessionTitle: userPrompts[0] || sessionId,
            filePath: fullFp,
            normalizedPath: normalizeFilePath(fullFp),
            tool: `apply_patch:${pf.action}`,
            timestamp: ts || fallbackTime,
            promptSummary: lastPrompt,
            beforeSnippet: "",
            afterSnippet: "",
            patchText: pf.patchText,
          });
        }
      } else if (name === "exec" || name === "exec_command" || name === "shell_command" || name === "shell") {
        let rawArg = "";
        if (typeof payload.input === "string") {
          rawArg = payload.input;
        } else if (typeof payload.arguments === "string") {
          try {
            const parsedArgs = JSON.parse(payload.arguments) as Record<string, unknown>;
            rawArg = String(parsedArgs.cmd || parsedArgs.command || parsedArgs.input || payload.arguments);
          } catch {
            rawArg = payload.arguments;
          }
        }
        if (rawArg) {
          const writtenFiles = extractExecWrittenFiles(rawArg);
          const snippet = clipBlock(rawArg, 600);
          for (const wf of writtenFiles) {
            const fullFp = resolveFilePath(wf, cwd);
            edits.push({
              id: `codex:${sessionId}:${edits.length}`,
              agent: "codex",
              sessionId,
              sessionTitle: userPrompts[0] || sessionId,
              filePath: fullFp,
              normalizedPath: normalizeFilePath(fullFp),
              tool: "exec:write",
              timestamp: ts || fallbackTime,
              promptSummary: lastPrompt,
              beforeSnippet: "",
              afterSnippet: snippet,
              patchText: `+ [exec:write]\n${snippet.split(/\r?\n/).slice(0, 12).map((l) => `+ ${l}`).join("\n")}`,
            });
          }
        }
      }
    }
  }

  if (turns === 0 && edits.length === 0) return null;
  if (startedAt === Number.MAX_SAFE_INTEGER) startedAt = fallbackTime;
  if (updatedAt === 0) updatedAt = fallbackTime;

  const title = truncate(userPrompts[0] || `Codex ${sessionId.slice(0, 8)}`, 90);
  for (const e of edits) e.sessionTitle = title;

  const searchableText = [
    title,
    cwd,
    ...userPrompts,
    ...edits.map((e) => e.filePath),
  ]
    .join("\n")
    .toLowerCase();

  return {
    id: `codex:${sessionId}`,
    agent: "codex",
    title,
    cwd,
    branch,
    startedAt,
    updatedAt,
    turns,
    userPrompts,
    edits,
    tokens,
    sourceFile: filePath,
    searchableText,
  };
}

export function scanCodexSessions(extraDirs: string[] = []): {
  sessions: AgentSession[];
  scannedFiles: number;
} {
  const dirs = [...defaultCodexDirs(), ...extraDirs];
  const files = new Set<string>();
  for (const dir of dirs) {
    for (const f of walkFiles(dir, (fp) => fp.toLowerCase().endsWith(".jsonl"))) {
      files.add(f);
    }
  }
  const sessions: AgentSession[] = [];
  for (const f of files) {
    const s = parseCodexSessionFile(f);
    if (s) sessions.push(s);
  }
  return { sessions, scannedFiles: files.size };
}
