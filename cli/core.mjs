// src/index/store.ts
import * as path6 from "node:path";
import { createHash } from "node:crypto";

// src/parsers/claude.ts
import * as os from "node:os";
import * as path2 from "node:path";

// src/utils.ts
import * as fs from "node:fs";
import * as path from "node:path";
function normalizeFilePath(raw) {
  if (!raw) return "";
  let p = raw.trim().replace(/\\/g, "/");
  if (!p) return "";
  if (/^file:\//i.test(p)) {
    try {
      const url = new URL(p);
      p = url.hostname ? "//" + url.hostname + url.pathname : url.pathname;
      p = decodeURIComponent(p).replace(/\\/g, "/");
    } catch {
    }
    if (/^\/[a-z]:\//i.test(p)) p = p.slice(1);
  }
  p = p.replace(/^\/\/\?\/UNC\//i, "//").replace(/^\/\/\?\/(?=[a-z]:\/)/i, "");
  if (/^[a-z]:\/|^\/\/[^/]/i.test(p)) {
    return path.win32.normalize(p).replace(/\\/g, "/").toLowerCase();
  }
  return path.posix.normalize(p);
}
function parseTimestamp(value, fallback = 0) {
  if (typeof value === "number" && Number.isFinite(value)) {
    if (Math.abs(value) > 864e13) return fallback;
    return value > 0 && value < 1e11 ? value * 1e3 : value;
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return fallback;
}
function truncate(text, maxLen) {
  const clean = (text || "").replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, Math.max(0, maxLen - 1)) + "\u2026";
}
function clipBlock(text, maxLen = 1200) {
  const s = String(text ?? "");
  if (s.length <= maxLen) return s;
  return s.slice(0, maxLen) + "\n\u2026 [truncated]";
}
function makeUnifiedPreview(before, after) {
  const bLines = before ? before.split(/\r?\n/).slice(0, 20) : [];
  const aLines = after ? after.split(/\r?\n/).slice(0, 20) : [];
  const out = [];
  for (const line of bLines) out.push(`- ${line}`);
  for (const line of aLines) out.push(`+ ${line}`);
  return out.join("\n");
}
function walkFilesCapped(rootDir, predicate, maxDepth = 8, maxFiles = 400, safetyCeiling = 1e4) {
  const candidates = [];
  if (!rootDir || !fs.existsSync(rootDir)) {
    return { files: [], totalMatched: 0, truncated: false };
  }
  let ceilingHit = false;
  const stack = [{ dir: rootDir, depth: 0 }];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (candidates.length >= safetyCeiling) {
        ceilingHit = true;
        break;
      }
      const full = path.join(current.dir, entry.name);
      if (entry.isDirectory()) {
        if (current.depth < maxDepth && entry.name !== "node_modules" && entry.name !== ".git") {
          stack.push({ dir: full, depth: current.depth + 1 });
        }
      } else if (entry.isFile() && predicate(full)) {
        candidates.push(full);
      }
    }
    if (ceilingHit) break;
  }
  const totalMatched = candidates.length;
  if (totalMatched <= maxFiles && !ceilingHit) {
    return { files: candidates, totalMatched, truncated: false };
  }
  const ranked = candidates.map((filePath) => ({ filePath, mtime: fileMtimeMs(filePath) })).sort((a, b) => b.mtime - a.mtime);
  return {
    files: ranked.slice(0, maxFiles).map((r) => r.filePath),
    totalMatched,
    truncated: ceilingHit || totalMatched > maxFiles
  };
}
function readRange(fd, offset, length) {
  const buffer = Buffer.allocUnsafe(length);
  let read = 0;
  while (read < length) {
    const count = fs.readSync(fd, buffer, read, length - read, offset + read);
    if (count === 0) break;
    read += count;
  }
  return buffer.subarray(0, read);
}
function appendJsonl(rows, bytes) {
  for (const line of bytes.toString("utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      rows.push(JSON.parse(trimmed));
    } catch {
    }
  }
}
function readJsonlLines(filePath, maxBytes = 12 * 1024 * 1024) {
  const rows = [];
  try {
    const fd = fs.openSync(filePath, "r");
    try {
      const { size } = fs.fstatSync(fd);
      if (size <= maxBytes) {
        appendJsonl(rows, readRange(fd, 0, size));
      } else {
        const headBytes = Math.min(1024 * 1024, Math.floor(maxBytes / 4));
        const tailBytes = maxBytes - headBytes;
        const head = readRange(fd, 0, headBytes);
        appendJsonl(rows, head.subarray(0, head.lastIndexOf(10) + 1));
        rows.historyTruncated = true;
        rows.tailStart = rows.length;
        const tail = readRange(fd, size - tailBytes, tailBytes);
        const newline = tail.indexOf(10);
        if (newline >= 0) appendJsonl(rows, tail.subarray(newline + 1));
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
  return rows;
}
function fileMtimeMs(filePath) {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return Date.now();
  }
}
function safeTextFromContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const item of content) {
      if (typeof item === "string") {
        parts.push(item);
      } else if (item && typeof item === "object") {
        const obj = item;
        if (typeof obj.text === "string") parts.push(obj.text);
        else if (typeof obj.content === "string") parts.push(obj.content);
      }
    }
    return parts.join("\n");
  }
  return "";
}
function stripSystemNoise(text) {
  const cleaned = text.replace(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/g, "$1").replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "").replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/g, "").replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "").trim();
  const handoffPrefix = "The saved chat history below provides context for the new user message that follows it.";
  if (cleaned.toLowerCase().startsWith(handoffPrefix.toLowerCase())) {
    const marker = "Use the current user message for instructions.";
    const markerIdx = cleaned.indexOf(marker);
    const trailing = markerIdx >= 0 ? cleaned.slice(markerIdx + marker.length).trim() : "";
    const excerptScope = markerIdx >= 0 ? cleaned.slice(0, markerIdx) : cleaned;
    const userMatch = excerptScope.match(/\[user\]\s*([\s\S]*?)(?=\r?\n\[|\r?\n```|$)/i);
    let excerptPrompt = "";
    if (userMatch && userMatch[1]) {
      excerptPrompt = userMatch[1].replace(/\b(?:orcaTabId|tabKind|orcaSessionId)\s*:[\s\S]*$/i, "").replace(/\s+/g, " ").trim();
    }
    const isGenericContinuation = trailing.length <= 6 || /^(继续|ok|okay|continue|go|go ahead|proceed|yes|好|好的|收到)[.!。！]?$/i.test(trailing);
    if (!isGenericContinuation) return trailing;
    if (excerptPrompt) return excerptPrompt;
    return trailing;
  }
  return cleaned;
}

// src/parsers/claude.ts
function defaultClaudeDirs() {
  return [path2.join(os.homedir(), ".claude", "projects")];
}
function parseClaudeSessionFile(filePath) {
  const rows = readJsonlLines(filePath);
  if (rows.length === 0) return null;
  const fallbackTime = fileMtimeMs(filePath);
  const id = path2.basename(filePath, ".jsonl");
  let cwd = "";
  let branch = "";
  let startedAt = Number.MAX_SAFE_INTEGER;
  let updatedAt = 0;
  let turns = 0;
  let lastPrompt = "";
  const userPrompts = [];
  const edits = [];
  let lastAssistantReply;
  let isSubagent = false;
  const failedTools = /* @__PURE__ */ new Set();
  for (const row of rows) {
    if (!row || typeof row !== "object" || !("message" in row)) continue;
    const message = row.message;
    if (!Array.isArray(message?.content)) continue;
    for (const block of message.content) {
      if (block?.type === "tool_result" && block.is_error === true && typeof block.tool_use_id === "string") {
        failedTools.add(block.tool_use_id);
      }
    }
  }
  const tokens = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0
  };
  for (const [index, raw] of rows.entries()) {
    if (index === rows.tailStart) {
      lastPrompt = "";
      lastAssistantReply = void 0;
    }
    if (!raw || typeof raw !== "object") continue;
    const rec = raw;
    const ts = parseTimestamp(rec.timestamp, fallbackTime);
    if (ts > 0) {
      startedAt = Math.min(startedAt, ts);
      updatedAt = Math.max(updatedAt, ts);
    }
    if (rec.isSidechain === true) isSubagent = true;
    if (!cwd && typeof rec.cwd === "string") cwd = rec.cwd;
    if (!branch && typeof rec.gitBranch === "string") branch = rec.gitBranch;
    const type = rec.type;
    const msg = rec.message && typeof rec.message === "object" ? rec.message : null;
    if (type === "user" && msg) {
      const content = msg.content;
      const text = safeTextFromContent(content).trim();
      const hasOnlyToolResults = Array.isArray(content) && content.length > 0 && content.every(
        (item) => item && typeof item === "object" && item.type === "tool_result"
      );
      if (!hasOnlyToolResults && text && !text.startsWith("<local-command")) {
        turns++;
        lastPrompt = truncate(text, 220);
        userPrompts.push(lastPrompt);
      }
    }
    if (type === "assistant" && msg) {
      const usage = msg.usage && typeof msg.usage === "object" ? msg.usage : null;
      if (usage) {
        tokens.inputTokens += Number(usage.input_tokens || 0);
        tokens.outputTokens += Number(usage.output_tokens || 0);
        tokens.cacheReadTokens += Number(usage.cache_read_input_tokens || 0);
        tokens.cacheWriteTokens += Number(usage.cache_creation_input_tokens || 0);
      }
      const content = msg.content;
      const publicText = Array.isArray(content) ? content.filter((block) => block?.type === "text" && typeof block.text === "string") : content;
      const reply = safeTextFromContent(publicText).trim();
      if (reply && (!msg.stop_reason || msg.stop_reason === "end_turn") && !(Array.isArray(content) && content.some((block) => block?.type === "tool_use"))) {
        lastAssistantReply = { text: clipBlock(reply, 8e3), timestamp: ts };
      }
      if (Array.isArray(content)) {
        for (const item of content) {
          if (!item || typeof item !== "object") continue;
          const block = item;
          if (block.type !== "tool_use" || failedTools.has(String(block.id))) continue;
          const name = String(block.name || "");
          const input = block.input && typeof block.input === "object" ? block.input : null;
          if (!input) continue;
          if (name === "Edit") {
            const fp = String(input.file_path || "");
            if (!fp) continue;
            const before = clipBlock(String(input.old_string ?? ""));
            const after = clipBlock(String(input.new_string ?? ""));
            edits.push({
              id: `claude:${id}:${edits.length}`,
              agent: "claude",
              sessionId: id,
              sessionTitle: userPrompts[0] || id,
              filePath: fp,
              normalizedPath: normalizeFilePath(fp),
              tool: "Edit",
              timestamp: ts || fallbackTime,
              promptSummary: lastPrompt,
              beforeSnippet: before,
              afterSnippet: after,
              patchText: makeUnifiedPreview(before, after)
            });
          } else if (name === "MultiEdit") {
            const fp = String(input.file_path || "");
            const list = Array.isArray(input.edits) ? input.edits : [];
            if (!fp) continue;
            for (const sub of list) {
              if (!sub || typeof sub !== "object") continue;
              const s = sub;
              const before = clipBlock(String(s.old_string ?? ""));
              const after = clipBlock(String(s.new_string ?? ""));
              edits.push({
                id: `claude:${id}:${edits.length}`,
                agent: "claude",
                sessionId: id,
                sessionTitle: userPrompts[0] || id,
                filePath: fp,
                normalizedPath: normalizeFilePath(fp),
                tool: "MultiEdit",
                timestamp: ts || fallbackTime,
                promptSummary: lastPrompt,
                beforeSnippet: before,
                afterSnippet: after,
                patchText: makeUnifiedPreview(before, after)
              });
            }
          } else if (name === "Write") {
            const fp = String(input.file_path || "");
            if (!fp) continue;
            const after = clipBlock(String(input.content ?? ""));
            edits.push({
              id: `claude:${id}:${edits.length}`,
              agent: "claude",
              sessionId: id,
              sessionTitle: userPrompts[0] || id,
              filePath: fp,
              normalizedPath: normalizeFilePath(fp),
              tool: "Write",
              timestamp: ts || fallbackTime,
              promptSummary: lastPrompt,
              beforeSnippet: "",
              afterSnippet: after,
              patchText: makeUnifiedPreview("", after)
            });
          }
        }
      }
    }
  }
  if (turns === 0 && edits.length === 0) return null;
  if (startedAt === Number.MAX_SAFE_INTEGER) startedAt = fallbackTime;
  if (updatedAt === 0) updatedAt = fallbackTime;
  const title = truncate(userPrompts[0] || `Session ${id.slice(0, 8)}`, 90);
  for (const e of edits) e.sessionTitle = title;
  const isNoise = edits.length === 0 && turns <= 1 && /^(reply\b|pong\b|ok\b|\[orca:.*first run|请只回复一行)/i.test(title.trim());
  const searchableText = [
    title,
    cwd,
    branch,
    ...userPrompts,
    ...edits.map((e) => e.filePath)
  ].join("\n").toLowerCase();
  return {
    id: `claude:${id}`,
    agent: "claude",
    title,
    cwd,
    branch,
    startedAt,
    updatedAt,
    turns,
    userPrompts,
    isSubagent,
    lastAssistantReply,
    edits,
    tokens,
    historyTruncated: rows.historyTruncated,
    sourceFile: filePath,
    searchableText,
    isNoise
  };
}
function scanClaudeSessions(extraDirs = []) {
  const dirs = [...defaultClaudeDirs(), ...extraDirs];
  const files = /* @__PURE__ */ new Set();
  const warnings = [];
  for (const dir of dirs) {
    const res = walkFilesCapped(dir, (fp) => fp.toLowerCase().endsWith(".jsonl"), 8, 1e3);
    if (res.truncated) {
      warnings.push(
        `Claude scan cap reached in "${dir}" (kept newest ${res.files.length} of ${res.totalMatched}+ logs).`
      );
    }
    for (const f of res.files) {
      files.add(f);
    }
  }
  const sessions = [];
  for (const f of files) {
    const s = parseClaudeSessionFile(f);
    if (s) sessions.push(s);
  }
  return { sessions, scannedFiles: files.size, warnings };
}

// src/parsers/codex.ts
import * as os2 from "node:os";
import * as path3 from "node:path";
function defaultCodexDirs() {
  const dirs = [path3.join(os2.homedir(), ".codex", "sessions")];
  if (process.env.APPDATA) {
    dirs.push(
      path3.join(process.env.APPDATA, "orca", "codex-runtime-home", "home", "sessions")
    );
  }
  return dirs;
}
function parseApplyPatchText(patchText) {
  const results = [];
  const lines = patchText.split(/\r?\n/);
  let current = null;
  let body = [];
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
        action: m[1],
        filePath: m[2].trim(),
        patchText: ""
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
function resolveFilePath(fp, cwd) {
  if (!fp || !cwd || path3.win32.isAbsolute(fp) || /^file:\//i.test(fp)) return fp;
  if (/^file:\//i.test(cwd)) cwd = normalizeFilePath(cwd);
  const paths = /^[a-z]:[\\/]|^[\\/]{2}/i.test(cwd) ? path3.win32 : path3.posix;
  return paths.join(cwd, fp);
}
function cleanExtractedPath(raw) {
  let s = raw.trim().replace(/^['"`]+|['"`]+$/g, "");
  if (!s.startsWith("\\\\") || s.startsWith("\\\\\\\\")) s = s.replace(/\\\\/g, "\\");
  if (!s || s.length < 3 || s.length > 260 || /^https?:\/\//i.test(s) || s.includes("${") || s.includes("\n") || !/[./\\]/.test(s)) {
    return "";
  }
  return s;
}
function extractExecWrittenFiles(raw) {
  const found = /* @__PURE__ */ new Set();
  const patterns = [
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
    /(?:^|[^>&2])>\s*([A-Za-z]:[\\/][^\s;|&"'`<>]+\.[A-Za-z0-9]+)/gm
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(raw)) !== null && found.size < 5) {
      const candidate = m[2] !== void 0 ? m[2] : m[1];
      const cleaned = cleanExtractedPath(candidate);
      if (cleaned) found.add(cleaned);
    }
    if (found.size >= 5) break;
  }
  return [...found];
}
function record(value) {
  return value && typeof value === "object" ? value : void 0;
}
function messageText(content, role) {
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
function decodeToolValue(value) {
  if (typeof value === "string" && value.trimStart().startsWith("{")) {
    try {
      return JSON.parse(value);
    } catch {
    }
  }
  return value;
}
function failedPatch(payload) {
  if (payload.success === false || payload.is_error === true || /^(failed|error|cancelled|canceled|declined)$/i.test(String(payload.status))) return true;
  const output = decodeToolValue(payload.output);
  const result = record(output);
  const exitCode = record(result?.metadata)?.exit_code ?? result?.exit_code;
  if (result?.success === false || typeof exitCode === "number" && exitCode !== 0) return true;
  const message = String(result?.output ?? output ?? "").trim();
  if (/\bProcess exited with code\s+(?!0\b)\d+\b/i.test(message)) return true;
  if (/\bexit(?:ed with)?\s+code\s*[:=]?\s*(?!0\b)-?\d+\b/i.test(message)) return true;
  return /^(?:apply_patch (?:verification )?failed|failed to (?:find expected lines|read file|apply patch)|patch (?:rejected|failed)|error:)/i.test(message);
}
function parseCodexSessionFile(filePath) {
  const rows = readJsonlLines(filePath);
  if (rows.length === 0) return null;
  const fallbackTime = fileMtimeMs(filePath);
  let sessionId = path3.basename(filePath, ".jsonl");
  let cwd = "";
  let branch = "";
  let isSubagent = false;
  let startedAt = Number.MAX_SAFE_INTEGER;
  let updatedAt = 0;
  let lastUserText = "";
  const promptSources = /* @__PURE__ */ new Set();
  let lastPrompt = "";
  const userPrompts = [];
  let lastAssistantReply;
  const edits = [];
  const tokens = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0
  };
  let seenTokenRecord = false;
  const failedCalls = /* @__PURE__ */ new Set();
  for (const row of rows) {
    const payload = record(record(row)?.payload);
    if (!payload || typeof payload.call_id !== "string") continue;
    if (payload.type === "patch_apply_end" || payload.type === "custom_tool_call_output" || payload.type === "function_call_output") {
      if (failedPatch(payload)) failedCalls.add(payload.call_id);
    }
  }
  for (const [index, raw] of rows.entries()) {
    if (index === rows.tailStart) {
      lastPrompt = "";
      lastAssistantReply = void 0;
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
      const u = payload.usage && typeof payload.usage === "object" ? payload.usage : null;
      if (u) {
        seenTokenRecord = true;
        tokens.inputTokens += Number(u.input_tokens || 0);
        tokens.outputTokens += Number(u.output_tokens || 0);
        tokens.cacheReadTokens += Number(u.cached_input_tokens || u.cache_read_input_tokens || 0);
      }
    }
    if (!seenTokenRecord && type === "event_msg" && payload.type === "token_count") {
      const info = payload.info && typeof payload.info === "object" ? payload.info : null;
      const total = info?.total_token_usage && typeof info.total_token_usage === "object" ? info.total_token_usage : null;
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
    const event = type === "event_msg" ? payload.type : void 0;
    const item = event === "item_completed" ? record(payload.item) : void 0;
    const isMessage = type === "response_item" && (payload.type === "message" || !payload.type);
    if (event === "task_started" || event === "turn_started") promptSources.clear();
    if (isMessage && payload.role === "user" || event === "user_message" || item?.type === "UserMessage") {
      const content = item?.content ?? payload.message ?? payload.content;
      const prompt = messageText(content, "user");
      const source = String(event || type);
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
    const assistant = isMessage && payload.role === "assistant" || event === "agent_message" ? payload : item?.type === "AgentMessage" ? item : void 0;
    const phase = assistant?.phase;
    const finalContent = event === "task_complete" ? payload.last_agent_message : phase == null || phase === "final_answer" ? assistant?.content ?? assistant?.message : void 0;
    if (finalContent) {
      const reply = messageText(finalContent, "assistant");
      if (reply) {
        lastAssistantReply = { text: clipBlock(reply, 8e3), timestamp: ts };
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
          patchText: pf.patchText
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
          patchText: "+ [exec:write]\n" + snippet.split(/\r?\n/).slice(0, 12).map((l) => "+ " + l).join("\n")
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
    ...edits.map((e) => e.filePath)
  ].join("\n").toLowerCase();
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
    searchableText
  };
}
function scanCodexSessions(extraDirs = []) {
  const dirs = [...defaultCodexDirs(), ...extraDirs];
  const files = /* @__PURE__ */ new Set();
  const warnings = [];
  for (const dir of dirs) {
    const res = walkFilesCapped(dir, (fp) => fp.toLowerCase().endsWith(".jsonl"), 8, 1e3);
    if (res.truncated) {
      warnings.push(
        `Codex scan cap reached in "${dir}" (kept newest ${res.files.length} of ${res.totalMatched}+ logs).`
      );
    }
    for (const f of res.files) {
      files.add(f);
    }
  }
  const sessions = [];
  for (const f of files) {
    const s = parseCodexSessionFile(f);
    if (s) sessions.push(s);
  }
  return { sessions, scannedFiles: files.size, warnings };
}

// src/parsers/gemini.ts
import * as fs2 from "node:fs";
import * as os3 from "node:os";
import * as path4 from "node:path";
function defaultGeminiCliDirs() {
  return [path4.join(os3.homedir(), ".gemini", "tmp")];
}
function defaultAntigravityDirs() {
  const dirs = [path4.join(os3.homedir(), ".gemini", "antigravity", "brain")];
  if (process.env.APPDATA) {
    dirs.push(path4.join(process.env.APPDATA, "orca", "agy-sessions"));
  }
  return dirs;
}
function parseGeminiCliSessionFile(filePath) {
  let parsed;
  try {
    parsed = JSON.parse(fs2.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const data = parsed;
  const messages = Array.isArray(data.messages) ? data.messages : [];
  if (messages.length === 0) return null;
  const fallbackTime = fileMtimeMs(filePath);
  const id = String(data.sessionId || path4.basename(filePath, ".json"));
  let startedAt = parseTimestamp(data.startTime, fallbackTime);
  let updatedAt = parseTimestamp(data.lastUpdated, fallbackTime);
  let turns = 0;
  let lastPrompt = "";
  const userPrompts = [];
  let lastAssistantReply;
  const edits = [];
  const tokens = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0
  };
  for (const m of messages) {
    if (!m || typeof m !== "object") continue;
    const msg = m;
    const ts = parseTimestamp(msg.timestamp, fallbackTime);
    if (ts > 0) {
      startedAt = Math.min(startedAt, ts);
      updatedAt = Math.max(updatedAt, ts);
    }
    if (msg.type === "user") {
      const text = truncate(safeTextFromContent(msg.content), 220);
      if (text) {
        turns++;
        lastPrompt = text;
        userPrompts.push(text);
      }
    }
    if (msg.tokens && typeof msg.tokens === "object") {
      const t = msg.tokens;
      tokens.inputTokens += Number(t.input || t.inputTokens || 0);
      tokens.outputTokens += Number(t.output || t.outputTokens || 0);
      tokens.cacheReadTokens += Number(t.cached || t.cacheReadTokens || 0);
    }
    const toolCalls = Array.isArray(msg.toolCalls) ? msg.toolCalls : [];
    if (msg.type === "gemini" && !toolCalls.length) {
      const content = Array.isArray(msg.content) ? msg.content.filter((part) => part && !part.thought && (!part.type || part.type === "text")) : msg.content;
      const reply = safeTextFromContent(content).trim();
      if (reply) lastAssistantReply = { text: clipBlock(reply, 8e3), timestamp: ts };
    }
    for (const tcRaw of toolCalls) {
      if (!tcRaw || typeof tcRaw !== "object") continue;
      const tc = tcRaw;
      if (tc.status === "error" || tc.status === "cancelled") continue;
      const name = String(tc.name || "");
      const args = tc.args && typeof tc.args === "object" ? tc.args : null;
      if (!args) continue;
      if (name === "write_file" || name === "replace" || name === "edit_file") {
        const fp = String(args.file_path || args.Path || args.path || "");
        if (!fp) continue;
        const before = clipBlock(String(args.old_string ?? args.Target ?? ""));
        const after = clipBlock(String(args.new_string ?? args.Replacement ?? args.content ?? args.Content ?? ""));
        edits.push({
          id: `gemini:${id}:${edits.length}`,
          agent: "gemini",
          sessionId: id,
          sessionTitle: userPrompts[0] || id,
          filePath: fp,
          normalizedPath: normalizeFilePath(fp),
          tool: name,
          timestamp: ts || fallbackTime,
          promptSummary: lastPrompt,
          beforeSnippet: before,
          afterSnippet: after,
          patchText: makeUnifiedPreview(before, after)
        });
      }
    }
  }
  if (turns === 0 && edits.length === 0) return null;
  const title = truncate(userPrompts[0] || `Gemini ${id.slice(0, 8)}`, 90);
  for (const e of edits) e.sessionTitle = title;
  return {
    id: `gemini:${id}`,
    agent: "gemini",
    title,
    cwd: String(data.projectDir || ""),
    branch: "",
    startedAt,
    updatedAt,
    turns,
    userPrompts,
    lastAssistantReply,
    edits,
    tokens,
    sourceFile: filePath,
    searchableText: [title, ...userPrompts, ...edits.map((e) => e.filePath)].join("\n").toLowerCase()
  };
}
function conversationDirectory(filePath) {
  const dir = path4.dirname(filePath);
  return path4.basename(dir) === "logs" && path4.basename(path4.dirname(dir)) === ".system_generated" ? path4.dirname(path4.dirname(dir)) : dir;
}
function isAntigravityToolFailure(resultRow) {
  if (!resultRow || typeof resultRow !== "object") return false;
  const r = resultRow;
  const status = String(r.status || "").toUpperCase();
  if (/^(ERROR|INVALID|FAILED|CANCELLED|CANCELED|DENIED|REJECTED)$/.test(status)) {
    return true;
  }
  if (typeof r.error === "string" && r.error.trim().length > 0) {
    return true;
  }
  return false;
}
function collectAntigravityToolResults(rows, startIdx, count) {
  const results = [];
  for (let k = startIdx + 1; k < rows.length && results.length < count; k++) {
    const next = rows[k];
    if (!next || typeof next !== "object") continue;
    const t = String(next.type || "");
    if (t === "PLANNER_RESPONSE" || t === "USER_INPUT") break;
    if (t === "GENERIC") results.push(next);
  }
  return results;
}
function parseAntigravityTranscriptFile(filePath) {
  const rows = readJsonlLines(filePath);
  if (rows.length === 0) return null;
  const fallbackTime = fileMtimeMs(filePath);
  const id = path4.basename(conversationDirectory(filePath));
  let startedAt = Number.MAX_SAFE_INTEGER;
  let updatedAt = 0;
  let turns = 0;
  let lastPrompt = "";
  let firstSystemHint = "";
  const userPrompts = [];
  let lastAssistantReply;
  const edits = [];
  const tokens = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0
  };
  for (const [index, raw] of rows.entries()) {
    if (index === rows.tailStart) {
      lastPrompt = "";
      lastAssistantReply = void 0;
    }
    if (!raw || typeof raw !== "object") continue;
    const rec = raw;
    const ts = parseTimestamp(rec.created_at || rec.timestamp, fallbackTime);
    if (ts > 0) {
      startedAt = Math.min(startedAt, ts);
      updatedAt = Math.max(updatedAt, ts);
    }
    const type = String(rec.type || "");
    if (type === "USER_INPUT") {
      const cleaned = stripSystemNoise(String(rec.content || ""));
      if (cleaned) {
        turns++;
        lastPrompt = truncate(cleaned, 220);
        userPrompts.push(lastPrompt);
      }
    }
    if (type === "SYSTEM_MESSAGE" && !firstSystemHint) {
      const rawSys = String(rec.content || "").replace(/<\/?SYSTEM_MESSAGE>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      if (rawSys && !/^Plan mode is/i.test(rawSys) && !/^\[Notice\]/i.test(rawSys)) {
        firstSystemHint = truncate(rawSys, 60);
      }
    }
    if (type === "PLANNER_RESPONSE") {
      tokens.inputTokens += Number(rec.input_tokens || 0);
      tokens.outputTokens += Number(rec.output_tokens || 0);
      tokens.cacheReadTokens += Number(rec.cache_read_tokens || 0);
      const toolCalls = Array.isArray(rec.tool_calls) ? rec.tool_calls : [];
      const toolResults = toolCalls.length ? collectAntigravityToolResults(rows, index, toolCalls.length) : [];
      if (!toolCalls.length && typeof rec.content === "string" && rec.content.trim()) {
        lastAssistantReply = { text: clipBlock(rec.content.trim(), 8e3), timestamp: ts };
      }
      for (const [tcIdx, tcRaw] of toolCalls.entries()) {
        if (!tcRaw || typeof tcRaw !== "object") continue;
        if (isAntigravityToolFailure(toolResults[tcIdx])) continue;
        const tc = tcRaw;
        const name = String(tc.name || "");
        const args = tc.args && typeof tc.args === "object" ? tc.args : null;
        if (!args) continue;
        if (name === "edit_file" || name === "write_file") {
          const fp = String(args.Path || args.path || args.file_path || "");
          if (!fp) continue;
          if (name === "edit_file") {
            const singleTarget = args.Target !== void 0 ? String(args.Target) : "";
            const singleRep = args.Replacement !== void 0 ? String(args.Replacement) : "";
            if (Array.isArray(args.Edits)) {
              for (const subRaw of args.Edits) {
                if (!subRaw || typeof subRaw !== "object") continue;
                const sub = subRaw;
                const before = clipBlock(String(sub.Target ?? ""));
                const after = clipBlock(String(sub.Replacement ?? ""));
                edits.push({
                  id: `antigravity:${id}:${edits.length}`,
                  agent: "antigravity",
                  sessionId: id,
                  sessionTitle: userPrompts[0] || id,
                  filePath: fp,
                  normalizedPath: normalizeFilePath(fp),
                  tool: "edit_file",
                  timestamp: ts || fallbackTime,
                  promptSummary: lastPrompt,
                  beforeSnippet: before,
                  afterSnippet: after,
                  patchText: makeUnifiedPreview(before, after)
                });
              }
            } else {
              const before = clipBlock(singleTarget);
              const after = clipBlock(singleRep);
              edits.push({
                id: `antigravity:${id}:${edits.length}`,
                agent: "antigravity",
                sessionId: id,
                sessionTitle: userPrompts[0] || id,
                filePath: fp,
                normalizedPath: normalizeFilePath(fp),
                tool: "edit_file",
                timestamp: ts || fallbackTime,
                promptSummary: lastPrompt,
                beforeSnippet: before,
                afterSnippet: after,
                patchText: makeUnifiedPreview(before, after)
              });
            }
          } else {
            const after = clipBlock(String(args.Content ?? args.content ?? ""));
            edits.push({
              id: `antigravity:${id}:${edits.length}`,
              agent: "antigravity",
              sessionId: id,
              sessionTitle: userPrompts[0] || id,
              filePath: fp,
              normalizedPath: normalizeFilePath(fp),
              tool: "write_file",
              timestamp: ts || fallbackTime,
              promptSummary: lastPrompt,
              beforeSnippet: "",
              afterSnippet: after,
              patchText: makeUnifiedPreview("", after)
            });
          }
        }
      }
    }
  }
  if (turns === 0 && edits.length === 0) return null;
  if (startedAt === Number.MAX_SAFE_INTEGER) startedAt = fallbackTime;
  if (updatedAt === 0) updatedAt = fallbackTime;
  const isSubagent = turns === 0;
  let title = userPrompts[0] || "";
  if (!title) {
    if (edits.length > 0) {
      const base = path4.basename(edits[0].filePath.replace(/\\/g, "/"));
      title = `[Subagent] ${base}`;
    } else if (firstSystemHint) {
      title = `[Subagent] ${firstSystemHint}`;
    } else {
      title = `[Subagent] ${id.slice(0, 8)}`;
    }
  }
  title = truncate(title, 90);
  for (const e of edits) e.sessionTitle = title;
  return {
    id: `antigravity:${id}`,
    agent: "antigravity",
    title,
    cwd: "",
    branch: "",
    startedAt,
    updatedAt,
    turns,
    userPrompts,
    lastAssistantReply,
    edits,
    tokens,
    sourceFile: filePath,
    searchableText: [title, ...userPrompts, ...edits.map((e) => e.filePath)].join("\n").toLowerCase(),
    historyTruncated: rows.historyTruncated,
    isSubagent
  };
}
function scanGeminiAndAntigravitySessions(extraDirs = []) {
  const warnings = [];
  const cliDirs = [...defaultGeminiCliDirs(), ...extraDirs];
  const cliFiles = /* @__PURE__ */ new Set();
  for (const dir of cliDirs) {
    const res = walkFilesCapped(
      dir,
      (fp) => /session-.*\.json$/i.test(path4.basename(fp)) && fp.replace(/\\/g, "/").includes("/chats/"),
      8,
      1e3
    );
    if (res.truncated) {
      warnings.push(
        `Gemini CLI scan cap reached in "${dir}" (kept newest ${res.files.length} of ${res.totalMatched}+ logs).`
      );
    }
    for (const f of res.files) {
      cliFiles.add(f);
    }
  }
  const agyDirs = [...defaultAntigravityDirs(), ...extraDirs];
  const agyByConv = /* @__PURE__ */ new Map();
  for (const dir of agyDirs) {
    const res = walkFilesCapped(
      dir,
      (fp) => /^transcript(_full)?\.jsonl$/i.test(path4.basename(fp)),
      8,
      1e3
    );
    if (res.truncated) {
      warnings.push(
        `Antigravity scan cap reached in "${dir}" (kept newest ${res.files.length} of ${res.totalMatched}+ logs).`
      );
    }
    for (const f of res.files) {
      const norm = f.replace(/\\/g, "/");
      const key = normalizeFilePath(conversationDirectory(f));
      const existing = agyByConv.get(key);
      if (!existing || norm.endsWith("transcript_full.jsonl")) {
        agyByConv.set(key, f);
      }
    }
  }
  const sessions = [];
  for (const f of cliFiles) {
    const s = parseGeminiCliSessionFile(f);
    if (s) sessions.push(s);
  }
  for (const f of agyByConv.values()) {
    const s = parseAntigravityTranscriptFile(f);
    if (s) sessions.push(s);
  }
  return {
    sessions,
    scannedFiles: cliFiles.size + agyByConv.size,
    warnings
  };
}

// src/parsers/dsh.ts
import * as fs3 from "node:fs";
import * as os4 from "node:os";
import * as path5 from "node:path";
import * as zlib from "node:zlib";
function defaultDshDirs() {
  return [path5.join(os4.homedir(), ".dsh", "sessions")];
}
var MAX_DSH_COMPRESSED_BYTES = 16 * 1024 * 1024;
var MAX_DSH_DECOMPRESSED_BYTES = 32 * 1024 * 1024;
var MAX_DSH_PARSE_BYTES = 12 * 1024 * 1024;
function isZstdSupported() {
  return typeof zlib.zstdDecompressSync === "function";
}
function zstdDecompress(buf) {
  const fn = zlib.zstdDecompressSync;
  if (typeof fn !== "function") return null;
  try {
    return fn.call(zlib, buf, { maxOutputLength: MAX_DSH_DECOMPRESSED_BYTES });
  } catch {
    try {
      return fn.call(zlib, buf);
    } catch {
      return null;
    }
  }
}
function record2(value) {
  return value && typeof value === "object" ? value : void 0;
}
function contentText(content) {
  const parts = Array.isArray(content) ? content : [content];
  const visible = parts.filter((part) => {
    const type = String(record2(part)?.type || "text").toLowerCase();
    return type === "text";
  });
  return safeTextFromContent(visible).replace(/<thinking>[\s\S]*?<\/thinking>/gi, "").trim();
}
var INTERNAL_PROMPT_PREFIXES = [
  "[dsh-mnemon:",
  "Agent lead sent a message:",
  "The saved chat history below provides context"
];
function isInternalPrompt(text) {
  return INTERNAL_PROMPT_PREFIXES.some((prefix) => text.startsWith(prefix));
}
function parseDshChunk(rows, chunk) {
  const text = chunk.toString("utf8");
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.includes('"type":"')) continue;
    if (!/"type":"(session|user\/message|assistant\/message|tool\/call|tool\/result)"/.test(trimmed)) {
      continue;
    }
    try {
      rows.push(JSON.parse(trimmed));
    } catch {
    }
  }
}
function readDshLines(filePath) {
  if (!isZstdSupported()) {
    return { rows: [], historyTruncated: false, skippedReason: "unsupported-zstd" };
  }
  let stat;
  try {
    stat = fs3.statSync(filePath);
  } catch {
    return { rows: [], historyTruncated: false };
  }
  if (stat.size > MAX_DSH_COMPRESSED_BYTES) {
    return { rows: [], historyTruncated: true, skippedReason: "oversized" };
  }
  let buf;
  try {
    buf = fs3.readFileSync(filePath);
  } catch {
    return { rows: [], historyTruncated: false };
  }
  const decompressed = zstdDecompress(buf);
  if (!decompressed) {
    return { rows: [], historyTruncated: false };
  }
  const rows = [];
  if (decompressed.length <= MAX_DSH_PARSE_BYTES) {
    parseDshChunk(rows, decompressed);
    return { rows, historyTruncated: false };
  }
  const headBytes = Math.min(1024 * 1024, Math.floor(MAX_DSH_PARSE_BYTES / 4));
  const tailBytes = MAX_DSH_PARSE_BYTES - headBytes;
  const head = decompressed.subarray(0, headBytes);
  const headEnd = head.lastIndexOf(10);
  if (headEnd >= 0) parseDshChunk(rows, head.subarray(0, headEnd + 1));
  const tailStart = rows.length;
  const tail = decompressed.subarray(decompressed.length - tailBytes);
  const tailNewline = tail.indexOf(10);
  if (tailNewline >= 0) parseDshChunk(rows, tail.subarray(tailNewline + 1));
  return { rows, historyTruncated: true, tailStart };
}
function parseDshSessionFile(filePath) {
  const { rows, historyTruncated, tailStart } = readDshLines(filePath);
  if (rows.length === 0) return null;
  const fallbackTime = fileMtimeMs(filePath);
  let sessionId = path5.basename(path5.dirname(filePath));
  let cwd = "";
  let startedAt = Number.MAX_SAFE_INTEGER;
  let updatedAt = 0;
  let isSubagent = false;
  const userPrompts = [];
  let lastPrompt = "";
  let lastAssistantReply;
  const edits = [];
  const tokens = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0
  };
  const failedCalls = /* @__PURE__ */ new Set();
  const seenPromptIds = /* @__PURE__ */ new Set();
  for (const [index, raw] of rows.entries()) {
    if (index === tailStart) {
      lastPrompt = "";
      lastAssistantReply = void 0;
    }
    const rec = record2(raw);
    if (!rec) continue;
    if (rec.type === "tool/result") {
      const message = record2(record2(rec.data)?.message);
      const callId = message?.toolCallId;
      if (typeof callId === "string" && message?.isError === true) failedCalls.add(callId);
    }
  }
  for (const [index, raw] of rows.entries()) {
    if (index === tailStart) {
      lastPrompt = "";
      lastAssistantReply = void 0;
    }
    const rec = record2(raw);
    if (!rec) continue;
    const type = String(rec.type || "");
    const ts = parseTimestamp(rec.time, 0);
    if (type === "session") {
      if (typeof rec.id === "string" && rec.id) sessionId = rec.id;
      if (typeof rec.cwd === "string") cwd = rec.cwd;
      isSubagent = Number(rec.delegationDepth || 0) > 0;
      const created = parseTimestamp(rec.createdAt, 0);
      if (created > 0) {
        startedAt = Math.min(startedAt, created);
        updatedAt = Math.max(updatedAt, created);
      }
      continue;
    }
    if (ts > 0) {
      startedAt = Math.min(startedAt, ts);
      updatedAt = Math.max(updatedAt, ts);
    }
    const data = record2(rec.data);
    if (!data) continue;
    if (type === "user/message") {
      const source = record2(data.source);
      const kind = String(source?.kind || "");
      if (kind !== "user" && kind !== "agent-message") continue;
      const text = contentText(data.content);
      if (!text || isInternalPrompt(text)) continue;
      const promptId = typeof data.id === "string" ? data.id : "";
      if (promptId && seenPromptIds.has(promptId)) continue;
      if (promptId) seenPromptIds.add(promptId);
      lastPrompt = truncate(text, 220);
      userPrompts.push(lastPrompt);
      continue;
    }
    if (type === "assistant/message") {
      const message = record2(data.message);
      const usage = record2(data.usage);
      if (usage) {
        tokens.inputTokens += Number(usage.inputTokens || 0);
        tokens.outputTokens += Number(usage.outputTokens || 0);
        tokens.cacheReadTokens += Number(usage.cacheReadTokens || 0);
        tokens.cacheWriteTokens += Number(usage.cacheWriteTokens || 0);
      }
      const content = Array.isArray(message?.content) ? message.content : [];
      const reply = contentText(content);
      if (reply) {
        lastAssistantReply = { text: clipBlock(reply, 8e3), timestamp: ts || fallbackTime };
      }
      continue;
    }
    if (type === "tool/call") {
      const callId = String(data.callId || "");
      if (callId && failedCalls.has(callId)) continue;
      const name = String(data.name || "");
      if (name !== "edit" && name !== "write" && name !== "apply_patch") continue;
      let args;
      const rawArgs = data.arguments;
      if (typeof rawArgs === "string") {
        try {
          args = record2(JSON.parse(rawArgs));
        } catch {
          args = void 0;
        }
      } else {
        args = record2(rawArgs);
      }
      if (!args) continue;
      const at = ts || fallbackTime;
      const baseSessionId = sessionId;
      if (name === "edit") {
        const fp = String(args.file_path || "");
        if (!fp) continue;
        const before = clipBlock(String(args.old_string ?? ""));
        const after = clipBlock(String(args.new_string ?? ""));
        edits.push({
          id: `dsh:${baseSessionId}:${edits.length}`,
          agent: "dsh",
          sessionId: baseSessionId,
          sessionTitle: userPrompts[0] || baseSessionId,
          filePath: fp,
          normalizedPath: normalizeFilePath(fp),
          tool: "edit",
          timestamp: at,
          promptSummary: lastPrompt,
          beforeSnippet: before,
          afterSnippet: after,
          patchText: makeUnifiedPreview(before, after)
        });
      } else if (name === "write") {
        const fp = String(args.file_path || "");
        if (!fp) continue;
        const after = clipBlock(String(args.content ?? ""));
        edits.push({
          id: `dsh:${baseSessionId}:${edits.length}`,
          agent: "dsh",
          sessionId: baseSessionId,
          sessionTitle: userPrompts[0] || baseSessionId,
          filePath: fp,
          normalizedPath: normalizeFilePath(fp),
          tool: "write",
          timestamp: at,
          promptSummary: lastPrompt,
          beforeSnippet: "",
          afterSnippet: after,
          patchText: makeUnifiedPreview("", after)
        });
      } else {
        const patch = String(args.input ?? "");
        if (!patch) continue;
        for (const pf of parseApplyPatchText(patch)) {
          edits.push({
            id: `dsh:${baseSessionId}:${edits.length}`,
            agent: "dsh",
            sessionId: baseSessionId,
            sessionTitle: userPrompts[0] || baseSessionId,
            filePath: pf.filePath,
            normalizedPath: normalizeFilePath(pf.filePath),
            tool: `apply_patch:${pf.action}`,
            timestamp: at,
            promptSummary: lastPrompt,
            beforeSnippet: "",
            afterSnippet: "",
            patchText: pf.patchText
          });
        }
      }
    }
  }
  const turns = userPrompts.length;
  if (turns === 0 && edits.length === 0) return null;
  if (startedAt === Number.MAX_SAFE_INTEGER) startedAt = fallbackTime;
  if (updatedAt === 0) updatedAt = fallbackTime;
  const title = truncate(userPrompts[0] || `DSH ${sessionId.slice(0, 8)}`, 90);
  for (const e of edits) e.sessionTitle = title;
  const isNoise = edits.length === 0 && turns <= 1 && /^(reply\b|pong\b|ok\b|\[orca:.*first run|请只回复一行)/i.test(title.trim());
  const searchableText = [title, cwd, ...userPrompts, ...edits.map((e) => e.filePath)].join("\n").toLowerCase();
  return {
    id: `dsh:${sessionId}`,
    agent: "dsh",
    title,
    cwd,
    branch: "",
    startedAt,
    updatedAt,
    turns,
    userPrompts,
    lastAssistantReply,
    historyTruncated: historyTruncated || void 0,
    isSubagent,
    isNoise,
    edits,
    tokens,
    sourceFile: filePath,
    searchableText
  };
}
function scanDshSessions(extraDirs = []) {
  const dirs = [...defaultDshDirs(), ...extraDirs];
  const files = /* @__PURE__ */ new Set();
  const warnings = [];
  let truncatedDirs = 0;
  for (const dir of dirs) {
    const res = walkFilesCapped(
      dir,
      (fp) => /^session\.v4\.jsonl\.zstd$/i.test(path5.basename(fp)),
      6,
      2e3
    );
    if (res.truncated) {
      truncatedDirs++;
      warnings.push(
        `DSH scan cap reached in "${dir}" (kept newest ${res.files.length} of ${res.totalMatched}+ archives).`
      );
    }
    for (const f of res.files) {
      files.add(f);
    }
  }
  if (files.size > 0 && !isZstdSupported()) {
    warnings.push(
      `DSH (.zstd) logs skipped: ${files.size} archive(s) found, but Node >= 22.15 is required (current ${process.version}).`
    );
    return { sessions: [], scannedFiles: files.size, warnings };
  }
  let skippedOversized = 0;
  const sessions = [];
  for (const f of files) {
    try {
      if (fs3.statSync(f).size > MAX_DSH_COMPRESSED_BYTES) {
        skippedOversized++;
        continue;
      }
    } catch {
      continue;
    }
    const s = parseDshSessionFile(f);
    if (s) sessions.push(s);
  }
  if (skippedOversized > 0) {
    warnings.push(
      `Skipped ${skippedOversized} oversized DSH archive(s) larger than ${Math.round(MAX_DSH_COMPRESSED_BYTES / (1024 * 1024))} MiB compressed.`
    );
  }
  return { sessions, scannedFiles: files.size, warnings };
}

// src/index/store.ts
function absolutePath(filePath, cwd) {
  const normalized = normalizeFilePath(filePath);
  if (/^(?:[a-z]:)?\//i.test(normalized) || !cwd || !normalized) return normalized;
  const base = normalizeFilePath(cwd);
  const paths = /^(?:[a-z]:|\/\/)/i.test(base) ? path6.win32 : path6.posix;
  return normalizeFilePath(paths.join(base, normalized));
}
function indexSessions(sessions) {
  const bySource = /* @__PURE__ */ new Map();
  const seenIds = /* @__PURE__ */ new Set();
  for (const session of sessions) {
    const source = normalizeFilePath(session.sourceFile);
    const key = source ? `${session.agent}:${source}` : session.id;
    if (bySource.has(key)) continue;
    if (seenIds.has(session.id)) {
      const suffix = createHash("sha256").update(source).digest("hex").slice(0, 12);
      session.id += `@${suffix}`;
      for (const edit of session.edits) {
        edit.sessionId += `@${suffix}`;
        edit.id += `@${suffix}`;
      }
    }
    seenIds.add(session.id);
    for (const edit of session.edits) {
      edit.normalizedPath = absolutePath(edit.filePath, session.cwd);
      if (session.cwd && !path6.win32.isAbsolute(edit.filePath) && !/^file:/i.test(edit.filePath)) {
        edit.filePath = edit.normalizedPath;
      }
    }
    bySource.set(key, session);
  }
  return [...bySource.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}
var SessionStore = class {
  sessions = [];
  scannedFiles = 0;
  warnings = [];
  loadFromLocalLogs(extraDirs = []) {
    const claude = scanClaudeSessions(extraDirs);
    const codex = scanCodexSessions(extraDirs);
    const gem = scanGeminiAndAntigravitySessions(extraDirs);
    const dsh = scanDshSessions(extraDirs);
    this.sessions = indexSessions([
      ...claude.sessions,
      ...codex.sessions,
      ...gem.sessions,
      ...dsh.sessions
    ]);
    this.scannedFiles = claude.scannedFiles + codex.scannedFiles + gem.scannedFiles + dsh.scannedFiles;
    this.warnings = [
      ...claude.warnings,
      ...codex.warnings,
      ...gem.warnings,
      ...dsh.warnings
    ];
    return this.getSummary();
  }
  setSessionsForTest(sessions) {
    this.sessions = indexSessions(sessions);
    this.scannedFiles = sessions.length;
    this.warnings = [];
  }
  getSummary() {
    const byAgent = {
      claude: { sessions: 0, edits: 0 },
      codex: { sessions: 0, edits: 0 },
      gemini: { sessions: 0, edits: 0 },
      antigravity: { sessions: 0, edits: 0 },
      dsh: { sessions: 0, edits: 0 }
    };
    let totalEdits = 0;
    for (const s of this.sessions) {
      byAgent[s.agent].sessions++;
      byAgent[s.agent].edits += s.edits.length;
      totalEdits += s.edits.length;
    }
    return {
      totalSessions: this.sessions.length,
      totalEdits,
      byAgent,
      scannedFiles: this.scannedFiles,
      warnings: [...this.warnings]
    };
  }
  /**
   * Free tier now keeps ALL local history across ALL agents (read-only, no hostage lock).
   * Subagents and probe-noise sessions are filtered out by default for a clean timeline.
   */
  getVisibleSessions(options = {}) {
    const includeSubagents = Boolean(options.includeSubagents);
    const includeNoise = Boolean(options.includeNoise);
    let filteredSubagents = 0;
    let filteredNoise = 0;
    const visible = this.sessions.filter((s) => {
      if (!includeSubagents && s.isSubagent) {
        filteredSubagents++;
        return false;
      }
      if (!includeNoise && s.isNoise) {
        filteredNoise++;
        return false;
      }
      return true;
    });
    return { visible, filteredSubagents, filteredNoise };
  }
  getSessionById(id) {
    return this.sessions.find((s) => s.id === id);
  }
  searchSessions(query, agentFilter, options = {}) {
    const { visible } = this.getVisibleSessions(options);
    const q = query.trim().toLowerCase();
    return visible.filter((s) => {
      if (agentFilter !== "all" && s.agent !== agentFilter) return false;
      if (!q) return true;
      return s.searchableText.includes(q);
    });
  }
  /**
   * File AI Blame always searches all sessions (including subagents that actually edited the file)
   * so real edits by delegated workers are never lost.
   */
  getFileBlame(fsPath) {
    const targetNorm = normalizeFilePath(fsPath);
    if (!targetNorm) return [];
    const resolvedTarget = absolutePath(targetNorm, process.cwd());
    const matches = [];
    for (const session of this.sessions) {
      for (const edit of session.edits) {
        if (edit.normalizedPath === targetNorm || edit.normalizedPath === resolvedTarget) {
          matches.push(edit);
        }
      }
    }
    return matches.sort((a, b) => b.timestamp - a.timestamp);
  }
  getTopEditedFiles(limit = 5) {
    const map = /* @__PURE__ */ new Map();
    for (const s of this.sessions) {
      for (const e of s.edits) {
        const key = e.normalizedPath;
        if (!key) continue;
        const row = map.get(key) || { filePath: e.filePath, count: 0, agents: /* @__PURE__ */ new Set() };
        row.count++;
        row.agents.add(e.agent);
        map.set(key, row);
      }
    }
    return [...map.values()].sort((a, b) => b.count - a.count).slice(0, limit).map((r) => ({ filePath: r.filePath, count: r.count, agents: [...r.agents] }));
  }
};

// src/handoff/builder.ts
var SECRET_PATTERNS = [
  {
    name: "pem-private-key",
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g
  },
  {
    name: "db-connection-string",
    regex: /((?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?):\/\/)[^\s:@"'`<>]+:[^\s@"'`<>]+(@[^\s"'`<>]+)/gi
  },
  { name: "creem-key", regex: /\bcreem_(?:live|test|lic)_[A-Za-z0-9_-]{8,}\b/gi },
  { name: "openai-anthropic-sk", regex: /\bsk-(?:proj-|ant-|or-)?[A-Za-z0-9_-]{16,}\b/g },
  { name: "google-api-key", regex: /\bAIza[0-9A-Za-z_-]{20,}\b/g },
  { name: "github-token", regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g },
  { name: "github-pat", regex: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  { name: "aws-access-key", regex: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: "slack-token", regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { name: "stripe-key", regex: /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g },
  { name: "cloudflare-token", regex: /\bcf(?:at|ut)_[A-Za-z0-9_-]{16,}\b/g },
  { name: "hf-token", regex: /\bhf_[A-Za-z0-9]{20,}\b/g },
  {
    name: "jwt-token",
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g
  },
  { name: "bearer-header", regex: /(Bearer\s+)[A-Za-z0-9._\-+/=]{16,}/gi },
  {
    name: "api-key-header",
    regex: /((?:x-api-key|api[_-]?key|authorization|secret|password|token)\s*[:=]\s*["']?)([^\s"',;]{10,})/gi
  }
];
function redactSecrets(input) {
  let text = input || "";
  let redactedCount = 0;
  for (const pat of SECRET_PATTERNS) {
    text = text.replace(pat.regex, (...args) => {
      redactedCount++;
      if (pat.name === "db-connection-string") {
        return `${args[1]}[REDACTED]${args[2]}`;
      }
      if (pat.name === "bearer-header" || pat.name === "api-key-header") {
        return `${args[1]}[REDACTED]`;
      }
      return "[REDACTED]";
    });
  }
  return { text, redactedCount };
}
function buildSessionHandoff(session) {
  const uniqueFiles = [...new Set(session.edits.map((e) => e.filePath).reverse())].reverse();
  const recentEdits = session.edits.slice(-6);
  const recentPrompts = session.userPrompts.slice(-6);
  const lines = [
    `# Cross-Agent Handoff Pack`,
    ``,
    `- **Source Agent**: \`${session.agent}\``,
    `- **Session**: ${truncate(session.title, 120)}`,
    `- **Session ID**: \`${session.id}\``,
    `- **Workspace**: \`${session.cwd || "unknown"}\``,
    session.branch ? `- **Branch**: \`${session.branch}\`` : `- **Branch**: (unspecified)`,
    `- **Updated**: ${new Date(session.updatedAt).toISOString()}`,
    `- **Stats**: ${session.turns} user turns \xB7 ${session.edits.length} file edits \xB7 ${session.tokens.inputTokens + session.tokens.outputTokens} active tokens`,
    ``,
    ...session.historyTruncated ? ["_Large log. The index includes only part of this session._", ""] : [],
    `## Recent User Requests`
  ];
  if (recentPrompts.length === 0) {
    lines.push(`- (no user prompt recorded)`);
  } else {
    for (const p of recentPrompts) lines.push(`- ${p}`);
  }
  if (session.lastAssistantReply) {
    const { text, timestamp } = session.lastAssistantReply;
    lines.push(
      "",
      "## Last Recorded Assistant Reply",
      `Recorded at ${new Date(timestamp).toISOString()}. This is historical context, including any reported results and pending steps.`,
      "",
      ...text.split(/\r?\n/).map((line) => `> ${line}`)
    );
  }
  lines.push(``, `## Modified Files (${uniqueFiles.length})`);
  if (uniqueFiles.length === 0) {
    lines.push(`- (no direct edit/write tool events recorded in this session)`);
  } else {
    if (uniqueFiles.length > 25) lines.push("_Showing the last 25 paths._");
    for (const fp of uniqueFiles.slice(-25)) lines.push(`- \`${fp}\``);
  }
  if (recentEdits.length > 0) {
    lines.push(``, `## Recent Diff Summary`);
    for (const e of recentEdits) {
      lines.push(`### \`${e.filePath}\` (${e.tool}${e.inferred ? " \xB7 inferred from shell" : ""})`);
      lines.push("```diff");
      lines.push(clipBlock(e.patchText || "+ [no diff snippet captured]", 600));
      lines.push("```");
    }
  }
  lines.push(
    ``,
    `## Next Step Prompt`,
    "Use the current user request to decide what to continue. Treat the quoted reply and edit records as historical evidence. Verify any relevant state in the current workspace before acting."
  );
  const joined = lines.join("\n");
  const redacted = redactSecrets(joined);
  const footer = `

---
_Generated locally by PatchTrail \xB7 ${redacted.redactedCount} common secret pattern(s) redacted (best-effort \u2014 review before sharing)._`;
  return {
    markdown: redacted.text + footer,
    redactedCount: redacted.redactedCount
  };
}
function buildFileHandoff(filePath, events) {
  const recent = events.slice(0, 8);
  const agents = [...new Set(recent.map((e) => e.agent))].join(", ") || "none";
  const lines = [
    `# File AI Blame Handoff`,
    ``,
    `- **File**: \`${filePath}\``,
    `- **Agents Involved**: ${agents}`,
    `- **Events Included**: ${recent.length}`,
    ``,
    `## Timeline`
  ];
  for (const e of recent) {
    lines.push(
      `### ${new Date(e.timestamp).toISOString()} \xB7 \`${e.agent}\` \xB7 ${e.tool}${e.inferred ? " (inferred from shell)" : ""}`
    );
    if (e.promptSummary) lines.push(`Prompt: ${e.promptSummary}`);
    if (e.patchText) {
      lines.push("```diff", clipBlock(e.patchText, 500), "```");
    }
  }
  const redacted = redactSecrets(lines.join("\n"));
  return {
    markdown: redacted.text + `

---
_Generated locally by PatchTrail \xB7 ${redacted.redactedCount} common secret pattern(s) redacted (best-effort \u2014 review before sharing)._`,
    redactedCount: redacted.redactedCount
  };
}

// src/diff/prose.ts
var PROSE_EXTENSIONS = /* @__PURE__ */ new Set([
  ".md",
  ".markdown",
  ".mdx",
  ".txt",
  ".rst",
  ".adoc",
  ".org",
  ".tex",
  ".prompt"
]);
var TOKEN_RE = /([\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff\u3000-\u303f\uff00-\uffef]|[A-Za-z0-9_]+(?:['’-][A-Za-z0-9_]+)*|\r?\n|[ \t]+|[^\s])/g;
var UNIT_RE = /[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]|[A-Za-z0-9_]+(?:['’-][A-Za-z0-9_]+)*/g;
function isProseFile(filePath) {
  const norm = String(filePath || "").trim().replace(/\\/g, "/");
  const base = norm.slice(norm.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  if (dot < 0) return false;
  return PROSE_EXTENSIONS.has(base.slice(dot).toLowerCase());
}
function extractBeforeAfter(beforeSnippet, afterSnippet, patchText) {
  const bRaw = String(beforeSnippet ?? "");
  const aRaw = String(afterSnippet ?? "");
  if (bRaw.length > 0 || aRaw.length > 0) {
    return { before: bRaw, after: aRaw };
  }
  const patch = String(patchText ?? "");
  if (!patch.trim()) return { before: "", after: "" };
  const rawLines = patch.split(/\r?\n/);
  const contentLines = rawLines.filter((line) => {
    if (!line) return false;
    if (/^(@@|\*\*\*|---\s|\+\+\+\s|diff --git|index )/i.test(line)) return false;
    if (/^\+\s*\[(exec:write|no diff snippet captured)\]/i.test(line)) return false;
    if (line.startsWith("\u2026 [truncated]")) return false;
    return true;
  });
  const changeLines = contentLines.filter((l) => l.startsWith("+") || l.startsWith("-"));
  const hasPreviewSpacer = changeLines.length > 0 && changeLines.every((l) => l.length === 1 || l[1] === " ");
  const beforeLines = [];
  const afterLines = [];
  for (const line of contentLines) {
    if (line.startsWith("-")) {
      const stripped = hasPreviewSpacer && line[1] === " " ? line.slice(2) : line.slice(1);
      beforeLines.push(stripped);
    } else if (line.startsWith("+")) {
      const stripped = hasPreviewSpacer && line[1] === " " ? line.slice(2) : line.slice(1);
      afterLines.push(stripped);
    } else if (line.startsWith(" ")) {
      const stripped = line.slice(1);
      beforeLines.push(stripped);
      afterLines.push(stripped);
    } else {
      beforeLines.push(line);
      afterLines.push(line);
    }
  }
  return {
    before: beforeLines.join("\n"),
    after: afterLines.join("\n")
  };
}
function tokenizeProse(text) {
  if (!text) return [];
  return text.match(TOKEN_RE) ?? [];
}
function countProseUnits(text) {
  if (!text) return 0;
  const matches = text.match(UNIT_RE);
  if (matches && matches.length > 0) return matches.length;
  return text.replace(/\s+/g, "").length;
}
function pushSegment(out, kind, text) {
  if (!text) return;
  const last = out[out.length - 1];
  if (last && last.kind === kind) {
    last.text += text;
  } else {
    out.push({ kind, text });
  }
}
function computeProseDiff(before, after) {
  const bStr = String(before ?? "");
  const aStr = String(after ?? "");
  if (bStr === aStr) {
    return {
      segments: bStr ? [{ kind: "eq", text: bStr }] : [],
      changedBlocks: 0,
      removedUnits: 0,
      addedUnits: 0,
      isFullCreate: false,
      isFullDelete: false,
      hasDiff: false
    };
  }
  if (bStr.trim() === "" && aStr.trim() !== "") {
    return {
      segments: [{ kind: "add", text: aStr }],
      changedBlocks: 1,
      removedUnits: 0,
      addedUnits: countProseUnits(aStr),
      isFullCreate: true,
      isFullDelete: false,
      hasDiff: true
    };
  }
  if (aStr.trim() === "" && bStr.trim() !== "") {
    return {
      segments: [{ kind: "del", text: bStr }],
      changedBlocks: 1,
      removedUnits: countProseUnits(bStr),
      addedUnits: 0,
      isFullCreate: false,
      isFullDelete: true,
      hasDiff: true
    };
  }
  const a = tokenizeProse(bStr);
  const b = tokenizeProse(aStr);
  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) {
    suffix++;
  }
  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);
  const m = midA.length;
  const n = midB.length;
  const segments = [];
  if (prefix > 0) pushSegment(segments, "eq", a.slice(0, prefix).join(""));
  if (m === 0 && n > 0) {
    pushSegment(segments, "add", midB.join(""));
  } else if (n === 0 && m > 0) {
    pushSegment(segments, "del", midA.join(""));
  } else if (m > 0 && n > 0) {
    if (m * n <= 16e4) {
      const cols = n + 1;
      const dp = new Int32Array((m + 1) * cols);
      for (let i2 = m - 1; i2 >= 0; i2--) {
        const rowOff = i2 * cols;
        const nextRowOff = (i2 + 1) * cols;
        const tokA = midA[i2];
        for (let j2 = n - 1; j2 >= 0; j2--) {
          if (tokA === midB[j2]) {
            dp[rowOff + j2] = dp[nextRowOff + j2 + 1] + 1;
          } else {
            const down = dp[nextRowOff + j2];
            const right = dp[rowOff + j2 + 1];
            dp[rowOff + j2] = down >= right ? down : right;
          }
        }
      }
      let i = 0;
      let j = 0;
      while (i < m && j < n) {
        if (midA[i] === midB[j]) {
          pushSegment(segments, "eq", midA[i]);
          i++;
          j++;
        } else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
          pushSegment(segments, "del", midA[i]);
          i++;
        } else {
          pushSegment(segments, "add", midB[j]);
          j++;
        }
      }
      while (i < m) {
        pushSegment(segments, "del", midA[i]);
        i++;
      }
      while (j < n) {
        pushSegment(segments, "add", midB[j]);
        j++;
      }
    } else {
      pushSegment(segments, "del", midA.join(""));
      pushSegment(segments, "add", midB.join(""));
    }
  }
  if (suffix > 0) pushSegment(segments, "eq", a.slice(a.length - suffix).join(""));
  let changedBlocks = 0;
  let removedUnits = 0;
  let addedUnits = 0;
  let inChangeBlock = false;
  for (const seg of segments) {
    if (seg.kind === "eq") {
      inChangeBlock = false;
    } else {
      if (!inChangeBlock) {
        changedBlocks++;
        inChangeBlock = true;
      }
      if (seg.kind === "del") removedUnits += countProseUnits(seg.text);
      else addedUnits += countProseUnits(seg.text);
    }
  }
  return {
    segments,
    changedBlocks,
    removedUnits,
    addedUnits,
    isFullCreate: false,
    isFullDelete: false,
    hasDiff: changedBlocks > 0
  };
}
export {
  SessionStore,
  buildFileHandoff,
  buildSessionHandoff,
  computeProseDiff,
  extractBeforeAfter,
  isProseFile,
  normalizeFilePath,
  redactSecrets,
  stripSystemNoise
};
