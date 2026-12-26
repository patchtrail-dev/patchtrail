"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.defaultGeminiCliDirs = defaultGeminiCliDirs;
exports.defaultAntigravityDirs = defaultAntigravityDirs;
exports.parseGeminiCliSessionFile = parseGeminiCliSessionFile;
exports.parseAntigravityTranscriptFile = parseAntigravityTranscriptFile;
exports.scanGeminiAndAntigravitySessions = scanGeminiAndAntigravitySessions;
const fs = __importStar(require("node:fs"));
const os = __importStar(require("node:os"));
const path = __importStar(require("node:path"));
const utils_1 = require("../utils");
function defaultGeminiCliDirs() {
    return [path.join(os.homedir(), ".gemini", "tmp")];
}
function defaultAntigravityDirs() {
    const dirs = [path.join(os.homedir(), ".gemini", "antigravity", "brain")];
    if (process.env.APPDATA) {
        dirs.push(path.join(process.env.APPDATA, "orca", "agy-sessions"));
    }
    return dirs;
}
function parseGeminiCliSessionFile(filePath) {
    let parsed;
    try {
        parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    }
    catch {
        return null;
    }
    if (!parsed || typeof parsed !== "object")
        return null;
    const data = parsed;
    const messages = Array.isArray(data.messages) ? data.messages : [];
    if (messages.length === 0)
        return null;
    const fallbackTime = (0, utils_1.fileMtimeMs)(filePath);
    const id = String(data.sessionId || path.basename(filePath, ".json"));
    let startedAt = (0, utils_1.parseTimestamp)(data.startTime, fallbackTime);
    let updatedAt = (0, utils_1.parseTimestamp)(data.lastUpdated, fallbackTime);
    let turns = 0;
    let lastPrompt = "";
    const userPrompts = [];
    let lastAssistantReply;
    const edits = [];
    const tokens = {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
    };
    for (const m of messages) {
        if (!m || typeof m !== "object")
            continue;
        const msg = m;
        const ts = (0, utils_1.parseTimestamp)(msg.timestamp, fallbackTime);
        if (ts > 0) {
            startedAt = Math.min(startedAt, ts);
            updatedAt = Math.max(updatedAt, ts);
        }
        if (msg.type === "user") {
            const text = (0, utils_1.truncate)((0, utils_1.safeTextFromContent)(msg.content), 220);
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
            const content = Array.isArray(msg.content)
                ? msg.content.filter((part) => part && !part.thought && (!part.type || part.type === "text"))
                : msg.content;
            const reply = (0, utils_1.safeTextFromContent)(content).trim();
            if (reply)
                lastAssistantReply = { text: (0, utils_1.clipBlock)(reply, 8000), timestamp: ts };
        }
        for (const tcRaw of toolCalls) {
            if (!tcRaw || typeof tcRaw !== "object")
                continue;
            const tc = tcRaw;
            if (tc.status === "error" || tc.status === "cancelled")
                continue;
            const name = String(tc.name || "");
            const args = tc.args && typeof tc.args === "object"
                ? tc.args
                : null;
            if (!args)
                continue;
            if (name === "write_file" || name === "replace" || name === "edit_file") {
                const fp = String(args.file_path || args.Path || args.path || "");
                if (!fp)
                    continue;
                const before = (0, utils_1.clipBlock)(String(args.old_string ?? args.Target ?? ""));
                const after = (0, utils_1.clipBlock)(String(args.new_string ?? args.Replacement ?? args.content ?? args.Content ?? ""));
                edits.push({
                    id: `gemini:${id}:${edits.length}`,
                    agent: "gemini",
                    sessionId: id,
                    sessionTitle: userPrompts[0] || id,
                    filePath: fp,
                    normalizedPath: (0, utils_1.normalizeFilePath)(fp),
                    tool: name,
                    timestamp: ts || fallbackTime,
                    promptSummary: lastPrompt,
                    beforeSnippet: before,
                    afterSnippet: after,
                    patchText: (0, utils_1.makeUnifiedPreview)(before, after),
                });
            }
        }
    }
    if (turns === 0 && edits.length === 0)
        return null;
    const title = (0, utils_1.truncate)(userPrompts[0] || `Gemini ${id.slice(0, 8)}`, 90);
    for (const e of edits)
        e.sessionTitle = title;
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
function conversationDirectory(filePath) {
    const dir = path.dirname(filePath);
    return path.basename(dir) === "logs" && path.basename(path.dirname(dir)) === ".system_generated"
        ? path.dirname(path.dirname(dir))
        : dir;
}
function isAntigravityToolFailure(resultRow) {
    if (!resultRow || typeof resultRow !== "object")
        return false;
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
        if (!next || typeof next !== "object")
            continue;
        const t = String(next.type || "");
        if (t === "PLANNER_RESPONSE" || t === "USER_INPUT")
            break;
        if (t === "GENERIC")
            results.push(next);
    }
    return results;
}
function parseAntigravityTranscriptFile(filePath) {
    const rows = (0, utils_1.readJsonlLines)(filePath);
    if (rows.length === 0)
        return null;
    const fallbackTime = (0, utils_1.fileMtimeMs)(filePath);
    const id = path.basename(conversationDirectory(filePath));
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
        cacheWriteTokens: 0,
    };
    for (const [index, raw] of rows.entries()) {
        if (index === rows.tailStart) {
            lastPrompt = "";
            lastAssistantReply = undefined;
        }
        if (!raw || typeof raw !== "object")
            continue;
        const rec = raw;
        const ts = (0, utils_1.parseTimestamp)(rec.created_at || rec.timestamp, fallbackTime);
        if (ts > 0) {
            startedAt = Math.min(startedAt, ts);
            updatedAt = Math.max(updatedAt, ts);
        }
        const type = String(rec.type || "");
        if (type === "USER_INPUT") {
            const cleaned = (0, utils_1.stripSystemNoise)(String(rec.content || ""));
            if (cleaned) {
                turns++;
                lastPrompt = (0, utils_1.truncate)(cleaned, 220);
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
                firstSystemHint = (0, utils_1.truncate)(rawSys, 60);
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
                lastAssistantReply = { text: (0, utils_1.clipBlock)(rec.content.trim(), 8000), timestamp: ts };
            }
            for (const [tcIdx, tcRaw] of toolCalls.entries()) {
                if (!tcRaw || typeof tcRaw !== "object")
                    continue;
                if (isAntigravityToolFailure(toolResults[tcIdx]))
                    continue;
                const tc = tcRaw;
                const name = String(tc.name || "");
                const args = tc.args && typeof tc.args === "object"
                    ? tc.args
                    : null;
                if (!args)
                    continue;
                if (name === "edit_file" || name === "write_file") {
                    const fp = String(args.Path || args.path || args.file_path || "");
                    if (!fp)
                        continue;
                    if (name === "edit_file") {
                        const singleTarget = args.Target !== undefined ? String(args.Target) : "";
                        const singleRep = args.Replacement !== undefined ? String(args.Replacement) : "";
                        if (Array.isArray(args.Edits)) {
                            for (const subRaw of args.Edits) {
                                if (!subRaw || typeof subRaw !== "object")
                                    continue;
                                const sub = subRaw;
                                const before = (0, utils_1.clipBlock)(String(sub.Target ?? ""));
                                const after = (0, utils_1.clipBlock)(String(sub.Replacement ?? ""));
                                edits.push({
                                    id: `antigravity:${id}:${edits.length}`,
                                    agent: "antigravity",
                                    sessionId: id,
                                    sessionTitle: userPrompts[0] || id,
                                    filePath: fp,
                                    normalizedPath: (0, utils_1.normalizeFilePath)(fp),
                                    tool: "edit_file",
                                    timestamp: ts || fallbackTime,
                                    promptSummary: lastPrompt,
                                    beforeSnippet: before,
                                    afterSnippet: after,
                                    patchText: (0, utils_1.makeUnifiedPreview)(before, after),
                                });
                            }
                        }
                        else {
                            const before = (0, utils_1.clipBlock)(singleTarget);
                            const after = (0, utils_1.clipBlock)(singleRep);
                            edits.push({
                                id: `antigravity:${id}:${edits.length}`,
                                agent: "antigravity",
                                sessionId: id,
                                sessionTitle: userPrompts[0] || id,
                                filePath: fp,
                                normalizedPath: (0, utils_1.normalizeFilePath)(fp),
                                tool: "edit_file",
                                timestamp: ts || fallbackTime,
                                promptSummary: lastPrompt,
                                beforeSnippet: before,
                                afterSnippet: after,
                                patchText: (0, utils_1.makeUnifiedPreview)(before, after),
                            });
                        }
                    }
                    else {
                        const after = (0, utils_1.clipBlock)(String(args.Content ?? args.content ?? ""));
                        edits.push({
                            id: `antigravity:${id}:${edits.length}`,
                            agent: "antigravity",
                            sessionId: id,
                            sessionTitle: userPrompts[0] || id,
                            filePath: fp,
                            normalizedPath: (0, utils_1.normalizeFilePath)(fp),
                            tool: "write_file",
                            timestamp: ts || fallbackTime,
                            promptSummary: lastPrompt,
                            beforeSnippet: "",
                            afterSnippet: after,
                            patchText: (0, utils_1.makeUnifiedPreview)("", after),
                        });
                    }
                }
            }
        }
    }
    if (turns === 0 && edits.length === 0)
        return null;
    if (startedAt === Number.MAX_SAFE_INTEGER)
        startedAt = fallbackTime;
    if (updatedAt === 0)
        updatedAt = fallbackTime;
    const isSubagent = turns === 0;
    let title = userPrompts[0] || "";
    if (!title) {
        if (edits.length > 0) {
            const base = path.basename(edits[0].filePath.replace(/\\/g, "/"));
            title = `[Subagent] ${base}`;
        }
        else if (firstSystemHint) {
            title = `[Subagent] ${firstSystemHint}`;
        }
        else {
            title = `[Subagent] ${id.slice(0, 8)}`;
        }
    }
    title = (0, utils_1.truncate)(title, 90);
    for (const e of edits)
        e.sessionTitle = title;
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
function scanGeminiAndAntigravitySessions(extraDirs = []) {
    const warnings = [];
    const cliDirs = [...defaultGeminiCliDirs(), ...extraDirs];
    const cliFiles = new Set();
    for (const dir of cliDirs) {
        const res = (0, utils_1.walkFilesCapped)(dir, (fp) => /session-.*\.json$/i.test(path.basename(fp)) && fp.replace(/\\/g, "/").includes("/chats/"), 8, 1000);
        if (res.truncated) {
            warnings.push(`Gemini CLI scan cap reached in "${dir}" (kept newest ${res.files.length} of ${res.totalMatched}+ logs).`);
        }
        for (const f of res.files) {
            cliFiles.add(f);
        }
    }
    const agyDirs = [...defaultAntigravityDirs(), ...extraDirs];
    const agyByConv = new Map();
    for (const dir of agyDirs) {
        const res = (0, utils_1.walkFilesCapped)(dir, (fp) => /^transcript(_full)?\.jsonl$/i.test(path.basename(fp)), 8, 1000);
        if (res.truncated) {
            warnings.push(`Antigravity scan cap reached in "${dir}" (kept newest ${res.files.length} of ${res.totalMatched}+ logs).`);
        }
        for (const f of res.files) {
            const norm = f.replace(/\\/g, "/");
            const key = (0, utils_1.normalizeFilePath)(conversationDirectory(f));
            const existing = agyByConv.get(key);
            // Prefer transcript_full.jsonl over compact transcript.jsonl to capture tool_calls args
            if (!existing || norm.endsWith("transcript_full.jsonl")) {
                agyByConv.set(key, f);
            }
        }
    }
    const sessions = [];
    for (const f of cliFiles) {
        const s = parseGeminiCliSessionFile(f);
        if (s)
            sessions.push(s);
    }
    for (const f of agyByConv.values()) {
        const s = parseAntigravityTranscriptFile(f);
        if (s)
            sessions.push(s);
    }
    return {
        sessions,
        scannedFiles: cliFiles.size + agyByConv.size,
        warnings,
    };
}
