// ../PatchTrail/extension/src/parsers/claude.ts
import * as os from "node:os";
import * as path2 from "node:path";

// ../PatchTrail/extension/src/utils.ts
import * as fs from "node:fs";
import * as path from "node:path";
function normalizeFilePath(raw) {
  if (!raw) return "";
  let p = raw.trim().replace(/\\/g, "/");
  if (p.toLowerCase().startsWith("file:///")) {
    p = decodeURIComponent(p.slice(8));
  }
  p = p.replace(/\/+/g, "/");
  if (/^[A-Za-z]:\//.test(p)) {
    p = p[0].toLowerCase() + p.slice(1);
    p = p.toLowerCase();
  }
  return p;
}
function parseTimestamp(value, fallback = 0) {
  if (typeof value === "number" && Number.isFinite(value)) {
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
function walkFiles(rootDir, predicate, maxDepth = 8, maxFiles = 400) {
  const results = [];
  if (!rootDir || !fs.existsSync(rootDir)) return results;
  const stack = [{ dir: rootDir, depth: 0 }];
  while (stack.length > 0 && results.length < maxFiles) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      const full = path.join(current.dir, entry.name);
      if (entry.isDirectory()) {
        if (current.depth < maxDepth && entry.name !== "node_modules" && entry.name !== ".git") {
          stack.push({ dir: full, depth: current.depth + 1 });
        }
      } else if (entry.isFile() && predicate(full)) {
        results.push(full);
      }
    }
  }
  return results;
}
function readJsonlLines(filePath, maxBytes = 12 * 1024 * 1024) {
  let raw;
  try {
    const stat = fs.statSync(filePath);
    if (stat.size > maxBytes) {
      const fd = fs.openSync(filePath, "r");
      try {
        const buf = Buffer.alloc(maxBytes);
        fs.readSync(fd, buf, 0, maxBytes, stat.size - maxBytes);
        const text = buf.toString("utf8");
        const firstNl = text.indexOf("\n");
        raw = firstNl >= 0 ? text.slice(firstNl + 1) : text;
      } finally {
        fs.closeSync(fd);
      }
    } else {
      raw = fs.readFileSync(filePath, "utf8");
    }
  } catch {
    return [];
  }
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed));
    } catch {
    }
  }
  return out;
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

// ../PatchTrail/extension/src/parsers/claude.ts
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
  const tokens = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0
  };
  for (const raw of rows) {
    if (!raw || typeof raw !== "object") continue;
    const rec = raw;
    const ts = parseTimestamp(rec.timestamp, fallbackTime);
    if (ts > 0) {
      startedAt = Math.min(startedAt, ts);
      updatedAt = Math.max(updatedAt, ts);
    }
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
        if (userPrompts.length < 30) userPrompts.push(lastPrompt);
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
      if (Array.isArray(content)) {
        for (const item of content) {
          if (!item || typeof item !== "object") continue;
          const block = item;
          if (block.type !== "tool_use") continue;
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
    edits,
    tokens,
    sourceFile: filePath,
    searchableText,
    isNoise
  };
}
function scanClaudeSessions(extraDirs = []) {
  const dirs = [...defaultClaudeDirs(), ...extraDirs];
  const files = /* @__PURE__ */ new Set();
  for (const dir of dirs) {
    for (const f of walkFiles(dir, (fp) => fp.toLowerCase().endsWith(".jsonl"))) {
      files.add(f);
    }
  }
  const sessions = [];
  for (const f of files) {
    const s = parseClaudeSessionFile(f);
    if (s) sessions.push(s);
  }
  return { sessions, scannedFiles: files.size };
}

// ../PatchTrail/extension/src/parsers/codex.ts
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
  if (!fp) return fp;
  if (/^[A-Za-z]:[\\/]/.test(fp) || fp.startsWith("/")) return fp;
  return cwd ? path3.join(cwd, fp) : fp;
}
function cleanExtractedPath(raw) {
  let s = raw.trim().replace(/^['"`]+|['"`]+$/g, "");
  s = s.replace(/\\\\/g, "\\");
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
function parseCodexSessionFile(filePath) {
  const rows = readJsonlLines(filePath);
  if (rows.length === 0) return null;
  const fallbackTime = fileMtimeMs(filePath);
  let sessionId = path3.basename(filePath, ".jsonl");
  let cwd = "";
  const branch = "";
  let startedAt = Number.MAX_SAFE_INTEGER;
  let updatedAt = 0;
  let turns = 0;
  let lastPrompt = "";
  const userPrompts = [];
  const edits = [];
  const tokens = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0
  };
  let seenTokenRecord = false;
  for (const raw of rows) {
    if (!raw || typeof raw !== "object") continue;
    const rec = raw;
    const ts = parseTimestamp(rec.timestamp, fallbackTime);
    if (ts > 0) {
      startedAt = Math.min(startedAt, ts);
      updatedAt = Math.max(updatedAt, ts);
    }
    const type = String(rec.type || "");
    const payload = rec.payload && typeof rec.payload === "object" ? rec.payload : null;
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
    if (type === "response_item" && payload.role === "user") {
      const text = safeTextFromContent(payload.content).trim();
      if (text && !text.startsWith("# AGENTS.md") && !text.startsWith("<environment_context>") && !text.startsWith("<permissions instructions>")) {
        turns++;
        lastPrompt = truncate(text, 220);
        if (userPrompts.length < 30) userPrompts.push(lastPrompt);
      }
    }
    if (type === "event_msg" && payload.type === "item_completed") {
      const item = payload.item && typeof payload.item === "object" ? payload.item : null;
      if (item?.type === "UserMessage") {
        const text = safeTextFromContent(item.content).trim();
        if (text && !userPrompts.includes(truncate(text, 220))) {
          turns++;
          lastPrompt = truncate(text, 220);
          if (userPrompts.length < 30) userPrompts.push(lastPrompt);
        }
      }
    }
    if (payload.type === "function_call" || payload.type === "custom_tool_call") {
      const name = String(payload.name || "");
      let patchCandidate = "";
      if (name === "apply_patch") {
        if (typeof payload.input === "string") {
          patchCandidate = payload.input;
        } else if (typeof payload.arguments === "string") {
          try {
            const parsedArgs = JSON.parse(payload.arguments);
            patchCandidate = String(parsedArgs.input || parsedArgs.patch || payload.arguments);
          } catch {
            patchCandidate = payload.arguments;
          }
        }
      } else if (name === "exec" || name === "exec_command" || name === "shell_command") {
        const rawArg = typeof payload.input === "string" ? payload.input : typeof payload.arguments === "string" ? payload.arguments : "";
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
            patchText: pf.patchText
          });
        }
      } else if (name === "exec" || name === "exec_command" || name === "shell_command" || name === "shell") {
        let rawArg = "";
        if (typeof payload.input === "string") {
          rawArg = payload.input;
        } else if (typeof payload.arguments === "string") {
          try {
            const parsedArgs = JSON.parse(payload.arguments);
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
              patchText: `+ [exec:write]
${snippet.split(/\r?\n/).slice(0, 12).map((l) => `+ ${l}`).join("\n")}`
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
    edits,
    tokens,
    sourceFile: filePath,
    searchableText
  };
}
function scanCodexSessions(extraDirs = []) {
  const dirs = [...defaultCodexDirs(), ...extraDirs];
  const files = /* @__PURE__ */ new Set();
  for (const dir of dirs) {
    for (const f of walkFiles(dir, (fp) => fp.toLowerCase().endsWith(".jsonl"))) {
      files.add(f);
    }
  }
  const sessions = [];
  for (const f of files) {
    const s = parseCodexSessionFile(f);
    if (s) sessions.push(s);
  }
  return { sessions, scannedFiles: files.size };
}

// ../PatchTrail/extension/src/parsers/gemini.ts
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
  let firstSystemHint = "";
  const userPrompts = [];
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
        if (userPrompts.length < 30) userPrompts.push(text);
      }
    }
    if (msg.tokens && typeof msg.tokens === "object") {
      const t = msg.tokens;
      tokens.inputTokens += Number(t.input || t.inputTokens || 0);
      tokens.outputTokens += Number(t.output || t.outputTokens || 0);
      tokens.cacheReadTokens += Number(t.cached || t.cacheReadTokens || 0);
    }
    const toolCalls = Array.isArray(msg.toolCalls) ? msg.toolCalls : [];
    for (const tcRaw of toolCalls) {
      if (!tcRaw || typeof tcRaw !== "object") continue;
      const tc = tcRaw;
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
    edits,
    tokens,
    sourceFile: filePath,
    searchableText: [title, ...userPrompts, ...edits.map((e) => e.filePath)].join("\n").toLowerCase()
  };
}
function parseAntigravityTranscriptFile(filePath) {
  const rows = readJsonlLines(filePath);
  if (rows.length === 0) return null;
  const fallbackTime = fileMtimeMs(filePath);
  const normalizedSrc = filePath.replace(/\\/g, "/");
  const m = normalizedSrc.match(/\/brain\/([^/]+)\/\.system_generated\/logs\//);
  const id = m ? m[1] : path4.basename(filePath, ".jsonl");
  let startedAt = Number.MAX_SAFE_INTEGER;
  let updatedAt = 0;
  let turns = 0;
  let lastPrompt = "";
  let firstSystemHint = "";
  const userPrompts = [];
  const edits = [];
  const tokens = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0
  };
  for (const raw of rows) {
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
        if (userPrompts.length < 30) userPrompts.push(lastPrompt);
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
      for (const tcRaw of toolCalls) {
        if (!tcRaw || typeof tcRaw !== "object") continue;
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
      const base = path4.basename(edits[0].filePath);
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
    edits,
    tokens,
    sourceFile: filePath,
    searchableText: [title, ...userPrompts, ...edits.map((e) => e.filePath)].join("\n").toLowerCase(),
    isSubagent
  };
}
function scanGeminiAndAntigravitySessions(extraDirs = []) {
  const cliDirs = [...defaultGeminiCliDirs(), ...extraDirs];
  const cliFiles = /* @__PURE__ */ new Set();
  for (const dir of cliDirs) {
    for (const f of walkFiles(
      dir,
      (fp) => /session-.*\.json$/i.test(path4.basename(fp)) && fp.replace(/\\/g, "/").includes("/chats/")
    )) {
      cliFiles.add(f);
    }
  }
  const agyDirs = [...defaultAntigravityDirs(), ...extraDirs];
  const agyByConv = /* @__PURE__ */ new Map();
  for (const dir of agyDirs) {
    for (const f of walkFiles(
      dir,
      (fp) => /transcript(_full)?\.jsonl$/i.test(path4.basename(fp)),
      8,
      500
    )) {
      const norm = f.replace(/\\/g, "/");
      const m = norm.match(/\/brain\/([^/]+)\//);
      const key = m ? m[1] : norm;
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
    scannedFiles: cliFiles.size + agyByConv.size
  };
}

// ../PatchTrail/extension/src/index/store.ts
var SessionStore = class {
  sessions = [];
  scannedFiles = 0;
  loadFromLocalLogs(extraDirs = []) {
    const claude = scanClaudeSessions(extraDirs);
    const codex = scanCodexSessions(extraDirs);
    const gem = scanGeminiAndAntigravitySessions(extraDirs);
    this.sessions = [...claude.sessions, ...codex.sessions, ...gem.sessions].sort(
      (a, b) => b.updatedAt - a.updatedAt
    );
    this.scannedFiles = claude.scannedFiles + codex.scannedFiles + gem.scannedFiles;
    return this.getSummary();
  }
  setSessionsForTest(sessions) {
    this.sessions = [...sessions].sort((a, b) => b.updatedAt - a.updatedAt);
    this.scannedFiles = sessions.length;
  }
  getSummary() {
    const byAgent = {
      claude: { sessions: 0, edits: 0 },
      codex: { sessions: 0, edits: 0 },
      gemini: { sessions: 0, edits: 0 },
      antigravity: { sessions: 0, edits: 0 }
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
      scannedFiles: this.scannedFiles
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
    const targetBase = targetNorm.split("/").pop() || "";
    const matches = [];
    for (const session of this.sessions) {
      for (const edit of session.edits) {
        if (edit.normalizedPath === targetNorm) {
          matches.push(edit);
        } else if (edit.normalizedPath && targetNorm.endsWith("/" + edit.normalizedPath)) {
          matches.push(edit);
        } else if (targetBase && edit.normalizedPath.endsWith("/" + targetBase) && edit.normalizedPath.split("/").slice(-2).join("/") === targetNorm.split("/").slice(-2).join("/")) {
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

// ../PatchTrail/extension/src/handoff/builder.ts
var SECRET_PATTERNS = [
  { name: "creem-key", regex: /\bcreem_(?:live|test|lic)_[A-Za-z0-9_-]{8,}\b/gi },
  { name: "openai-anthropic-sk", regex: /\bsk-(?:proj-|ant-|or-)?[A-Za-z0-9_-]{16,}\b/g },
  { name: "google-api-key", regex: /\bAIza[0-9A-Za-z_-]{20,}\b/g },
  { name: "github-token", regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g },
  { name: "github-pat", regex: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  { name: "aws-access-key", regex: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: "slack-token", regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { name: "stripe-key", regex: /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g },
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
      if (pat.name === "bearer-header" || pat.name === "api-key-header") {
        return `${args[1]}[REDACTED]`;
      }
      return "[REDACTED]";
    });
  }
  return { text, redactedCount };
}
function buildSessionHandoff(session) {
  const uniqueFiles = [...new Set(session.edits.map((e) => e.filePath))];
  const recentEdits = session.edits.slice(-6);
  const recentPrompts = session.userPrompts.slice(-6);
  const lines = [
    `# Cross-Agent Handoff Pack`,
    ``,
    `- **Source Agent**: \`${session.agent}\``,
    `- **Session**: ${truncate(session.title, 120)}`,
    `- **Workspace**: \`${session.cwd || "unknown"}\``,
    session.branch ? `- **Branch**: \`${session.branch}\`` : `- **Branch**: (unspecified)`,
    `- **Updated**: ${new Date(session.updatedAt).toISOString()}`,
    `- **Stats**: ${session.turns} user turns \xB7 ${session.edits.length} file edits \xB7 ${session.tokens.inputTokens + session.tokens.outputTokens} active tokens`,
    ``,
    `## Recent User Requests`
  ];
  if (recentPrompts.length === 0) {
    lines.push(`- (no user prompt recorded)`);
  } else {
    for (const p of recentPrompts) lines.push(`- ${p}`);
  }
  lines.push(``, `## Modified Files (${uniqueFiles.length})`);
  if (uniqueFiles.length === 0) {
    lines.push(`- (no direct edit/write tool events recorded in this session)`);
  } else {
    for (const fp of uniqueFiles.slice(0, 25)) lines.push(`- \`${fp}\``);
  }
  if (recentEdits.length > 0) {
    lines.push(``, `## Recent Diff Summary`);
    for (const e of recentEdits) {
      lines.push(`### \`${e.filePath}\` (${e.tool})`);
      lines.push("```diff");
      lines.push(clipBlock(e.patchText || "+ [no diff snippet captured]", 600));
      lines.push("```");
    }
  }
  lines.push(
    ``,
    `## Next Step Prompt`,
    `Continue from the state above. First verify the current contents of the modified files in your workspace before applying further edits. Do not repeat already-completed changes.`
  );
  const joined = lines.join("\n");
  const redacted = redactSecrets(joined);
  const footer = `

---
_Generated locally by PatchTrail \xB7 ${redacted.redactedCount} secret pattern(s) redacted._`;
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
      `### ${new Date(e.timestamp).toISOString()} \xB7 \`${e.agent}\` \xB7 ${e.tool}`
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
_Generated locally by PatchTrail \xB7 ${redacted.redactedCount} secret pattern(s) redacted._`,
    redactedCount: redacted.redactedCount
  };
}

// ../PatchTrail/extension/src/diff/prose.ts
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
