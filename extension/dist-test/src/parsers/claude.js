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
exports.defaultClaudeDirs = defaultClaudeDirs;
exports.parseClaudeSessionFile = parseClaudeSessionFile;
exports.scanClaudeSessions = scanClaudeSessions;
const os = __importStar(require("node:os"));
const path = __importStar(require("node:path"));
const utils_1 = require("../utils");
function defaultClaudeDirs() {
    return [path.join(os.homedir(), ".claude", "projects")];
}
function parseClaudeSessionFile(filePath) {
    const rows = (0, utils_1.readJsonlLines)(filePath);
    if (rows.length === 0)
        return null;
    const fallbackTime = (0, utils_1.fileMtimeMs)(filePath);
    const id = path.basename(filePath, ".jsonl");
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
    const failedTools = new Set();
    for (const row of rows) {
        if (!row || typeof row !== "object" || !("message" in row))
            continue;
        const message = row.message;
        if (!Array.isArray(message?.content))
            continue;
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
        const ts = (0, utils_1.parseTimestamp)(rec.timestamp, fallbackTime);
        if (ts > 0) {
            startedAt = Math.min(startedAt, ts);
            updatedAt = Math.max(updatedAt, ts);
        }
        if (rec.isSidechain === true)
            isSubagent = true;
        if (!cwd && typeof rec.cwd === "string")
            cwd = rec.cwd;
        if (!branch && typeof rec.gitBranch === "string")
            branch = rec.gitBranch;
        const type = rec.type;
        const msg = rec.message && typeof rec.message === "object"
            ? rec.message
            : null;
        if (type === "user" && msg) {
            const content = msg.content;
            const text = (0, utils_1.safeTextFromContent)(content).trim();
            // Ignore pure tool_result arrays when counting conversational turns
            const hasOnlyToolResults = Array.isArray(content) &&
                content.length > 0 &&
                content.every((item) => item && typeof item === "object" && item.type === "tool_result");
            if (!hasOnlyToolResults && text && !text.startsWith("<local-command")) {
                turns++;
                lastPrompt = (0, utils_1.truncate)(text, 220);
                userPrompts.push(lastPrompt);
            }
        }
        if (type === "assistant" && msg) {
            const usage = msg.usage && typeof msg.usage === "object"
                ? msg.usage
                : null;
            if (usage) {
                tokens.inputTokens += Number(usage.input_tokens || 0);
                tokens.outputTokens += Number(usage.output_tokens || 0);
                tokens.cacheReadTokens += Number(usage.cache_read_input_tokens || 0);
                tokens.cacheWriteTokens += Number(usage.cache_creation_input_tokens || 0);
            }
            const content = msg.content;
            const publicText = Array.isArray(content)
                ? content.filter((block) => block?.type === "text" && typeof block.text === "string")
                : content;
            const reply = (0, utils_1.safeTextFromContent)(publicText).trim();
            if (reply && (!msg.stop_reason || msg.stop_reason === "end_turn") &&
                !(Array.isArray(content) && content.some((block) => block?.type === "tool_use"))) {
                lastAssistantReply = { text: (0, utils_1.clipBlock)(reply, 8000), timestamp: ts };
            }
            if (Array.isArray(content)) {
                for (const item of content) {
                    if (!item || typeof item !== "object")
                        continue;
                    const block = item;
                    if (block.type !== "tool_use" || failedTools.has(String(block.id)))
                        continue;
                    const name = String(block.name || "");
                    const input = block.input && typeof block.input === "object"
                        ? block.input
                        : null;
                    if (!input)
                        continue;
                    if (name === "Edit") {
                        const fp = String(input.file_path || "");
                        if (!fp)
                            continue;
                        const before = (0, utils_1.clipBlock)(String(input.old_string ?? ""));
                        const after = (0, utils_1.clipBlock)(String(input.new_string ?? ""));
                        edits.push({
                            id: `claude:${id}:${edits.length}`,
                            agent: "claude",
                            sessionId: id,
                            sessionTitle: userPrompts[0] || id,
                            filePath: fp,
                            normalizedPath: (0, utils_1.normalizeFilePath)(fp),
                            tool: "Edit",
                            timestamp: ts || fallbackTime,
                            promptSummary: lastPrompt,
                            beforeSnippet: before,
                            afterSnippet: after,
                            patchText: (0, utils_1.makeUnifiedPreview)(before, after),
                        });
                    }
                    else if (name === "MultiEdit") {
                        const fp = String(input.file_path || "");
                        const list = Array.isArray(input.edits) ? input.edits : [];
                        if (!fp)
                            continue;
                        for (const sub of list) {
                            if (!sub || typeof sub !== "object")
                                continue;
                            const s = sub;
                            const before = (0, utils_1.clipBlock)(String(s.old_string ?? ""));
                            const after = (0, utils_1.clipBlock)(String(s.new_string ?? ""));
                            edits.push({
                                id: `claude:${id}:${edits.length}`,
                                agent: "claude",
                                sessionId: id,
                                sessionTitle: userPrompts[0] || id,
                                filePath: fp,
                                normalizedPath: (0, utils_1.normalizeFilePath)(fp),
                                tool: "MultiEdit",
                                timestamp: ts || fallbackTime,
                                promptSummary: lastPrompt,
                                beforeSnippet: before,
                                afterSnippet: after,
                                patchText: (0, utils_1.makeUnifiedPreview)(before, after),
                            });
                        }
                    }
                    else if (name === "Write") {
                        const fp = String(input.file_path || "");
                        if (!fp)
                            continue;
                        const after = (0, utils_1.clipBlock)(String(input.content ?? ""));
                        edits.push({
                            id: `claude:${id}:${edits.length}`,
                            agent: "claude",
                            sessionId: id,
                            sessionTitle: userPrompts[0] || id,
                            filePath: fp,
                            normalizedPath: (0, utils_1.normalizeFilePath)(fp),
                            tool: "Write",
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
    const title = (0, utils_1.truncate)(userPrompts[0] || `Session ${id.slice(0, 8)}`, 90);
    for (const e of edits)
        e.sessionTitle = title;
    const isNoise = edits.length === 0 &&
        turns <= 1 &&
        /^(reply\b|pong\b|ok\b|\[orca:.*first run|请只回复一行)/i.test(title.trim());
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
        isNoise,
    };
}
function scanClaudeSessions(extraDirs = []) {
    const dirs = [...defaultClaudeDirs(), ...extraDirs];
    const files = new Set();
    const warnings = [];
    for (const dir of dirs) {
        const res = (0, utils_1.walkFilesCapped)(dir, (fp) => fp.toLowerCase().endsWith(".jsonl"), 8, 1000);
        if (res.truncated) {
            warnings.push(`Claude scan cap reached in "${dir}" (kept newest ${res.files.length} of ${res.totalMatched}+ logs).`);
        }
        for (const f of res.files) {
            files.add(f);
        }
    }
    const sessions = [];
    for (const f of files) {
        const s = parseClaudeSessionFile(f);
        if (s)
            sessions.push(s);
    }
    return { sessions, scannedFiles: files.size, warnings };
}
