import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { AgentSession, FileEditEvent, TokenUsage } from "../types";
import {
  clipBlock,
  fileMtimeMs,
  makeUnifiedPreview,
  normalizeFilePath,
  parseTimestamp,
  safeTextFromContent,
  truncate,
  walkFilesCapped,
} from "../utils";
import { parseApplyPatchText } from "./codex";

export function defaultDshDirs(): string[] {
  return [path.join(os.homedir(), ".dsh", "sessions")];
}

type ZstdSync = (buf: Buffer, opts?: { maxOutputLength?: number }) => Buffer;

const MAX_DSH_COMPRESSED_BYTES = 16 * 1024 * 1024;
const MAX_DSH_DECOMPRESSED_BYTES = 32 * 1024 * 1024;
const MAX_DSH_PARSE_BYTES = 12 * 1024 * 1024;

export function isZstdSupported(): boolean {
  return (
    typeof (zlib as unknown as { zstdDecompressSync?: ZstdSync }).zstdDecompressSync ===
    "function"
  );
}

function zstdDecompress(buf: Buffer): Buffer | null {
  const fn = (zlib as unknown as { zstdDecompressSync?: ZstdSync }).zstdDecompressSync;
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

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

function contentText(content: unknown): string {
  const parts = Array.isArray(content) ? content : [content];
  const visible = parts.filter((part) => {
    const type = String(record(part)?.type || "text").toLowerCase();
    return type === "text";
  });
  return safeTextFromContent(visible)
    .replace(/<thinking>[\s\S]*?<\/thinking>/gi, "")
    .trim();
}

const INTERNAL_PROMPT_PREFIXES = [
  "[dsh-mnemon:",
  "Agent lead sent a message:",
  "The saved chat history below provides context",
];

function isInternalPrompt(text: string): boolean {
  return INTERNAL_PROMPT_PREFIXES.some((prefix) => text.startsWith(prefix));
}

interface DshReadResult {
  rows: unknown[];
  historyTruncated: boolean;
  tailStart?: number;
  skippedReason?: "oversized" | "unsupported-zstd";
}

function parseDshChunk(rows: unknown[], chunk: Buffer): void {
  const text = chunk.toString("utf8");
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.includes('"type":"')) continue;
    // Skip high-volume event types we never index so large archives stay fast.
    if (
      !/"type":"(session|user\/message|assistant\/message|tool\/call|tool\/result)"/.test(trimmed)
    ) {
      continue;
    }
    try {
      rows.push(JSON.parse(trimmed));
    } catch {
      // A live writer may not have finished the final record yet.
    }
  }
}

function readDshLines(filePath: string): DshReadResult {
  if (!isZstdSupported()) {
    return { rows: [], historyTruncated: false, skippedReason: "unsupported-zstd" };
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return { rows: [], historyTruncated: false };
  }
  if (stat.size > MAX_DSH_COMPRESSED_BYTES) {
    return { rows: [], historyTruncated: true, skippedReason: "oversized" };
  }
  let buf: Buffer;
  try {
    buf = fs.readFileSync(filePath);
  } catch {
    return { rows: [], historyTruncated: false };
  }
  const decompressed = zstdDecompress(buf);
  if (!decompressed) {
    return { rows: [], historyTruncated: false };
  }
  const rows: unknown[] = [];
  if (decompressed.length <= MAX_DSH_PARSE_BYTES) {
    parseDshChunk(rows, decompressed);
    return { rows, historyTruncated: false };
  }

  // Keep session metadata/opening context plus the most recent turns.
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

export function parseDshSessionFile(filePath: string): AgentSession | null {
  const { rows, historyTruncated, tailStart } = readDshLines(filePath);
  if (rows.length === 0) return null;

  const fallbackTime = fileMtimeMs(filePath);
  let sessionId = path.basename(path.dirname(filePath));
  let cwd = "";
  let startedAt = Number.MAX_SAFE_INTEGER;
  let updatedAt = 0;
  let isSubagent = false;
  const userPrompts: string[] = [];
  let lastPrompt = "";
  let lastAssistantReply: AgentSession["lastAssistantReply"];
  const edits: FileEditEvent[] = [];
  const tokens: TokenUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
  const failedCalls = new Set<string>();
  const seenPromptIds = new Set<string>();

  for (const [index, raw] of rows.entries()) {
    if (index === tailStart) {
      lastPrompt = "";
      lastAssistantReply = undefined;
    }
    const rec = record(raw);
    if (!rec) continue;
    if (rec.type === "tool/result") {
      const message = record(record(rec.data)?.message);
      const callId = message?.toolCallId;
      if (typeof callId === "string" && message?.isError === true) failedCalls.add(callId);
    }
  }

  for (const [index, raw] of rows.entries()) {
    if (index === tailStart) {
      lastPrompt = "";
      lastAssistantReply = undefined;
    }
    const rec = record(raw);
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
    const data = record(rec.data);
    if (!data) continue;

    if (type === "user/message") {
      const source = record(data.source);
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
      const message = record(data.message);
      const usage = record(data.usage);
      if (usage) {
        tokens.inputTokens += Number(usage.inputTokens || 0);
        tokens.outputTokens += Number(usage.outputTokens || 0);
        tokens.cacheReadTokens += Number(usage.cacheReadTokens || 0);
        tokens.cacheWriteTokens += Number(usage.cacheWriteTokens || 0);
      }
      const content = Array.isArray(message?.content) ? message.content : [];
      const reply = contentText(content);
      if (reply) {
        lastAssistantReply = { text: clipBlock(reply, 8000), timestamp: ts || fallbackTime };
      }
      continue;
    }

    if (type === "tool/call") {
      const callId = String(data.callId || "");
      if (callId && failedCalls.has(callId)) continue;
      const name = String(data.name || "");
      if (name !== "edit" && name !== "write" && name !== "apply_patch") continue;
      let args: Record<string, unknown> | undefined;
      const rawArgs = data.arguments;
      if (typeof rawArgs === "string") {
        try {
          args = record(JSON.parse(rawArgs));
        } catch {
          args = undefined;
        }
      } else {
        args = record(rawArgs);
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
          patchText: makeUnifiedPreview(before, after),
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
          patchText: makeUnifiedPreview("", after),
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
            patchText: pf.patchText,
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

  const isNoise =
    edits.length === 0 &&
    turns <= 1 &&
    /^(reply\b|pong\b|ok\b|\[orca:.*first run|请只回复一行)/i.test(title.trim());

  const searchableText = [title, cwd, ...userPrompts, ...edits.map((e) => e.filePath)]
    .join("\n")
    .toLowerCase();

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
    historyTruncated: historyTruncated || undefined,
    isSubagent,
    isNoise,
    edits,
    tokens,
    sourceFile: filePath,
    searchableText,
  };
}

export function scanDshSessions(extraDirs: string[] = []): {
  sessions: AgentSession[];
  scannedFiles: number;
  warnings: string[];
} {
  const dirs = [...defaultDshDirs(), ...extraDirs];
  const files = new Set<string>();
  const warnings: string[] = [];
  let truncatedDirs = 0;

  for (const dir of dirs) {
    const res = walkFilesCapped(
      dir,
      (fp) => /^session\.v4\.jsonl\.zstd$/i.test(path.basename(fp)),
      6,
      2000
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
  const sessions: AgentSession[] = [];
  for (const f of files) {
    try {
      if (fs.statSync(f).size > MAX_DSH_COMPRESSED_BYTES) {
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
  void truncatedDirs;
  return { sessions, scannedFiles: files.size, warnings };
}
