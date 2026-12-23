export { SessionStore, type VisibilityOptions } from "./index/store";
export {
  buildSessionHandoff,
  buildFileHandoff,
  redactSecrets,
} from "./handoff/builder";
export {
  computeProseDiff,
  extractBeforeAfter,
  isProseFile,
  type ProseDiffResult,
  type ProseDiffSegment,
} from "./diff/prose";
export { normalizeFilePath, stripSystemNoise } from "./utils";
export type {
  AgentSession,
  AgentSource,
  FileEditEvent,
  ScanSummary,
  TokenUsage,
} from "./types";
