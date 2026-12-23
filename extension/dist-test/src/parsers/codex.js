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
exports.defaultCodexDirs = defaultCodexDirs;
exports.parseApplyPatchText = parseApplyPatchText;
exports.extractExecWrittenFiles = extractExecWrittenFiles;
exports.parseCodexSessionFile = parseCodexSessionFile;
exports.scanCodexSessions = scanCodexSessions;
const os = __importStar(require("node:os"));
const path = __importStar(require("node:path"));
const utils_1 = require("../utils");
function defaultCodexDirs() {
    const dirs = [path.join(os.homedir(), ".codex", "sessions")];
    if (process.env.APPDATA) {
        dirs.push(path.join(process.env.APPDATA, "orca", "codex-runtime-home", "home", "sessions"));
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
            current.patchText = (0, utils_1.clipBlock)(body.join("\n"));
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
function resolveFilePath(fp, cwd) {
    if (!fp)
        return fp;
    if (/^[A-Za-z]:[\\/]/.test(fp) || fp.startsWith("/"))
        return fp;
    return cwd ? path.join(cwd, fp) : fp;
}
function cleanExtractedPath(raw) {
    let s = raw.trim().replace(/^['"`]+|['"`]+$/g, "");
    s = s.replace(/\\\\/g, "\\");
    // Reject obvious non-file tokens, URLs, or template placeholders
    if (!s ||
        s.length < 3 ||
        s.length > 260 ||
        /^https?:\/\//i.test(s) ||
        s.includes("${") ||
        s.includes("\n") ||
        !/[./\\]/.test(s)) {
        return "";
    }
    return s;
}
function extractExecWrittenFiles(raw) {
    const found = new Set();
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
        /(?:^|[^>&2])>\s*([A-Za-z]:[\\/][^\s;|&"'`<>]+\.[A-Za-z0-9]+)/gm,
    ];
    for (const re of patterns) {
        let m;
        while ((m = re.exec(raw)) !== null && found.size < 5) {
            const candidate = m[2] !== undefined ? m[2] : m[1];
            const cleaned = cleanExtractedPath(candidate);
            if (cleaned)
                found.add(cleaned);
        }
        if (found.size >= 5)
            break;
    }
    return [...found];
}
function parseCodexSessionFile(filePath) {
    const rows = (0, utils_1.readJsonlLines)(filePath);
    if (rows.length === 0)
        return null;
    const fallbackTime = (0, utils_1.fileMtimeMs)(filePath);
    let sessionId = path.basename(filePath, ".jsonl");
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
        cacheWriteTokens: 0,
    };
    let seenTokenRecord = false;
    for (const raw of rows) {
        if (!raw || typeof raw !== "object")
            continue;
        const rec = raw;
        const ts = (0, utils_1.parseTimestamp)(rec.timestamp, fallbackTime);
        if (ts > 0) {
            startedAt = Math.min(startedAt, ts);
            updatedAt = Math.max(updatedAt, ts);
        }
        const type = String(rec.type || "");
        const payload = rec.payload && typeof rec.payload === "object"
            ? rec.payload
            : null;
        if (!payload)
            continue;
        if (type === "session_meta") {
            if (typeof payload.id === "string" && payload.id)
                sessionId = payload.id;
            else if (typeof payload.session_id === "string" && payload.session_id) {
                sessionId = payload.session_id;
            }
            if (typeof payload.cwd === "string")
                cwd = payload.cwd;
            const metaTs = (0, utils_1.parseTimestamp)(payload.timestamp, 0);
            if (metaTs > 0) {
                startedAt = Math.min(startedAt, metaTs);
                updatedAt = Math.max(updatedAt, metaTs);
            }
        }
        if (type === "token_usage_record") {
            const u = payload.usage && typeof payload.usage === "object"
                ? payload.usage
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
                ? payload.info
                : null;
            const total = info?.total_token_usage && typeof info.total_token_usage === "object"
                ? info.total_token_usage
                : null;
            if (total) {
                tokens.inputTokens = Math.max(tokens.inputTokens, Number(total.input_tokens || 0));
                tokens.outputTokens = Math.max(tokens.outputTokens, Number(total.output_tokens || 0));
                tokens.cacheReadTokens = Math.max(tokens.cacheReadTokens, Number(total.cached_input_tokens || 0));
            }
        }
        if (type === "response_item" && payload.role === "user") {
            const text = (0, utils_1.safeTextFromContent)(payload.content).trim();
            if (text &&
                !text.startsWith("# AGENTS.md") &&
                !text.startsWith("<environment_context>") &&
                !text.startsWith("<permissions instructions>")) {
                turns++;
                lastPrompt = (0, utils_1.truncate)(text, 220);
                if (userPrompts.length < 30)
                    userPrompts.push(lastPrompt);
            }
        }
        if (type === "event_msg" && payload.type === "item_completed") {
            const item = payload.item && typeof payload.item === "object"
                ? payload.item
                : null;
            if (item?.type === "UserMessage") {
                const text = (0, utils_1.safeTextFromContent)(item.content).trim();
                if (text && !userPrompts.includes((0, utils_1.truncate)(text, 220))) {
                    turns++;
                    lastPrompt = (0, utils_1.truncate)(text, 220);
                    if (userPrompts.length < 30)
                        userPrompts.push(lastPrompt);
                }
            }
        }
        // Parse apply_patch from function_call / custom_tool_call
        if (payload.type === "function_call" ||
            payload.type === "custom_tool_call") {
            const name = String(payload.name || "");
            let patchCandidate = "";
            if (name === "apply_patch") {
                if (typeof payload.input === "string") {
                    patchCandidate = payload.input;
                }
                else if (typeof payload.arguments === "string") {
                    try {
                        const parsedArgs = JSON.parse(payload.arguments);
                        patchCandidate = String(parsedArgs.input || parsedArgs.patch || payload.arguments);
                    }
                    catch {
                        patchCandidate = payload.arguments;
                    }
                }
            }
            else if (name === "exec" || name === "exec_command" || name === "shell_command") {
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
                        normalizedPath: (0, utils_1.normalizeFilePath)(fullFp),
                        tool: `apply_patch:${pf.action}`,
                        timestamp: ts || fallbackTime,
                        promptSummary: lastPrompt,
                        beforeSnippet: "",
                        afterSnippet: "",
                        patchText: pf.patchText,
                    });
                }
            }
            else if (name === "exec" || name === "exec_command" || name === "shell_command" || name === "shell") {
                let rawArg = "";
                if (typeof payload.input === "string") {
                    rawArg = payload.input;
                }
                else if (typeof payload.arguments === "string") {
                    try {
                        const parsedArgs = JSON.parse(payload.arguments);
                        rawArg = String(parsedArgs.cmd || parsedArgs.command || parsedArgs.input || payload.arguments);
                    }
                    catch {
                        rawArg = payload.arguments;
                    }
                }
                if (rawArg) {
                    const writtenFiles = extractExecWrittenFiles(rawArg);
                    const snippet = (0, utils_1.clipBlock)(rawArg, 600);
                    for (const wf of writtenFiles) {
                        const fullFp = resolveFilePath(wf, cwd);
                        edits.push({
                            id: `codex:${sessionId}:${edits.length}`,
                            agent: "codex",
                            sessionId,
                            sessionTitle: userPrompts[0] || sessionId,
                            filePath: fullFp,
                            normalizedPath: (0, utils_1.normalizeFilePath)(fullFp),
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
    if (turns === 0 && edits.length === 0)
        return null;
    if (startedAt === Number.MAX_SAFE_INTEGER)
        startedAt = fallbackTime;
    if (updatedAt === 0)
        updatedAt = fallbackTime;
    const title = (0, utils_1.truncate)(userPrompts[0] || `Codex ${sessionId.slice(0, 8)}`, 90);
    for (const e of edits)
        e.sessionTitle = title;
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
function scanCodexSessions(extraDirs = []) {
    const dirs = [...defaultCodexDirs(), ...extraDirs];
    const files = new Set();
    for (const dir of dirs) {
        for (const f of (0, utils_1.walkFiles)(dir, (fp) => fp.toLowerCase().endsWith(".jsonl"))) {
            files.add(f);
        }
    }
    const sessions = [];
    for (const f of files) {
        const s = parseCodexSessionFile(f);
        if (s)
            sessions.push(s);
    }
    return { sessions, scannedFiles: files.size };
}
