export type AgentSource = "claude" | "codex" | "gemini" | "antigravity" | "dsh";

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface FileEditEvent {
  id: string;
  agent: AgentSource;
  sessionId: string;
  sessionTitle: string;
  filePath: string;
  normalizedPath: string;
  tool: string;
  inferred?: boolean;
  timestamp: number;
  promptSummary: string;
  beforeSnippet: string;
  afterSnippet: string;
  patchText: string;
}

export interface AgentSession {
  id: string;
  agent: AgentSource;
  title: string;
  cwd: string;
  branch: string;
  startedAt: number;
  updatedAt: number;
  turns: number;
  userPrompts: string[];
  historyTruncated?: boolean;
  lastAssistantReply?: { text: string; timestamp: number };
  edits: FileEditEvent[];
  tokens: TokenUsage;
  sourceFile: string;
  searchableText: string;
  isSubagent?: boolean;
  isNoise?: boolean;
}

export interface LicenseRecord {
  key: string;
  instanceId: string;
  lastValidatedAt: number;
  status: "active" | "inactive" | "expired" | "error";
  expiresAt?: string;
}

export interface LicenseStatus {
  isPro: boolean;
  reason: string;
  source: "active" | "offline-grace" | "free";
  expiresAt?: string;
  maskedKey?: string;
  lastValidatedAt?: number;
}

export interface ScanSummary {
  totalSessions: number;
  totalEdits: number;
  byAgent: Record<AgentSource, { sessions: number; edits: number }>;
  scannedFiles: number;
  warnings: string[];
}
