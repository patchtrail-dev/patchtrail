import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  computeProseDiff,
  extractBeforeAfter,
  isProseFile,
} from "../src/diff/prose";
import { buildSessionHandoff, redactSecrets } from "../src/handoff/builder";
import { SessionStore } from "../src/index/store";
import { evaluateLicenseStatus, OFFLINE_GRACE_MS } from "../src/license/policy";
import { parseClaudeSessionFile } from "../src/parsers/claude";
import { parseCodexSessionFile } from "../src/parsers/codex";
import {
  parseAntigravityTranscriptFile,
  parseGeminiCliSessionFile,
} from "../src/parsers/gemini";

function withTempDir(fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "patchtrail-test-"));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("parses Claude Code Edit and Write events", () => {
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

    const session = parseClaudeSessionFile(file);
    assert.ok(session);
    assert.equal(session.agent, "claude");
    assert.equal(session.turns, 1);
    assert.equal(session.edits.length, 2);
    assert.equal(session.tokens.inputTokens, 100);
    assert.equal(session.edits[0].tool, "Edit");
    assert.match(session.edits[0].patchText, /- hello/);
    assert.match(session.edits[0].patchText, /\+ welcome/);
  });
});

test("parses Codex session_meta and apply_patch", () => {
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

    const session = parseCodexSessionFile(file);
    assert.ok(session);
    assert.equal(session.agent, "codex");
    assert.equal(session.edits.length, 1);
    assert.equal(session.edits[0].tool, "apply_patch:Update");
    assert.match(session.edits[0].normalizedPath, /h:\/projects\/demo\/src\/index\.ts$/);
    assert.equal(session.tokens.outputTokens, 80);
  });
});

test("parses standalone Gemini CLI and Antigravity transcript_full", () => {
  withTempDir((dir) => {
    const cliFile = path.join(dir, "session-1.json");
    fs.writeFileSync(
      cliFile,
      JSON.stringify({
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
      })
    );
    const cliSession = parseGeminiCliSessionFile(cliFile);
    assert.ok(cliSession);
    assert.equal(cliSession.agent, "gemini");
    assert.equal(cliSession.edits.length, 1);

    const agyFile = path.join(dir, "transcript_full.jsonl");
    fs.writeFileSync(
      agyFile,
      [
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
        .join("\n")
    );
    const agySession = parseAntigravityTranscriptFile(agyFile);
    assert.ok(agySession);
    assert.equal(agySession.agent, "antigravity");
    assert.equal(agySession.title, "Refactor helper");
    assert.equal(agySession.edits.length, 1);
  });
});

test("redacts API keys and secrets in Handoff Pack", () => {
  const sample = [
    "OPENAI=sk-proj-1234567890abcdefghijklmnop",
    "GOOGLE=AIzaSyA1234567890abcdefghijklmno",
    "CREEM=creem_live_abcdef1234567890",
    "GH=ghp_1234567890abcdefghijklmnopqrst",
    "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
    "x-api-key: supersecretvalue12345",
  ].join("\n");

  const { text, redactedCount } = redactSecrets(sample);
  assert.ok(redactedCount >= 6);
  assert.doesNotMatch(text, /sk-proj-/);
  assert.doesNotMatch(text, /AIzaSyA/);
  assert.doesNotMatch(text, /creem_live_/);
  assert.doesNotMatch(text, /ghp_/);
  assert.doesNotMatch(text, /eyJhbGciOi/);
  assert.doesNotMatch(text, /supersecretvalue/);

  const handoff = buildSessionHandoff({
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
  assert.doesNotMatch(handoff.markdown, /creem_live_/);
  assert.doesNotMatch(handoff.markdown, /sk-proj-/);
});

test("enforces Free 7-day single-agent gate and 72h offline grace policy", () => {
  const now = Date.parse("2026-12-22T12:00:00Z");
  const day = 24 * 60 * 60 * 1000;
  const store = new SessionStore();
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
  assert.equal(vis.visible.length, 3);
  assert.equal(vis.filteredSubagents, 0);
  assert.equal(vis.filteredNoise, 0);

  const validGrace = evaluateLicenseStatus(
    { key: "creem_lic_1234567890", instanceId: "inst_1", status: "active", lastValidatedAt: now - OFFLINE_GRACE_MS + 1000 },
    now,
    true
  );
  assert.equal(validGrace.isPro, true);
  assert.equal(validGrace.source, "offline-grace");

  const expiredGrace = evaluateLicenseStatus(
    { key: "creem_lic_1234567890", instanceId: "inst_1", status: "active", lastValidatedAt: now - OFFLINE_GRACE_MS - 1000 },
    now,
    true
  );
  assert.equal(expiredGrace.isPro, false);
});

test("extracts Codex exec shell file writes without misclassifying reads", () => {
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

    const session = parseCodexSessionFile(file);
    assert.ok(session);
    assert.equal(session.edits.length, 2);
    assert.equal(session.edits[0].tool, "exec:write");
    assert.match(session.edits[0].normalizedPath, /report\.md$/);
    assert.match(session.edits[1].normalizedPath, /notes\.md$/);
  });
});

test("marks Antigravity subagents cleanly and gives readable titles", () => {
  withTempDir((dir) => {
    const file = path.join(dir, "transcript_full.jsonl");
    fs.writeFileSync(
      file,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-22T15:00:00Z",
        tool_calls: [
          {
            name: "write_file",
            args: { Path: "H:\\Reports\\r8-01-summary.md", Content: "# ok" },
          },
        ],
      })
    );
    const s = parseAntigravityTranscriptFile(file);
    assert.ok(s);
    assert.equal(s.isSubagent, true);
    assert.equal(s.title, "[Subagent] r8-01-summary.md");

    const store = new SessionStore();
    store.setSessionsForTest([s]);
    assert.equal(store.getVisibleSessions({ includeSubagents: false }).visible.length, 0);
    assert.equal(store.getVisibleSessions({ includeSubagents: true }).visible.length, 1);
    assert.equal(store.getFileBlame("H:\\Reports\\r8-01-summary.md").length, 1);
  });
});

test("flags Claude probe-noise sessions and hides them by default", () => {
  withTempDir((dir) => {
    const file = path.join(dir, "probe.jsonl");
    fs.writeFileSync(
      file,
      JSON.stringify({
        type: "user",
        timestamp: "2026-12-22T14:00:00Z",
        message: { content: "Reply OK only" },
      })
    );
    const s = parseClaudeSessionFile(file);
    assert.ok(s);
    assert.equal(s.isNoise, true);

    const store = new SessionStore();
    store.setSessionsForTest([s]);
    const vis = store.getVisibleSessions();
    assert.equal(vis.visible.length, 0);
    assert.equal(vis.filteredNoise, 1);
  });
});

test("strips Orca saved-chat handoff preamble from Antigravity session titles", () => {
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
    fs.writeFileSync(
      file1,
      JSON.stringify({ type: "USER_INPUT", created_at: "2026-12-22T15:00:00Z", content: wrappedSubstantive })
    );
    const s1 = parseAntigravityTranscriptFile(file1);
    assert.ok(s1);
    assert.equal(s1.title, "Build the read-only Orca sidebar plugin");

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
    fs.writeFileSync(
      file2,
      JSON.stringify({ type: "USER_INPUT", created_at: "2026-12-22T15:05:00Z", content: wrappedContinue })
    );
    const s2 = parseAntigravityTranscriptFile(file2);
    assert.ok(s2);
    assert.equal(s2.title, "用总控模式继续这个任务。");
  });
});

test("detects prose files and computes bilingual word/char redline diff", () => {
  assert.equal(isProseFile("H:\\Docs\\spec.md"), true);
  assert.equal(isProseFile("/tmp/notes.TXT"), true);
  assert.equal(isProseFile("PRD.MDX"), true);
  assert.equal(isProseFile("src/app.ts"), false);
  assert.equal(isProseFile("package.json"), false);
  assert.equal(isProseFile("worker.mjs"), false);

  const before = "定价为每月 $19 订阅，支持 Claude Code 本地分析。";
  const after = "定价为一次性 $14 买断，支持 Claude Code 与 Codex 本地分析。";
  const diff = computeProseDiff(before, after);
  assert.equal(diff.hasDiff, true);
  assert.equal(diff.isFullCreate, false);
  assert.equal(diff.isFullDelete, false);
  assert.ok(diff.changedBlocks >= 2);
  assert.ok(diff.removedUnits > 0);
  assert.ok(diff.addedUnits > 0);

  // English words stay intact (never split mid-word into characters)
  const eqTexts = diff.segments.filter((s) => s.kind === "eq").map((s) => s.text).join("");
  assert.ok(eqTexts.includes("Claude Code"));
  const delTexts = diff.segments.filter((s) => s.kind === "del").map((s) => s.text).join("|");
  const addTexts = diff.segments.filter((s) => s.kind === "add").map((s) => s.text).join("|");
  assert.ok(delTexts.includes("19"));
  assert.ok(addTexts.includes("14"));
  assert.ok(addTexts.includes("Codex"));

  // Codex apply_patch reconstruction
  const patch = [
    "@@",
    "-const status = draft;",
    "+const status = ready;",
    " line kept",
  ].join("\n");
  const pair = extractBeforeAfter("", "", patch);
  assert.equal(pair.before, "const status = draft;\nline kept");
  assert.equal(pair.after, "const status = ready;\nline kept");
  const patchDiff = computeProseDiff(pair.before, pair.after);
  assert.equal(patchDiff.changedBlocks, 1);
  assert.equal(patchDiff.removedUnits, 1);
  assert.equal(patchDiff.addedUnits, 1);

  // Full create fast path
  const created = computeProseDiff("", "# Title\n你好世界");
  assert.equal(created.isFullCreate, true);
  assert.equal(created.hasDiff, true);
  assert.equal(created.removedUnits, 0);
  assert.equal(created.addedUnits, 5);
});
