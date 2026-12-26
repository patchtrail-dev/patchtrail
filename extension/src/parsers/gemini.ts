import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AgentSession, FileEditEvent, TokenUsage } from "../types";
import {
  clipBlock,
  fileMtimeMs,
  makeUnifiedPreview,
  normalizeFilePath,
  parseTimestamp,
  readJsonlLines,
  safeTextFromContent,
  stripSystemNoise,
  truncate,
  walkFilesCapped,
} from "../utils";

export function defaultGeminiCliDirs(): string[] {
  return [path.join(os.homedir(), ".gemini", "tmp")];
}

export function defaultAntigravityDirs(): string[] {
  const dirs = [path.join(os.homedir(), ".gemini", "antigravity", "brain")];
  if (process.env.APPDATA) {
    dirs.push(path.join(process.env.APPDATA, "orca", "agy-sessions"));
  }
  return dirs;
}

export function parseGeminiCliSessionFile(filePath: string): AgentSession | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const data = parsed as Record<string, unknown>;
  const messages = Array.isArray(data.messages) ? data.messages : [];
  if (messages.length === 0) return null;

  const fallbackTime = fileMtimeMs(filePath);
  const id = String(data.sessionId || path.basename(filePath, ".json"));
  let startedAt = parseTimestamp(data.startTime, fallbackTime);
  let updatedAt = parseTimestamp(data.lastUpdated, fallbackTime);
  let turns = 0;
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

  for (const m of messages) {
    if (!m || typeof m !== "object") continue;
    const msg = m as Record<string, unknown>;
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
      const t = msg.tokens as Record<string, unknown>;
      tokens.inputTokens += Number(t.input || t.inputTokens || 0);
      tokens.outputTokens += Number(t.output || t.outputTokens || 0);
      tokens.cacheReadTokens += Number(t.cached || t.cacheReadTokens || 0);
    }

    const toolCalls = Array.isArray(msg.toolCalls) ? msg.toolCalls : [];
    if (msg.type === "gemini" && !toolCalls.length) {
      const content = Array.isArray(msg.content)
        ? msg.content.filter((part) => part && !part.thought && (!part.type || part.type === "text"))
        : msg.content;
      const reply = safeTextFromContent(content).trim();
      if (reply) lastAssistantReply = { text: clipBlock(reply, 8000), timestamp: ts };
    }
    for (const tcRaw of toolCalls) {
      if (!tcRaw || typeof tcRaw !== "object") continue;
      const tc = tcRaw as Record<string, unknown>;
      if (tc.status === "error" || tc.status === "cancelled") continue;
      const name = String(tc.name || "");
      const args = tc.args && typeof tc.args === "object"
        ? (tc.args as Record<string, unknown>)
        : null;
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
          patchText: makeUnifiedPreview(before, after),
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
    searchableText: [title, ...userPrompts, ...edits.map((e) => e.filePath)].join("\n").toLowerCase(),
  };
}

function conversationDirectory(filePath: string): string {
  const dir = path.dirname(filePath);
  return path.basename(dir) === "logs" && path.basename(path.dirname(dir)) === ".system_generated"
    ? path.dirname(path.dirname(dir))
    : dir;
}

function isAntigravityToolFailure(resultRow: unknown): boolean {
  if (!resultRow || typeof resultRow !== "object") return false;
  const r = resultRow as Record<string, unknown>;
  const status = String(r.status || "").toUpperCase();
  if (/^(ERROR|INVALID|FAILED|CANCELLED|CANCELED|DENIED|REJECTED)$/.test(status)) {
    return true;
  }
  if (typeof r.error === "string" && r.error.trim().length > 0) {
    return true;
  }
  return false;
}

function collectAntigravityToolResults(rows: unknown[], startIdx: number, count: number): unknown[] {
  const results: unknown[] = [];
  for (let k = startIdx + 1; k < rows.length && results.length < count; k++) {
    const next = rows[k];
    if (!next || typeof next !== "object") continue;
    const t = String((next as Record<string, unknown>).type || "");
    if (t === "PLANNER_RESPONSE" || t === "USER_INPUT") break;
    if (t === "GENERIC") results.push(next);
  }
  return results;
}

export function parseAntigravityTranscriptFile(filePath: string): AgentSession | null {
  const rows = readJsonlLines(filePath);
  if (rows.length === 0) return null;

  const fallbackTime = fileMtimeMs(filePath);
  const id = path.basename(conversationDirectory(filePath));

  let startedAt = Number.MAX_SAFE_INTEGER;
  let updatedAt = 0;
  let turns = 0;
  let lastPrompt = "";
  let firstSystemHint = "";
  const userPrompts: string[] = [];
  let lastAssistantReply: AgentSession["lastAssistantReply"];
  const edits: FileEditEvent[] = [];
  const tokens: TokenUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };

  for (const [index, raw] of rows.entries()) {
    if (index === rows.tailStart) {
      lastPrompt = "";
      lastAssistantReply = undefined;
    }
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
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
      const rawSys = String(rec.content || "")
        .replace(/<\/?SYSTEM_MESSAGE>/g, "")
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      if (rawSys && !/^Plan mode is/i.test(rawSys) && !/^\[Notice\]/i.test(rawSys)) {
        firstSystemHint = truncate(rawSys, 60);
      }
    }

    if (type === "PLANNER_RESPONSE") {
      tokens.inputTokens += Number(rec.input_tokens || 0);
      tokens.outputTokens += Number(rec.output_tokens || 0);
      tokens.cacheReadTokens += Number(rec.cache_read_tokens || 0);

      const toolCalls = Array.isArray(rec.tool_calls) ? rec.tool_calls : [];
      const toolResults = toolCalls.length
        ? collectAntigravityToolResults(rows, index, toolCalls.length)
        : [];
      if (!toolCalls.length && typeof rec.content === "string" && rec.content.trim()) {
        lastAssistantReply = { text: clipBlock(rec.content.trim(), 8000), timestamp: ts };
      }
      for (const [tcIdx, tcRaw] of toolCalls.entries()) {
        if (!tcRaw || typeof tcRaw !== "object") continue;
        if (isAntigravityToolFailure(toolResults[tcIdx])) continue;
        const tc = tcRaw as Record<string, unknown>;
        const name = String(tc.name || "");
        const args = tc.args && typeof tc.args === "object"
          ? (tc.args as Record<string, unknown>)
          : null;
        if (!args) continue;

        if (name === "edit_file" || name === "write_file") {
          const fp = String(args.Path || args.path || args.file_path || "");
          if (!fp) continue;
          if (name === "edit_file") {
            const singleTarget = args.Target !== undefined ? String(args.Target) : "";
            const singleRep = args.Replacement !== undefined ? String(args.Replacement) : "";
            if (Array.isArray(args.Edits)) {
              for (const subRaw of args.Edits) {
                if (!subRaw || typeof subRaw !== "object") continue;
                const sub = subRaw as Record<string, unknown>;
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
                  patchText: makeUnifiedPreview(before, after),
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
                patchText: makeUnifiedPreview(before, after),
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
              patchText: makeUnifiedPreview("", after),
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
      const base = path.basename(edits[0].filePath.replace(/\\/g, "/"));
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
    isSubagent,
  };
}

export function scanGeminiAndAntigravitySessions(extraDirs: string[] = []): {
  sessions: AgentSession[];
  scannedFiles: number;
  warnings: string[];
} {
  const warnings: string[] = [];
  const cliDirs = [...defaultGeminiCliDirs(), ...extraDirs];
  const cliFiles = new Set<string>();
  for (const dir of cliDirs) {
    const res = walkFilesCapped(
      dir,
      (fp) => /session-.*\.json$/i.test(path.basename(fp)) && fp.replace(/\\/g, "/").includes("/chats/"),
      8,
      1000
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
  const agyByConv = new Map<string, string>();
  for (const dir of agyDirs) {
    const res = walkFilesCapped(
      dir,
      (fp) => /^transcript(_full)?\.jsonl$/i.test(path.basename(fp)),
      8,
      1000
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
      // Prefer transcript_full.jsonl over compact transcript.jsonl to capture tool_calls args
      if (!existing || norm.endsWith("transcript_full.jsonl")) {
        agyByConv.set(key, f);
      }
    }
  }

  const sessions: AgentSession[] = [];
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
    warnings,
  };
}
