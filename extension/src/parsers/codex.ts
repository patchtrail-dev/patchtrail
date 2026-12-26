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
  walkFilesCapped,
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
  if (!fp || !cwd || path.win32.isAbsolute(fp) || /^file:\//i.test(fp)) return fp;
  if (/^file:\//i.test(cwd)) cwd = normalizeFilePath(cwd);
  const paths = /^[a-z]:[\\/]|^[\\/]{2}/i.test(cwd) ? path.win32 : path.posix;
  return paths.join(cwd, fp);
}

function cleanExtractedPath(raw: string): string {
  let s = raw.trim().replace(/^['"`]+|['"`]+$/g, "");
  if (!s.startsWith("\\\\") || s.startsWith("\\\\\\\\")) s = s.replace(/\\\\/g, "\\");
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

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

function messageText(content: unknown, role: "user" | "assistant"): string {
  const textType = role === "user" ? "input_text" : "output_text";
  const parts = Array.isArray(content) ? content : [content];
  const visible = parts.filter((part) => {
    const type = String(record(part)?.type || "text").toLowerCase();
    return type === textType || type === "text";
  });
  if (role === "assistant") return safeTextFromContent(visible).trim();
  return visible.map((part) => {
    const text = safeTextFromContent([part]).trim();
    if (/^# AGENTS\.md\b/i.test(text) || /^Message Type: (?:NEW_TASK|MESSAGE|FINAL_ANSWER)\s+Task name:/i.test(text)) return "";
    return text.replace(/^(?:<(environment_context|permissions instructions|codex_internal_context|subagent_notification|turn_aborted|collaboration_mode|model_switch|skill|system-reminder)\b[^>]*>[\s\S]*?(?:<\/\1>|$)\s*)+/i, "").trim();
  }).filter(Boolean).join("\n");
}

function decodeToolValue(value: unknown): unknown {
  if (typeof value === "string" && value.trimStart().startsWith("{")) {
    try {
      return JSON.parse(value);
    } catch {
      // A raw shell command may also start with a brace.
    }
  }
  return value;
}

function failedPatch(payload: Record<string, unknown>): boolean {
  if (payload.success === false || payload.is_error === true || /^(failed|error|cancelled|canceled|declined)$/i.test(String(payload.status))) return true;
  const output = decodeToolValue(payload.output);
  const result = record(output);
  const exitCode = record(result?.metadata)?.exit_code ?? result?.exit_code;
  if (result?.success === false || (typeof exitCode === "number" && exitCode !== 0)) return true;
  const message = String(result?.output ?? output ?? "").trim();
  if (/\bProcess exited with code\s+(?!0\b)\d+\b/i.test(message)) return true;
  if (/\bexit(?:ed with)?\s+code\s*[:=]?\s*(?!0\b)-?\d+\b/i.test(message)) return true;
  return /^(?:apply_patch (?:verification )?failed|failed to (?:find expected lines|read file|apply patch)|patch (?:rejected|failed)|error:)/i.test(message);
}

export function parseCodexSessionFile(filePath: string): AgentSession | null {
  const rows = readJsonlLines(filePath);
  if (rows.length === 0) return null;

  const fallbackTime = fileMtimeMs(filePath);
  let sessionId = path.basename(filePath, ".jsonl");
  let cwd = "";
  let branch = "";
  let isSubagent = false;
  let startedAt = Number.MAX_SAFE_INTEGER;
  let updatedAt = 0;
  let lastUserText = "";
  const promptSources = new Set<string>();
  let lastPrompt = "";
  const userPrompts: string[] = [];
  let lastAssistantReply: AgentSession["lastAssistantReply"];
  const edits: FileEditEvent[] = [];
  const tokens: TokenUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
  let seenTokenRecord = false;

  const failedCalls = new Set<string>();
  for (const row of rows) {
    const payload = record(record(row)?.payload);
    if (!payload || typeof payload.call_id !== "string") continue;
    if (payload.type === "patch_apply_end" || payload.type === "custom_tool_call_output" || payload.type === "function_call_output") {
      if (failedPatch(payload)) failedCalls.add(payload.call_id);
    }
  }

  for (const [index, raw] of rows.entries()) {
    if (index === rows.tailStart) {
      // Never attribute edits in the tail to a request before the unread gap.
      lastPrompt = "";
      lastAssistantReply = undefined;
      promptSources.clear();
    }
    const rec = record(raw);
    if (!rec) continue;
    const ts = parseTimestamp(rec.timestamp, fallbackTime);
    if (ts > 0) {
      startedAt = Math.min(startedAt, ts);
      updatedAt = Math.max(updatedAt, ts);
    }
    const type = String(rec.type || "");
    const payload = record(rec.payload);
    if (!payload) continue;

    if (type === "session_meta") {
      if (typeof payload.id === "string" && payload.id) sessionId = payload.id;
      else if (typeof payload.session_id === "string" && payload.session_id) {
        sessionId = payload.session_id;
      }
      if (typeof payload.cwd === "string") cwd = payload.cwd;
      const gitBranch = record(payload.git)?.branch ?? payload.branch;
      if (typeof gitBranch === "string") branch = gitBranch;
      isSubagent = payload.source === "subagent" || Boolean(record(payload.source)?.subagent);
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

    if (type === "turn_context" && typeof payload.cwd === "string") cwd = payload.cwd;
    const event = type === "event_msg" ? payload.type : undefined;
    const item = event === "item_completed" ? record(payload.item) : undefined;
    const isMessage = type === "response_item" && (payload.type === "message" || !payload.type);
    if (event === "task_started" || event === "turn_started") promptSources.clear();
    if ((isMessage && payload.role === "user") || event === "user_message" || item?.type === "UserMessage") {
      const content = item?.content ?? payload.message ?? payload.content;
      const prompt = messageText(content, "user");
      const source = String(event || type);
      // Codex may mirror one request across several record formats. A repeated
      // request in the same format is a real new turn, even if the text matches.
      if (prompt) {
        if (!promptSources.size || promptSources.has(source) || lastUserText !== prompt) {
          lastUserText = prompt;
          userPrompts.push(truncate(prompt, 220));
          lastPrompt = truncate(prompt, 220);
          promptSources.clear();
        }
        promptSources.add(source);
      }
    }

    const assistant = (isMessage && payload.role === "assistant") || event === "agent_message"
      ? payload
      : item?.type === "AgentMessage" ? item : undefined;
    const phase = assistant?.phase;
    const finalContent = event === "task_complete" ? payload.last_agent_message
      : phase == null || phase === "final_answer" ? assistant?.content ?? assistant?.message : undefined;
    if (finalContent) {
      const reply = messageText(finalContent, "assistant");
      if (reply) {
        lastAssistantReply = { text: clipBlock(reply, 8000), timestamp: ts };
        promptSources.clear();
      }
    }

    if (payload.type !== "function_call" && payload.type !== "custom_tool_call") continue;
    const name = String(payload.name || "");
    const isShell = ["exec", "exec_command", "shell_command", "shell"].includes(name);
    if (name !== "apply_patch" && !isShell) continue;
    const input = decodeToolValue(payload.input ?? payload.arguments);
    const args = record(input);
    const command = args?.cmd ?? args?.command ?? args?.input ?? args?.patch ?? input;
    const rawArg = Array.isArray(command) ? command.join(" ") : String(command ?? "");
    const workdir = args?.workdir ?? payload.workdir;
    const base = typeof workdir === "string" && workdir ? resolveFilePath(workdir, cwd) : cwd;
    const patchStart = rawArg.indexOf("*** Begin Patch");
    if (name === "apply_patch" || patchStart >= 0) {
      if (failedCalls.has(String(payload.call_id)) || failedPatch(payload)) continue;
      const patch = patchStart >= 0 ? rawArg.slice(patchStart) : rawArg;
      for (const pf of parseApplyPatchText(patch)) {
        const fullFp = resolveFilePath(pf.filePath, base);
        edits.push({
          id: `codex:${sessionId}:${edits.length}`,
          agent: "codex",
          sessionId,
          sessionTitle: "",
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
    } else {
      if (failedCalls.has(String(payload.call_id)) || failedPatch(payload)) continue;
      const snippet = clipBlock(rawArg, 600);
      for (const wf of extractExecWrittenFiles(rawArg)) {
        const fullFp = resolveFilePath(wf, base);
        edits.push({
          id: `codex:${sessionId}:${edits.length}`,
          agent: "codex",
          sessionId,
          sessionTitle: "",
          filePath: fullFp,
          normalizedPath: normalizeFilePath(fullFp),
          tool: "exec:write",
          inferred: true,
          timestamp: ts || fallbackTime,
          promptSummary: lastPrompt,
          beforeSnippet: "",
          afterSnippet: snippet,
          patchText: "+ [exec:write]\n" + snippet.split(/\r?\n/).slice(0, 12).map((l) => "+ " + l).join("\n"),
        });
      }
    }
  }

  const turns = userPrompts.length;
  if (turns === 0 && edits.length === 0) return null;
  if (startedAt === Number.MAX_SAFE_INTEGER) startedAt = fallbackTime;
  if (updatedAt === 0) updatedAt = fallbackTime;

  const title = truncate(userPrompts[0] || `Codex ${sessionId.slice(0, 8)}`, 90);
  for (const e of edits) e.sessionTitle = title;

  const searchableText = [
    title,
    cwd,
    branch,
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
    lastAssistantReply,
    historyTruncated: rows.historyTruncated,
    isSubagent,
    edits,
    tokens,
    sourceFile: filePath,
    searchableText,
  };
}

export function scanCodexSessions(extraDirs: string[] = []): {
  sessions: AgentSession[];
  scannedFiles: number;
  warnings: string[];
} {
  const dirs = [...defaultCodexDirs(), ...extraDirs];
  const files = new Set<string>();
  const warnings: string[] = [];
  for (const dir of dirs) {
    const res = walkFilesCapped(dir, (fp) => fp.toLowerCase().endsWith(".jsonl"), 8, 1000);
    if (res.truncated) {
      warnings.push(
        `Codex scan cap reached in "${dir}" (kept newest ${res.files.length} of ${res.totalMatched}+ logs).`
      );
    }
    for (const f of res.files) {
      files.add(f);
    }
  }
  const sessions: AgentSession[] = [];
  for (const f of files) {
    const s = parseCodexSessionFile(f);
    if (s) sessions.push(s);
  }
  return { sessions, scannedFiles: files.size, warnings };
}
