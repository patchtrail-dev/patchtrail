"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.SessionStore = void 0;
const claude_1 = require("../parsers/claude");
const codex_1 = require("../parsers/codex");
const gemini_1 = require("../parsers/gemini");
const utils_1 = require("../utils");
class SessionStore {
    sessions = [];
    scannedFiles = 0;
    loadFromLocalLogs(extraDirs = []) {
        const claude = (0, claude_1.scanClaudeSessions)(extraDirs);
        const codex = (0, codex_1.scanCodexSessions)(extraDirs);
        const gem = (0, gemini_1.scanGeminiAndAntigravitySessions)(extraDirs);
        this.sessions = [...claude.sessions, ...codex.sessions, ...gem.sessions].sort((a, b) => b.updatedAt - a.updatedAt);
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
            antigravity: { sessions: 0, edits: 0 },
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
        const targetBase = targetNorm.split("/").pop() || "";
        const matches = [];
        for (const session of this.sessions) {
            for (const edit of session.edits) {
                if (edit.normalizedPath === targetNorm) {
                    matches.push(edit);
                }
                else if (edit.normalizedPath &&
                    targetNorm.endsWith("/" + edit.normalizedPath)) {
                    matches.push(edit);
                }
                else if (targetBase &&
                    edit.normalizedPath.endsWith("/" + targetBase) &&
                    edit.normalizedPath.split("/").slice(-2).join("/") ===
                        targetNorm.split("/").slice(-2).join("/")) {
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
