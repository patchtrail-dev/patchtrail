import * as fs from "node:fs";
import * as path from "node:path";

export function normalizeFilePath(raw: string): string {
  if (!raw) return "";
  let p = raw.trim().replace(/\\/g, "/");
  // Strip file:// prefix if present
  if (p.toLowerCase().startsWith("file:///")) {
    p = decodeURIComponent(p.slice(8));
  }
  // Collapse duplicate slashes except leading UNC //
  p = p.replace(/\/+/g, "/");
  // Normalize Windows drive letter to lowercase for consistent cross-casing match
  if (/^[A-Za-z]:\//.test(p)) {
    p = p[0].toLowerCase() + p.slice(1);
    p = p.toLowerCase();
  }
  return p;
}

export function parseTimestamp(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) {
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

export function walkFiles(
  rootDir: string,
  predicate: (fullPath: string) => boolean,
  maxDepth = 8,
  maxFiles = 400
): string[] {
  const results: string[] = [];
  if (!rootDir || !fs.existsSync(rootDir)) return results;

  const stack: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];
  while (stack.length > 0 && results.length < maxFiles) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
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

export function readJsonlLines(filePath: string, maxBytes = 12 * 1024 * 1024): unknown[] {
  let raw: string;
  try {
    const stat = fs.statSync(filePath);
    if (stat.size > maxBytes) {
      // Read tail window for huge session logs so UI remains snappy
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

  const out: unknown[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed));
    } catch {
      // Ignore partial or malformed lines safely
    }
  }
  return out;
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
