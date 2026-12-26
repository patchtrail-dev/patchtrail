import * as fs from "node:fs";
import * as path from "node:path";

export function normalizeFilePath(raw: string): string {
  if (!raw) return "";
  let p = raw.trim().replace(/\\/g, "/");
  if (!p) return "";
  if (/^file:\//i.test(p)) {
    try {
      const url = new URL(p);
      p = url.hostname ? "//" + url.hostname + url.pathname : url.pathname;
      p = decodeURIComponent(p).replace(/\\/g, "/");
    } catch {
      // A malformed escape in one log must not abort the entire index.
    }
    if (/^\/[a-z]:\//i.test(p)) p = p.slice(1);
  }
  p = p.replace(/^\/\/\?\/UNC\//i, "//").replace(/^\/\/\?\/(?=[a-z]:\/)/i, "");
  if (/^[a-z]:\/|^\/\/[^/]/i.test(p)) {
    return path.win32.normalize(p).replace(/\\/g, "/").toLowerCase();
  }
  return path.posix.normalize(p);
}

export function parseTimestamp(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    if (Math.abs(value) > 8.64e15) return fallback;
    // Convert seconds to ms when clearly epoch seconds
    return value > 0 && value < 1e11 ? value * 1000 : value;
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return fallback;
}

export function truncate(text: string, maxLen: number): string {
  const clean = (text || "").replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, Math.max(0, maxLen - 1)) + "…";
}

export function clipBlock(text: string, maxLen = 1200): string {
  const s = String(text ?? "");
  if (s.length <= maxLen) return s;
  return s.slice(0, maxLen) + "\n… [truncated]";
}

export function makeUnifiedPreview(before: string, after: string): string {
  const bLines = before ? before.split(/\r?\n/).slice(0, 20) : [];
  const aLines = after ? after.split(/\r?\n/).slice(0, 20) : [];
  const out: string[] = [];
  for (const line of bLines) out.push(`- ${line}`);
  for (const line of aLines) out.push(`+ ${line}`);
  return out.join("\n");
}

export interface WalkResult {
  files: string[];
  totalMatched: number;
  truncated: boolean;
}

export function walkFilesCapped(
  rootDir: string,
  predicate: (fullPath: string) => boolean,
  maxDepth = 8,
  maxFiles = 400,
  safetyCeiling = 10000
): WalkResult {
  const candidates: string[] = [];
  if (!rootDir || !fs.existsSync(rootDir)) {
    return { files: [], totalMatched: 0, truncated: false };
  }

  let ceilingHit = false;
  const stack: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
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

  // Prefer newest sessions by mtime when a scan limit is reached.
  const ranked = candidates
    .map((filePath) => ({ filePath, mtime: fileMtimeMs(filePath) }))
    .sort((a, b) => b.mtime - a.mtime);

  return {
    files: ranked.slice(0, maxFiles).map((r) => r.filePath),
    totalMatched,
    truncated: ceilingHit || totalMatched > maxFiles,
  };
}

export function walkFiles(
  rootDir: string,
  predicate: (fullPath: string) => boolean,
  maxDepth = 8,
  maxFiles = 400
): string[] {
  return walkFilesCapped(rootDir, predicate, maxDepth, maxFiles).files;
}

type JsonlRows = unknown[] & { historyTruncated?: boolean; tailStart?: number };

function readRange(fd: number, offset: number, length: number): Buffer {
  const buffer = Buffer.allocUnsafe(length);
  let read = 0;
  while (read < length) {
    const count = fs.readSync(fd, buffer, read, length - read, offset + read);
    if (count === 0) break;
    read += count;
  }
  return buffer.subarray(0, read);
}

function appendJsonl(rows: JsonlRows, bytes: Buffer): void {
  for (const line of bytes.toString("utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      rows.push(JSON.parse(trimmed));
    } catch {
      // A live writer may not have finished the final record yet.
    }
  }
}

export function readJsonlLines(filePath: string, maxBytes = 12 * 1024 * 1024): JsonlRows {
  const rows: JsonlRows = [];
  try {
    const fd = fs.openSync(filePath, "r");
    try {
      const { size } = fs.fstatSync(fd);
      if (size <= maxBytes) {
        appendJsonl(rows, readRange(fd, 0, size));
      } else {
        // Keep metadata and the opening request while reserving most of the budget for recent turns.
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

export function fileMtimeMs(filePath: string): number {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return Date.now();
  }
}

export function safeTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === "string") {
        parts.push(item);
      } else if (item && typeof item === "object") {
        const obj = item as Record<string, unknown>;
        if (typeof obj.text === "string") parts.push(obj.text);
        else if (typeof obj.content === "string") parts.push(obj.content);
      }
    }
    return parts.join("\n");
  }
  return "";
}

export function stripSystemNoise(text: string): string {
  const cleaned = text
    .replace(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/g, "$1")
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/g, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "")
    .trim();

  const handoffPrefix = "The saved chat history below provides context for the new user message that follows it.";
  if (cleaned.toLowerCase().startsWith(handoffPrefix.toLowerCase())) {
    const marker = "Use the current user message for instructions.";
    const markerIdx = cleaned.indexOf(marker);
    const trailing = markerIdx >= 0 ? cleaned.slice(markerIdx + marker.length).trim() : "";

    const excerptScope = markerIdx >= 0 ? cleaned.slice(0, markerIdx) : cleaned;
    const userMatch = excerptScope.match(/\[user\]\s*([\s\S]*?)(?=\r?\n\[|\r?\n```|$)/i);
    let excerptPrompt = "";
    if (userMatch && userMatch[1]) {
      excerptPrompt = userMatch[1]
        .replace(/\b(?:orcaTabId|tabKind|orcaSessionId)\s*:[\s\S]*$/i, "")
        .replace(/\s+/g, " ")
        .trim();
    }

    const isGenericContinuation =
      trailing.length <= 6 ||
      /^(继续|ok|okay|continue|go|go ahead|proceed|yes|好|好的|收到)[.!。！]?$/i.test(trailing);

    if (!isGenericContinuation) return trailing;
    if (excerptPrompt) return excerptPrompt;
    return trailing;
  }

  return cleaned;
}
