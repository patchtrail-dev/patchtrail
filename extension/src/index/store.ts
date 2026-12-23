import { AgentSession, AgentSource, FileEditEvent, ScanSummary } from "../types";
import { scanClaudeSessions } from "../parsers/claude";
import { scanCodexSessions } from "../parsers/codex";
import { scanGeminiAndAntigravitySessions } from "../parsers/gemini";
import { normalizeFilePath } from "../utils";

export interface VisibilityOptions {
  includeSubagents?: boolean;
  includeNoise?: boolean;
}

export class SessionStore {
  private sessions: AgentSession[] = [];
  private scannedFiles = 0;

  public loadFromLocalLogs(extraDirs: string[] = []): ScanSummary {
    const claude = scanClaudeSessions(extraDirs);
    const codex = scanCodexSessions(extraDirs);
    const gem = scanGeminiAndAntigravitySessions(extraDirs);

    this.sessions = [...claude.sessions, ...codex.sessions, ...gem.sessions].sort(
      (a, b) => b.updatedAt - a.updatedAt
    );
    this.scannedFiles = claude.scannedFiles + codex.scannedFiles + gem.scannedFiles;
    return this.getSummary();
  }

  public setSessionsForTest(sessions: AgentSession[]): void {
    this.sessions = [...sessions].sort((a, b) => b.updatedAt - a.updatedAt);
    this.scannedFiles = sessions.length;
  }

  public getSummary(): ScanSummary {
    const byAgent: Record<AgentSource, { sessions: number; edits: number }> = {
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
  public getVisibleSessions(options: VisibilityOptions = {}): {
    visible: AgentSession[];
    filteredSubagents: number;
    filteredNoise: number;
  } {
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

  public getSessionById(id: string): AgentSession | undefined {
    return this.sessions.find((s) => s.id === id);
  }

  public searchSessions(
    query: string,
    agentFilter: AgentSource | "all",
    options: VisibilityOptions = {}
  ): AgentSession[] {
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
  public getFileBlame(fsPath: string): FileEditEvent[] {
    const targetNorm = normalizeFilePath(fsPath);
    if (!targetNorm) return [];
    const targetBase = targetNorm.split("/").pop() || "";

    const matches: FileEditEvent[] = [];
    for (const session of this.sessions) {
      for (const edit of session.edits) {
        if (edit.normalizedPath === targetNorm) {
          matches.push(edit);
        } else if (
          edit.normalizedPath &&
          targetNorm.endsWith("/" + edit.normalizedPath)
        ) {
          matches.push(edit);
        } else if (
          targetBase &&
          edit.normalizedPath.endsWith("/" + targetBase) &&
          edit.normalizedPath.split("/").slice(-2).join("/") ===
            targetNorm.split("/").slice(-2).join("/")
        ) {
          matches.push(edit);
        }
      }
    }
    return matches.sort((a, b) => b.timestamp - a.timestamp);
  }

  public getTopEditedFiles(limit = 5): Array<{ filePath: string; count: number; agents: AgentSource[] }> {
    const map = new Map<string, { filePath: string; count: number; agents: Set<AgentSource> }>();
    for (const s of this.sessions) {
      for (const e of s.edits) {
        const key = e.normalizedPath;
        if (!key) continue;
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
