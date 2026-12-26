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
exports.SessionStore = void 0;
const path = __importStar(require("node:path"));
const node_crypto_1 = require("node:crypto");
const claude_1 = require("../parsers/claude");
const codex_1 = require("../parsers/codex");
const gemini_1 = require("../parsers/gemini");
const dsh_1 = require("../parsers/dsh");
const utils_1 = require("../utils");
function absolutePath(filePath, cwd) {
    const normalized = (0, utils_1.normalizeFilePath)(filePath);
    if (/^(?:[a-z]:)?\//i.test(normalized) || !cwd || !normalized)
        return normalized;
    const base = (0, utils_1.normalizeFilePath)(cwd);
    const paths = /^(?:[a-z]:|\/\/)/i.test(base) ? path.win32 : path.posix;
    return (0, utils_1.normalizeFilePath)(paths.join(base, normalized));
}
// Some clients export several transcripts with the same parent session ID.
function indexSessions(sessions) {
    const bySource = new Map();
    const seenIds = new Set();
    for (const session of sessions) {
        const source = (0, utils_1.normalizeFilePath)(session.sourceFile);
        const key = source ? `${session.agent}:${source}` : session.id;
        if (bySource.has(key))
            continue;
        if (seenIds.has(session.id)) {
            const suffix = (0, node_crypto_1.createHash)("sha256").update(source).digest("hex").slice(0, 12);
            session.id += `@${suffix}`;
            for (const edit of session.edits) {
                edit.sessionId += `@${suffix}`;
                edit.id += `@${suffix}`;
            }
        }
        seenIds.add(session.id);
        for (const edit of session.edits) {
            edit.normalizedPath = absolutePath(edit.filePath, session.cwd);
            if (session.cwd && !path.win32.isAbsolute(edit.filePath) && !/^file:/i.test(edit.filePath)) {
                edit.filePath = edit.normalizedPath;
            }
        }
        bySource.set(key, session);
    }
    return [...bySource.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}
class SessionStore {
    sessions = [];
    scannedFiles = 0;
    warnings = [];
    loadFromLocalLogs(extraDirs = []) {
        const claude = (0, claude_1.scanClaudeSessions)(extraDirs);
        const codex = (0, codex_1.scanCodexSessions)(extraDirs);
        const gem = (0, gemini_1.scanGeminiAndAntigravitySessions)(extraDirs);
        const dsh = (0, dsh_1.scanDshSessions)(extraDirs);
        this.sessions = indexSessions([
            ...claude.sessions,
            ...codex.sessions,
            ...gem.sessions,
            ...dsh.sessions,
        ]);
        this.scannedFiles =
            claude.scannedFiles + codex.scannedFiles + gem.scannedFiles + dsh.scannedFiles;
        this.warnings = [
            ...claude.warnings,
            ...codex.warnings,
            ...gem.warnings,
            ...dsh.warnings,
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
            dsh: { sessions: 0, edits: 0 },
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
            warnings: [...this.warnings],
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
            if (agentFilter !== "all" && s.agent !== agentFilter)
                return false;
            if (!q)
                return true;
            return s.searchableText.includes(q);
        });
    }
    /**
     * File AI Blame always searches all sessions (including subagents that actually edited the file)
     * so real edits by delegated workers are never lost.
     */
    getFileBlame(fsPath) {
        const targetNorm = (0, utils_1.normalizeFilePath)(fsPath);
        if (!targetNorm)
            return [];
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
        const map = new Map();
        for (const s of this.sessions) {
            for (const e of s.edits) {
                const key = e.normalizedPath;
                if (!key)
                    continue;
                const row = map.get(key) || { filePath: e.filePath, count: 0, agents: new Set() };
                row.count++;
                row.agents.add(e.agent);
                map.set(key, row);
            }
        }
        return [...map.values()]
            .sort((a, b) => b.count - a.count)
            .slice(0, limit)
            .map((r) => ({ filePath: r.filePath, count: r.count, agents: [...r.agents] }));
    }
}
exports.SessionStore = SessionStore;
