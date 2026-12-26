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
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const strict_1 = __importDefault(require("node:assert/strict"));
const fs = __importStar(require("node:fs"));
const os = __importStar(require("node:os"));
const path = __importStar(require("node:path"));
const node_test_1 = __importDefault(require("node:test"));
const prose_1 = require("../src/diff/prose");
const builder_1 = require("../src/handoff/builder");
const store_1 = require("../src/index/store");
const policy_1 = require("../src/license/policy");
const claude_1 = require("../src/parsers/claude");
const codex_1 = require("../src/parsers/codex");
const gemini_1 = require("../src/parsers/gemini");
const dsh_1 = require("../src/parsers/dsh");
const utils_1 = require("../src/utils");
const zlib = __importStar(require("node:zlib"));
function withTempDir(fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "patchtrail-test-"));
    try {
        fn(dir);
    }
    finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}
(0, node_test_1.default)("parses Claude Code Edit and Write events", () => {
    withTempDir((dir) => {
        const file = path.join(dir, "claude-demo.jsonl");
        const lines = [
            {
                type: "user",
                cwd: "C:\\Repo\\Demo",
                gitBranch: "main",
                timestamp: "2026-12-22T10:00:00Z",
                message: { content: "Update greeting banner" },
            },
            {
                type: "assistant",
                timestamp: "2026-12-22T10:00:05Z",
                message: {
                    usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 20 },
                    content: [
                        {
                            type: "tool_use",
                            name: "Edit",
                            input: {
                                file_path: "C:\\Repo\\Demo\\src\\app.ts",
                                old_string: "hello",
                                new_string: "welcome",
                            },
                        },
                        {
                            type: "tool_use",
                            name: "Write",
                            input: {
                                file_path: "C:\\Repo\\Demo\\README.md",
                                content: "# Demo",
                            },
                        },
                    ],
                },
            },
        ];
        fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n"));
        const session = (0, claude_1.parseClaudeSessionFile)(file);
        strict_1.default.ok(session);
        strict_1.default.equal(session.agent, "claude");
        strict_1.default.equal(session.turns, 1);
        strict_1.default.equal(session.edits.length, 2);
        strict_1.default.equal(session.tokens.inputTokens, 100);
        strict_1.default.equal(session.edits[0].tool, "Edit");
        strict_1.default.match(session.edits[0].patchText, /- hello/);
        strict_1.default.match(session.edits[0].patchText, /\+ welcome/);
    });
});
(0, node_test_1.default)("parses Codex session_meta and apply_patch", () => {
    withTempDir((dir) => {
        const file = path.join(dir, "rollout-demo.jsonl");
        const patch = [
            "*** Begin Patch",
            "*** Update File: src/index.ts",
            "@@",
            "-const v = 1;",
            "+const v = 2;",
            "*** End Patch",
        ].join("\n");
        const lines = [
            {
                type: "session_meta",
                timestamp: "2026-12-21T08:00:00Z",
                payload: { id: "cx-1", cwd: "H:\\Projects\\Demo" },
            },
            {
                type: "response_item",
                timestamp: "2026-12-21T08:00:02Z",
                payload: {
                    role: "user",
                    content: [{ type: "input_text", text: "Bump version to 2" }],
                },
            },
            {
                type: "response_item",
                timestamp: "2026-12-21T08:00:05Z",
                payload: {
                    type: "custom_tool_call",
                    name: "apply_patch",
                    input: patch,
                },
            },
            {
                type: "token_usage_record",
                payload: { usage: { input_tokens: 200, output_tokens: 80 } },
            },
        ];
        fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n"));
        const session = (0, codex_1.parseCodexSessionFile)(file);
        strict_1.default.ok(session);
        strict_1.default.equal(session.agent, "codex");
        strict_1.default.equal(session.edits.length, 1);
        strict_1.default.equal(session.edits[0].tool, "apply_patch:Update");
        strict_1.default.match(session.edits[0].normalizedPath, /h:\/projects\/demo\/src\/index\.ts$/);
        strict_1.default.equal(session.tokens.outputTokens, 80);
    });
});
(0, node_test_1.default)("parses standalone Gemini CLI and Antigravity transcript_full", () => {
    withTempDir((dir) => {
        const cliFile = path.join(dir, "session-1.json");
        fs.writeFileSync(cliFile, JSON.stringify({
            sessionId: "gem-1",
            startTime: "2026-12-20T09:00:00Z",
            messages: [
                {
                    type: "user",
                    timestamp: "2026-12-20T09:00:00Z",
                    content: "Fix parser bug",
                },
                {
                    type: "gemini",
                    timestamp: "2026-12-20T09:00:03Z",
                    tokens: { input: 50, output: 20 },
                    toolCalls: [
                        {
                            name: "replace",
                            args: {
                                file_path: "C:/Repo/Demo/src/app.ts",
                                old_string: "a",
                                new_string: "b",
                            },
                        },
                    ],
                },
            ],
        }));
        const cliSession = (0, gemini_1.parseGeminiCliSessionFile)(cliFile);
        strict_1.default.ok(cliSession);
        strict_1.default.equal(cliSession.agent, "gemini");
        strict_1.default.equal(cliSession.edits.length, 1);
        const agyFile = path.join(dir, "transcript_full.jsonl");
        fs.writeFileSync(agyFile, [
            {
                type: "USER_INPUT",
                created_at: "2026-12-22T12:00:00Z",
                content: "<USER_REQUEST>Refactor helper</USER_REQUEST><ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>",
            },
            {
                type: "PLANNER_RESPONSE",
                created_at: "2026-12-22T12:00:04Z",
                input_tokens: 300,
                output_tokens: 90,
                tool_calls: [
                    {
                        name: "edit_file",
                        args: {
                            Path: "c:\\repo\\demo\\src\\app.ts",
                            Target: "welcome",
                            Replacement: "ready",
                        },
                    },
                ],
            },
        ]
            .map((x) => JSON.stringify(x))
            .join("\n"));
        const agySession = (0, gemini_1.parseAntigravityTranscriptFile)(agyFile);
        strict_1.default.ok(agySession);
        strict_1.default.equal(agySession.agent, "antigravity");
        strict_1.default.equal(agySession.title, "Refactor helper");
        strict_1.default.equal(agySession.edits.length, 1);
    });
});
(0, node_test_1.default)("redacts API keys and secrets in Handoff Pack", () => {
    const sample = [
        "OPENAI=sk-proj-1234567890abcdefghijklmnop",
        "GOOGLE=AIzaSyA1234567890abcdefghijklmno",
        "CREEM=creem_live_abcdef1234567890",
        "GH=ghp_1234567890abcdefghijklmnopqrst",
        "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
        "x-api-key: supersecretvalue12345",
    ].join("\n");
    const { text, redactedCount } = (0, builder_1.redactSecrets)(sample);
    strict_1.default.ok(redactedCount >= 6);
    strict_1.default.doesNotMatch(text, /sk-proj-/);
    strict_1.default.doesNotMatch(text, /AIzaSyA/);
    strict_1.default.doesNotMatch(text, /creem_live_/);
    strict_1.default.doesNotMatch(text, /ghp_/);
    strict_1.default.doesNotMatch(text, /eyJhbGciOi/);
    strict_1.default.doesNotMatch(text, /supersecretvalue/);
    const handoff = (0, builder_1.buildSessionHandoff)({
        id: "claude:x",
        agent: "claude",
        title: "Setup key sk-proj-1234567890abcdefghijklmnop",
        cwd: "H:/demo",
        branch: "main",
        startedAt: Date.now(),
        updatedAt: Date.now(),
        turns: 1,
        userPrompts: ["Use creem_live_abcdef1234567890"],
        edits: [],
        tokens: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
        sourceFile: "x.jsonl",
        searchableText: "",
    });
    strict_1.default.doesNotMatch(handoff.markdown, /creem_live_/);
    strict_1.default.doesNotMatch(handoff.markdown, /sk-proj-/);
});
(0, node_test_1.default)("enforces Free 7-day single-agent gate and 72h offline grace policy", () => {
    const now = Date.parse("2026-12-22T12:00:00Z");
    const day = 24 * 60 * 60 * 1000;
    const store = new store_1.SessionStore();
    store.setSessionsForTest([
        {
            id: "claude:1",
            agent: "claude",
            title: "recent claude",
            cwd: "",
            branch: "",
            startedAt: now - day,
            updatedAt: now - day,
            turns: 1,
            userPrompts: [],
            edits: [],
            tokens: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
            sourceFile: "",
            searchableText: "recent claude",
        },
        {
            id: "claude:2",
            agent: "claude",
            title: "old claude",
            cwd: "",
            branch: "",
            startedAt: now - 12 * day,
            updatedAt: now - 12 * day,
            turns: 1,
            userPrompts: [],
            edits: [],
            tokens: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
            sourceFile: "",
            searchableText: "old claude",
        },
        {
            id: "codex:1",
            agent: "codex",
            title: "recent codex",
            cwd: "",
            branch: "",
            startedAt: now - day,
            updatedAt: now - day,
            turns: 1,
            userPrompts: [],
            edits: [],
            tokens: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
            sourceFile: "",
            searchableText: "recent codex",
        },
    ]);
    const vis = store.getVisibleSessions({ includeSubagents: false, includeNoise: false });
    strict_1.default.equal(vis.visible.length, 3);
    strict_1.default.equal(vis.filteredSubagents, 0);
    strict_1.default.equal(vis.filteredNoise, 0);
    const validGrace = (0, policy_1.evaluateLicenseStatus)({ key: "creem_lic_1234567890", instanceId: "inst_1", status: "active", lastValidatedAt: now - policy_1.OFFLINE_GRACE_MS + 1000 }, now, true);
    strict_1.default.equal(validGrace.isPro, true);
    strict_1.default.equal(validGrace.source, "offline-grace");
    const expiredGrace = (0, policy_1.evaluateLicenseStatus)({ key: "creem_lic_1234567890", instanceId: "inst_1", status: "active", lastValidatedAt: now - policy_1.OFFLINE_GRACE_MS - 1000 }, now, true);
    strict_1.default.equal(expiredGrace.isPro, false);
});
(0, node_test_1.default)("extracts Codex exec shell file writes without misclassifying reads", () => {
    withTempDir((dir) => {
        const file = path.join(dir, "rollout-exec.jsonl");
        const lines = [
            {
                type: "session_meta",
                timestamp: "2026-12-20T03:00:00Z",
                payload: { id: "cx-exec", cwd: "H:\\Projects\\Demo" },
            },
            {
                type: "response_item",
                timestamp: "2026-12-20T03:00:02Z",
                payload: { role: "user", content: [{ type: "input_text", text: "Write report" }] },
            },
            {
                type: "response_item",
                timestamp: "2026-12-20T03:00:05Z",
                payload: {
                    type: "custom_tool_call",
                    name: "exec",
                    input: `fs.writeFileSync("H:\\\\Projects\\\\Demo\\\\report.md", "hi"); const old = open("H:\\\\Projects\\\\Demo\\\\readonly.txt", "r");`,
                },
            },
            {
                type: "response_item",
                timestamp: "2026-12-20T03:00:09Z",
                payload: {
                    type: "function_call",
                    name: "exec_command",
                    arguments: JSON.stringify({
                        cmd: `Set-Content -LiteralPath 'H:\\Projects\\Demo\\notes.md' -Value 'ok'`,
                    }),
                },
            },
        ];
        fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n"));
        const session = (0, codex_1.parseCodexSessionFile)(file);
        strict_1.default.ok(session);
        strict_1.default.equal(session.edits.length, 2);
        strict_1.default.equal(session.edits[0].tool, "exec:write");
        strict_1.default.match(session.edits[0].normalizedPath, /report\.md$/);
        strict_1.default.match(session.edits[1].normalizedPath, /notes\.md$/);
    });
});
(0, node_test_1.default)("marks Antigravity subagents cleanly and gives readable titles", () => {
    withTempDir((dir) => {
        const file = path.join(dir, "transcript_full.jsonl");
        fs.writeFileSync(file, JSON.stringify({
            type: "PLANNER_RESPONSE",
            created_at: "2026-12-22T15:00:00Z",
            tool_calls: [
                {
                    name: "write_file",
                    args: { Path: "H:\\Reports\\r8-01-summary.md", Content: "# ok" },
                },
            ],
        }));
        const s = (0, gemini_1.parseAntigravityTranscriptFile)(file);
        strict_1.default.ok(s);
        strict_1.default.equal(s.isSubagent, true);
        strict_1.default.equal(s.title, "[Subagent] r8-01-summary.md");
        const store = new store_1.SessionStore();
        store.setSessionsForTest([s]);
        strict_1.default.equal(store.getVisibleSessions({ includeSubagents: false }).visible.length, 0);
        strict_1.default.equal(store.getVisibleSessions({ includeSubagents: true }).visible.length, 1);
        strict_1.default.equal(store.getFileBlame("H:\\Reports\\r8-01-summary.md").length, 1);
    });
});
(0, node_test_1.default)("flags Claude probe-noise sessions and hides them by default", () => {
    withTempDir((dir) => {
        const file = path.join(dir, "probe.jsonl");
        fs.writeFileSync(file, JSON.stringify({
            type: "user",
            timestamp: "2026-12-22T14:00:00Z",
            message: { content: "Reply OK only" },
        }));
        const s = (0, claude_1.parseClaudeSessionFile)(file);
        strict_1.default.ok(s);
        strict_1.default.equal(s.isNoise, true);
        const store = new store_1.SessionStore();
        store.setSessionsForTest([s]);
        const vis = store.getVisibleSessions();
        strict_1.default.equal(vis.visible.length, 0);
        strict_1.default.equal(vis.filteredNoise, 1);
    });
});
(0, node_test_1.default)("strips Orca saved-chat handoff preamble from Antigravity session titles", () => {
    withTempDir((dir) => {
        const file1 = path.join(dir, "transcript_full.jsonl");
        const wrappedSubstantive = [
            "<USER_REQUEST>",
            "The saved chat history below provides context for the new user message that follows it.",
            "The prior provider session is read-only context; do not resume or modify it.",
            "",
            "```text",
            "[user] Old task orcaTabId: tab-1 tabKind: chat orcaSessionId: sess-1",
            "```",
            "",
            "Use the current user message for instructions.",
            "",
            "Build the read-only Orca sidebar plugin",
            "</USER_REQUEST>",
            "<ADDITIONAL_METADATA>time</ADDITIONAL_METADATA>",
        ].join("\n");
        fs.writeFileSync(file1, JSON.stringify({ type: "USER_INPUT", created_at: "2026-12-22T15:00:00Z", content: wrappedSubstantive }));
        const s1 = (0, gemini_1.parseAntigravityTranscriptFile)(file1);
        strict_1.default.ok(s1);
        strict_1.default.equal(s1.title, "Build the read-only Orca sidebar plugin");
        const file2 = path.join(dir, "sub", "transcript_full.jsonl");
        fs.mkdirSync(path.dirname(file2), { recursive: true });
        const wrappedContinue = [
            "<USER_REQUEST>",
            "The saved chat history below provides context for the new user message that follows it.",
            "```text",
            "[user] 用总控模式继续这个任务。orcaTabId: structured-agent-session-abc",
            "tabKind: chat",
            "orcaSessionId: abc",
            "[system] Cancellation requested.",
            "```",
            "Use the current user message for instructions.",
            "",
            "继续",
            "</USER_REQUEST>",
        ].join("\n");
        fs.writeFileSync(file2, JSON.stringify({ type: "USER_INPUT", created_at: "2026-12-22T15:05:00Z", content: wrappedContinue }));
        const s2 = (0, gemini_1.parseAntigravityTranscriptFile)(file2);
        strict_1.default.ok(s2);
        strict_1.default.equal(s2.title, "用总控模式继续这个任务。");
    });
});
(0, node_test_1.default)("detects prose files and computes bilingual word/char redline diff", () => {
    strict_1.default.equal((0, prose_1.isProseFile)("H:\\Docs\\spec.md"), true);
    strict_1.default.equal((0, prose_1.isProseFile)("/tmp/notes.TXT"), true);
    strict_1.default.equal((0, prose_1.isProseFile)("PRD.MDX"), true);
    strict_1.default.equal((0, prose_1.isProseFile)("src/app.ts"), false);
    strict_1.default.equal((0, prose_1.isProseFile)("package.json"), false);
    strict_1.default.equal((0, prose_1.isProseFile)("worker.mjs"), false);
    const before = "定价为每月 $19 订阅，支持 Claude Code 本地分析。";
    const after = "定价为一次性 $14 买断，支持 Claude Code 与 Codex 本地分析。";
    const diff = (0, prose_1.computeProseDiff)(before, after);
    strict_1.default.equal(diff.hasDiff, true);
    strict_1.default.equal(diff.isFullCreate, false);
    strict_1.default.equal(diff.isFullDelete, false);
    strict_1.default.ok(diff.changedBlocks >= 2);
    strict_1.default.ok(diff.removedUnits > 0);
    strict_1.default.ok(diff.addedUnits > 0);
    // English words stay intact (never split mid-word into characters)
    const eqTexts = diff.segments.filter((s) => s.kind === "eq").map((s) => s.text).join("");
    strict_1.default.ok(eqTexts.includes("Claude Code"));
    const delTexts = diff.segments.filter((s) => s.kind === "del").map((s) => s.text).join("|");
    const addTexts = diff.segments.filter((s) => s.kind === "add").map((s) => s.text).join("|");
    strict_1.default.ok(delTexts.includes("19"));
    strict_1.default.ok(addTexts.includes("14"));
    strict_1.default.ok(addTexts.includes("Codex"));
    // Codex apply_patch reconstruction
    const patch = [
        "@@",
        "-const status = draft;",
        "+const status = ready;",
        " line kept",
    ].join("\n");
    const pair = (0, prose_1.extractBeforeAfter)("", "", patch);
    strict_1.default.equal(pair.before, "const status = draft;\nline kept");
    strict_1.default.equal(pair.after, "const status = ready;\nline kept");
    const patchDiff = (0, prose_1.computeProseDiff)(pair.before, pair.after);
    strict_1.default.equal(patchDiff.changedBlocks, 1);
    strict_1.default.equal(patchDiff.removedUnits, 1);
    strict_1.default.equal(patchDiff.addedUnits, 1);
    // Full create fast path
    const created = (0, prose_1.computeProseDiff)("", "# Title\n你好世界");
    strict_1.default.equal(created.isFullCreate, true);
    strict_1.default.equal(created.hasDiff, true);
    strict_1.default.equal(created.removedUnits, 0);
    strict_1.default.equal(created.addedUnits, 5);
});
(0, node_test_1.default)("Codex keeps metadata and the latest reply across an oversized tool result", () => {
    withTempDir((dir) => {
        const file = path.join(dir, "rollout-oversized.jsonl");
        const rows = [
            { type: "session_meta", payload: { id: "real-id", cwd: "/repo" } },
            { type: "response_item", payload: { role: "user", content: "Initial request" } },
            { type: "response_item", payload: { type: "function_call_output", output: "x".repeat(12 * 1024 * 1024) } },
            { type: "event_msg", payload: { type: "task_complete", last_agent_message: "Final result" } },
        ];
        fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join("\n"));
        const session = (0, codex_1.parseCodexSessionFile)(file);
        strict_1.default.equal(session?.id, "codex:real-id");
        strict_1.default.equal(session.cwd, "/repo");
        strict_1.default.equal(session.historyTruncated, true);
        strict_1.default.deepEqual(session.userPrompts, ["Initial request"]);
        strict_1.default.equal(session.lastAssistantReply?.text, "Final result");
    });
});
(0, node_test_1.default)("Codex keeps repeated user turns while dropping mirrored events and internal messages", () => {
    withTempDir((dir) => {
        const file = path.join(dir, "rollout-messages.jsonl");
        const requests = Array.from({ length: 36 }, (_, i) => `Request ${i + 1}`);
        requests.push("Request 36");
        const rows = [
            { type: "session_meta", payload: { id: "worker", source: { subagent: { thread_spawn: {} } } } },
            { type: "response_item", payload: { role: "user", content: "<subagent_notification>internal</subagent_notification>" } },
            ...requests.flatMap((message) => [
                { type: "event_msg", payload: { type: "user_message", message } },
                { type: "response_item", payload: { role: "user", content: message } },
                { type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", content: message } } },
            ]),
            { type: "response_item", payload: {
                    type: "message", role: "assistant", phase: "final_answer",
                    content: [{ type: "reasoning_text", text: "internal" }, { type: "output_text", text: "Done" }],
                } },
            { type: "response_item", payload: { type: "message", role: "assistant", phase: "commentary", content: "Progress" } },
        ];
        fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join("\n"));
        const session = (0, codex_1.parseCodexSessionFile)(file);
        strict_1.default.ok(session?.isSubagent);
        strict_1.default.deepEqual(session.userPrompts, requests);
        strict_1.default.match(session.searchableText, /request 36/);
        strict_1.default.equal(session.lastAssistantReply?.text, "Done");
    });
});
(0, node_test_1.default)("Codex resolves shell workdirs and excludes explicitly failed patches by call ID", () => {
    withTempDir((dir) => {
        const file = path.join(dir, "rollout-tools.jsonl");
        const patch = "*** Begin Patch\n*** Add File: note.md\n+hi\n*** End Patch";
        const rows = [
            { type: "session_meta", payload: { id: "tools", cwd: "/repo-a" } },
            { type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", call_id: "a", input: patch } },
            { type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", call_id: "b", input: patch } },
            { type: "event_msg", payload: { type: "patch_apply_end", call_id: "a", success: false } },
            { type: "response_item", payload: { type: "custom_tool_call_output", call_id: "b", output: "apply_patch verification failed: no match" } },
            { type: "response_item", payload: {
                    type: "function_call", name: "exec_command",
                    arguments: JSON.stringify({ workdir: "../repo-b", cmd: `apply_patch <<EOF\n${patch}\nEOF` }),
                } },
            { type: "response_item", payload: {
                    type: "function_call", name: "exec_command",
                    arguments: JSON.stringify({ workdir: "C:\\RepoC", cmd: "Set-Content 'hello.md' hello" }),
                } },
        ];
        fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join("\n"));
        const session = (0, codex_1.parseCodexSessionFile)(file);
        strict_1.default.deepEqual(session?.edits.map((e) => e.normalizedPath), ["/repo-b/note.md", "c:/repoc/hello.md"]);
    });
});
(0, node_test_1.default)("handoff keeps recent requests, public replies and redaction across log formats", () => {
    withTempDir((dir) => {
        const prompts = Array.from({ length: 36 }, (_, i) => `Step ${i + 1}`);
        const reply = "Recheck row 8\nBearer ABCDEFGHIJKLMNOP12345";
        const writeLog = (name, records) => {
            const file = path.join(dir, name);
            fs.writeFileSync(file, records.map((item) => JSON.stringify(item)).join("\n"));
            return file;
        };
        const claude = (0, claude_1.parseClaudeSessionFile)(writeLog("demo.jsonl", [
            ...prompts.map((content) => ({ type: "user", message: { content } })),
            { type: "assistant", message: { content: [
                        { type: "tool_use", id: "denied", name: "Write", input: { file_path: "wrong.md", content: "oops" } },
                    ] } },
            { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "denied", is_error: true }] } },
            { type: "assistant", message: { content: [{ type: "thinking", text: "private" }, { type: "text", text: reply }] } },
        ]));
        const antigravity = (0, gemini_1.parseAntigravityTranscriptFile)(writeLog("transcript.jsonl", [
            ...prompts.map((content) => ({ type: "USER_INPUT", content })),
            { type: "PLANNER_RESPONSE", content: reply },
        ]));
        const geminiFile = path.join(dir, "session-demo.json");
        fs.writeFileSync(geminiFile, JSON.stringify({ messages: [
                ...prompts.map((content) => ({ type: "user", content })),
                { type: "gemini", content: [{ text: "private", thought: true }, { text: reply }] },
            ] }));
        const gemini = (0, gemini_1.parseGeminiCliSessionFile)(geminiFile);
        for (const session of [claude, antigravity, gemini]) {
            strict_1.default.ok(session);
            const pack = (0, builder_1.buildSessionHandoff)(session);
            strict_1.default.equal(session.edits.length, 0);
            strict_1.default.ok(pack.markdown.includes(session.id));
            strict_1.default.match(pack.markdown, /Step 36/);
            strict_1.default.match(pack.markdown, /> Recheck row 8/);
            strict_1.default.match(pack.markdown, /Bearer \[REDACTED\]/);
            strict_1.default.doesNotMatch(pack.markdown, /Step 30|private|ABCDEFGHIJKLMNOP/);
        }
    });
});
(0, node_test_1.default)("different workspaces and transcript directories keep distinct edits and session links", () => {
    withTempDir((dir) => {
        const sessions = ["one", "two"].map((id) => {
            const folder = path.join(dir, "agy-sessions", id);
            fs.mkdirSync(folder, { recursive: true });
            const file = path.join(folder, "transcript_full.jsonl");
            fs.writeFileSync(file, [
                { type: "USER_INPUT", content: id },
                { type: "PLANNER_RESPONSE", tool_calls: [{ name: "write_file", args: { Path: `C:/${id}/src/index.ts`, Content: id } }] },
            ].map((row) => JSON.stringify(row)).join("\n"));
            const session = (0, gemini_1.parseAntigravityTranscriptFile)(file);
            strict_1.default.ok(session);
            strict_1.default.equal(session.id, `antigravity:${id}`);
            return session;
        });
        const store = new store_1.SessionStore();
        store.setSessionsForTest(sessions);
        const edits = store.getFileBlame("file:///c:/ONE/src/index.ts");
        strict_1.default.equal(edits.length, 1);
        strict_1.default.equal(store.getSessionById(`${edits[0].agent}:${edits[0].sessionId}`)?.title, "one");
        strict_1.default.equal(store.getFileBlame("c:/other/src/index.ts").length, 0);
        strict_1.default.equal(store.getFileBlame("file:///c:/%zz/index.ts").length, 0);
    });
});
(0, node_test_1.default)("parses DSH session.v4 archives with edit/write, tokens and assistant reply", () => {
    const zstd = zlib.zstdCompressSync;
    if (typeof zstd !== "function")
        return; // Node without zstd support skips this test
    withTempDir((dir) => {
        const sessionDir = path.join(dir, "sess-dsh-1");
        fs.mkdirSync(sessionDir, { recursive: true });
        const file = path.join(sessionDir, "session.v4.jsonl.zstd");
        const events = [
            {
                type: "session",
                version: 4,
                id: "sess-dsh-1",
                createdAt: Date.parse("2026-12-25T10:00:00Z"),
                cwd: "H:\\Repo\\Demo",
                delegationDepth: 0,
            },
            {
                type: "user/message",
                time: Date.parse("2026-12-25T10:00:01Z"),
                data: {
                    content: [{ type: "text", text: "Add retry to billing client" }],
                    source: { kind: "user" },
                    role: "user",
                    id: "u1",
                },
            },
            {
                type: "user/message",
                time: Date.parse("2026-12-25T10:00:02Z"),
                data: {
                    content: [{ type: "text", text: "<system-reminder>noise</system-reminder>" }],
                    source: { kind: "runtime-context" },
                    role: "user",
                    id: "u2",
                },
            },
            {
                type: "assistant/message",
                time: Date.parse("2026-12-25T10:00:03Z"),
                data: {
                    message: { role: "assistant", content: [{ type: "reasoning", text: "plan" }] },
                    usage: { inputTokens: 100, outputTokens: 20 },
                },
            },
            {
                type: "tool/call",
                time: Date.parse("2026-12-25T10:00:04Z"),
                data: {
                    callId: "c1",
                    name: "edit",
                    arguments: JSON.stringify({
                        file_path: "src/billing.ts",
                        old_string: "retry = 0",
                        new_string: "retry = 3",
                    }),
                },
            },
            {
                type: "tool/result",
                time: Date.parse("2026-12-25T10:00:05Z"),
                data: {
                    message: {
                        role: "tool",
                        toolCallId: "c1",
                        content: [{ type: "text", text: "ok" }],
                        isError: false,
                    },
                },
            },
            {
                type: "assistant/message",
                time: Date.parse("2026-12-25T10:00:06Z"),
                data: {
                    message: {
                        role: "assistant",
                        content: [{ type: "text", text: "Added retry=3 and left a TODO for backoff." }],
                    },
                    usage: { inputTokens: 50, outputTokens: 30 },
                },
            },
        ];
        fs.writeFileSync(file, zstd.call(zlib, Buffer.from(events.map((e) => JSON.stringify(e)).join("\n"))));
        const session = (0, dsh_1.parseDshSessionFile)(file);
        strict_1.default.ok(session);
        strict_1.default.equal(session.agent, "dsh");
        strict_1.default.equal(session.id, "dsh:sess-dsh-1");
        strict_1.default.equal(session.turns, 1);
        strict_1.default.equal(session.edits.length, 1);
        strict_1.default.equal(session.edits[0].tool, "edit");
        strict_1.default.match(session.edits[0].patchText, /- retry = 0/);
        strict_1.default.match(session.edits[0].patchText, /\+ retry = 3/);
        strict_1.default.equal(session.tokens.inputTokens, 150);
        strict_1.default.match(session.lastAssistantReply?.text || "", /Added retry=3/);
    });
});
(0, node_test_1.default)("skips failed Antigravity GENERIC tool results while keeping succeeded siblings", () => {
    withTempDir((dir) => {
        const file = path.join(dir, "transcript_full.jsonl");
        const rows = [
            {
                type: "USER_INPUT",
                created_at: "2026-12-26T01:00:00Z",
                content: "<USER_REQUEST>Update two files</USER_REQUEST>",
            },
            {
                type: "PLANNER_RESPONSE",
                created_at: "2026-12-26T01:00:02Z",
                tool_calls: [
                    {
                        name: "edit_file",
                        args: { Path: "H:\\repo\\broken.md", Target: "missing", Replacement: "new" },
                    },
                    {
                        name: "write_file",
                        args: { Path: "H:\\repo\\invalid.md", Content: "bad" },
                    },
                    {
                        name: "edit_file",
                        args: { Path: "H:\\repo\\ok.md", Target: "old", Replacement: "new" },
                    },
                ],
            },
            {
                type: "GENERIC",
                status: "ERROR",
                error: "target content not found in the file",
                content: "Encountered error in step execution",
            },
            {
                type: "GENERIC",
                status: "INVALID",
                error: "additional properties 'Overwrites' not allowed",
                content: "Error invalid tool call",
            },
            {
                type: "GENERIC",
                status: "DONE",
                content: "Made 1 replacement in H:\\repo\\ok.md",
            },
            {
                type: "PLANNER_RESPONSE",
                created_at: "2026-12-26T01:00:05Z",
                content: "Only ok.md was updated.",
            },
        ];
        fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n{\"truncated\":");
        const session = (0, gemini_1.parseAntigravityTranscriptFile)(file);
        strict_1.default.ok(session);
        strict_1.default.equal(session.edits.length, 1);
        strict_1.default.equal(session.edits[0].filePath, "H:\\repo\\ok.md");
        strict_1.default.match(session.lastAssistantReply?.text || "", /Only ok\.md/);
    });
});
(0, node_test_1.default)("skips failed Codex exec:write commands and flags successful ones as inferred", () => {
    withTempDir((dir) => {
        const file = path.join(dir, "rollout-exec-dirty.jsonl");
        const rows = [
            {
                type: "session_meta",
                timestamp: "2026-12-26T02:00:00Z",
                payload: { id: "cx-exec-dirty", cwd: "H:\\Repo\\中文 dir" },
            },
            {
                type: "response_item",
                timestamp: "2026-12-26T02:00:01Z",
                payload: { role: "user", content: [{ type: "input_text", text: "Write note files" }] },
            },
            {
                type: "response_item",
                timestamp: "2026-12-26T02:00:02Z",
                payload: {
                    type: "function_call",
                    call_id: "call_fail",
                    name: "exec_command",
                    arguments: JSON.stringify({ cmd: 'Set-Content "fail.txt" "nope"' }),
                },
            },
            {
                type: "response_item",
                timestamp: "2026-12-26T02:00:03Z",
                payload: {
                    type: "function_call_output",
                    call_id: "call_fail",
                    output: "Chunk ID: 1\nWall time: 0.2s\nProcess exited with code 1\nOutput:\nParserError: boom\n",
                },
            },
            {
                type: "response_item",
                timestamp: "2026-12-26T02:00:04Z",
                payload: {
                    type: "function_call",
                    call_id: "call_ok",
                    name: "exec_command",
                    arguments: JSON.stringify({ cmd: 'Set-Content "ok.txt" "hello"' }),
                },
            },
            {
                type: "response_item",
                timestamp: "2026-12-26T02:00:05Z",
                payload: {
                    type: "function_call_output",
                    call_id: "call_ok",
                    output: "Chunk ID: 2\nWall time: 0.2s\nProcess exited with code 0\nOutput:\n",
                },
            },
        ];
        fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n{\"half_written");
        const session = (0, codex_1.parseCodexSessionFile)(file);
        strict_1.default.ok(session);
        strict_1.default.equal(session.edits.length, 1);
        strict_1.default.equal(session.edits[0].tool, "exec:write");
        strict_1.default.equal(session.edits[0].inferred, true);
        strict_1.default.match(session.edits[0].normalizedPath, /ok\.txt$/);
        const handoff = (0, builder_1.buildSessionHandoff)(session);
        strict_1.default.match(handoff.markdown, /inferred from shell/);
        strict_1.default.match(handoff.markdown, /best-effort/);
    });
});
(0, node_test_1.default)("walkFilesCapped prefers newest files by mtime and reports truncation", () => {
    withTempDir((dir) => {
        const f1 = path.join(dir, "old.jsonl");
        const f2 = path.join(dir, "mid.jsonl");
        const f3 = path.join(dir, "new.jsonl");
        fs.writeFileSync(f1, "{}");
        fs.writeFileSync(f2, "{}");
        fs.writeFileSync(f3, "{}");
        const now = Date.now() / 1000;
        fs.utimesSync(f1, now - 300, now - 300);
        fs.utimesSync(f2, now - 200, now - 200);
        fs.utimesSync(f3, now - 10, now - 10);
        const res = (0, utils_1.walkFilesCapped)(dir, (fp) => fp.endsWith(".jsonl"), 2, 2);
        strict_1.default.equal(res.truncated, true);
        strict_1.default.equal(res.totalMatched, 3);
        strict_1.default.deepEqual(res.files.map((p) => path.basename(p)), ["new.jsonl", "mid.jsonl"]);
    });
});
(0, node_test_1.default)("redacts PEM private keys, DB connection URLs, bare JWTs, Cloudflare and HF tokens", () => {
    const jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturepart123456";
    const sample = [
        "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtestkeydata\n-----END RSA PRIVATE KEY-----",
        "DATABASE_URL=postgres://admin:superpass123@db.example.com:5432/prod",
        "REDIS_URL=rediss://default:redispass@cache.example.com:6379",
        `JWT=${jwt}`,
        "CF=cfat_1234567890abcdefghij",
        "HF=hf_1234567890abcdefghijklmnop",
    ].join("\n");
    const { text, redactedCount } = (0, builder_1.redactSecrets)(sample);
    strict_1.default.ok(redactedCount >= 6, `expected >=6 redactions, got ${redactedCount}`);
    strict_1.default.doesNotMatch(text, /MIIEowIBAAKCAQEA/);
    strict_1.default.doesNotMatch(text, /superpass123/);
    strict_1.default.doesNotMatch(text, /redispass/);
    strict_1.default.doesNotMatch(text, /signaturepart123456/);
    strict_1.default.doesNotMatch(text, /cfat_/);
    strict_1.default.doesNotMatch(text, /hf_12345/);
    strict_1.default.match(text, /postgres:\/\/\[REDACTED\]@db\.example\.com:5432\/prod/);
});
(0, node_test_1.default)("scanDshSessions handles missing dir cleanly and returns warnings array", () => {
    withTempDir((dir) => {
        const res = (0, dsh_1.scanDshSessions)([path.join(dir, "does-not-exist")]);
        strict_1.default.ok(Array.isArray(res.warnings));
    });
});
