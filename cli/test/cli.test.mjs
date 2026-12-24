import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_BIN = path.resolve(__dirname, "..", "bin", "patchtrail.mjs");

function withFixtures(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "patchtrail-cli-test-"));
  const fakeHome = path.join(root, "home");
  const fakeAppData = path.join(root, "appdata");
  const claudeDir = path.join(root, "logs-claude");
  const codexDir = path.join(root, "logs-codex");
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(fakeAppData, { recursive: true });
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.mkdirSync(codexDir, { recursive: true });

  const fakeSecret = "sk-proj-TestFakeSecretKey1234567890abcd";
  const targetDoc = path.join(root, "repo", "README.md");

  // Older Codex session editing README.md
  const codexFile = path.join(codexDir, "rollout-demo.jsonl");
  const codexPatch = [
    "*** Begin Patch",
    "*** Update File: README.md",
    "@@",
    "-Enable strict mode for users.",
    "+Enable safe mode for teams.",
    "*** End Patch",
  ].join("\n");
  fs.writeFileSync(
    codexFile,
    [
      {
        type: "session_meta",
        timestamp: "2026-12-20T10:00:00Z",
        payload: { id: "cx-cli-1", cwd: path.join(root, "repo") },
      },
      {
        type: "response_item",
        timestamp: "2026-12-20T10:00:02Z",
        payload: {
          role: "user",
          content: [{ type: "input_text", text: "Refine README rollout guide" }],
        },
      },
      {
        type: "response_item",
        timestamp: "2026-12-20T10:00:05Z",
        payload: {
          type: "custom_tool_call",
          name: "apply_patch",
          input: codexPatch,
        },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n")
  );

  // Newer Claude session editing README.md and leaking a fake sk-proj-... secret
  const claudeFile = path.join(claudeDir, "claude-cli-1.jsonl");
  fs.writeFileSync(
    claudeFile,
    [
      {
        type: "user",
        cwd: path.join(root, "repo"),
        gitBranch: "feat/cli",
        timestamp: "2026-12-22T12:00:00Z",
        message: {
          content: `Update README billing note using key ${fakeSecret}`,
        },
      },
      {
        type: "assistant",
        timestamp: "2026-12-22T12:00:04Z",
        message: {
          usage: { input_tokens: 120, output_tokens: 45 },
          content: [
            {
              type: "tool_use",
              name: "Edit",
              input: {
                file_path: targetDoc,
                old_string: "Enable safe mode for teams.",
                new_string: "Enable fast mode for teams.",
              },
            },
          ],
        },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n")
  );

  const runCli = (args) =>
    spawnSync(process.execPath, [CLI_BIN, ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        APPDATA: fakeAppData,
      },
    });

  try {
    fn({ runCli, claudeDir, codexDir, targetDoc, fakeSecret });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("--help and --version exit 0 with usage and version", () => {
  const helpRes = spawnSync(process.execPath, [CLI_BIN, "--help"], { encoding: "utf8" });
  assert.equal(helpRes.status, 0);
  assert.match(helpRes.stdout, /patchtrail v0\.1\.3\b/);
  assert.match(helpRes.stdout, /Commands:/);

  const verRes = spawnSync(process.execPath, [CLI_BIN, "--version"], { encoding: "utf8" });
  assert.equal(verRes.status, 0);
  assert.equal(verRes.stdout.trim(), "0.1.3");
});

test("list --json scans repeatable --extra-dir and returns sorted sessions", () => {
  withFixtures(({ runCli, claudeDir, codexDir }) => {
    const res = runCli([
      "list",
      "--extra-dir",
      claudeDir,
      "--extra-dir",
      codexDir,
      "--json",
    ]);
    assert.equal(res.status, 0, res.stderr);
    const data = JSON.parse(res.stdout);
    assert.equal(data.total, 2);
    assert.equal(data.sessions[0].agent, "claude");
    assert.equal(data.sessions[1].agent, "codex");
  });
});

test("search --json filters by query and --agent", () => {
  withFixtures(({ runCli, claudeDir, codexDir }) => {
    const res = runCli([
      "search",
      "rollout",
      "--agent",
      "codex",
      "--extra-dir",
      claudeDir,
      "--extra-dir",
      codexDir,
      "--json",
    ]);
    assert.equal(res.status, 0, res.stderr);
    const data = JSON.parse(res.stdout);
    assert.equal(data.total, 1);
    assert.equal(data.sessions[0].id, "codex:cx-cli-1");
  });
});

test("blame --prose --json returns cross-agent prose diff stats and inline [-del/+add] markers", () => {
  withFixtures(({ runCli, claudeDir, codexDir, targetDoc }) => {
    const res = runCli([
      "blame",
      targetDoc,
      "--prose",
      "--extra-dir",
      claudeDir,
      "--extra-dir",
      codexDir,
      "--json",
    ]);
    assert.equal(res.status, 0, res.stderr);
    const data = JSON.parse(res.stdout);
    assert.equal(data.prose, true);
    assert.equal(data.isProseFile, true);
    assert.equal(data.total, 2);

    const claudeEvent = data.events.find((e) => e.agent === "claude");
    const codexEvent = data.events.find((e) => e.agent === "codex");
    assert.ok(claudeEvent && codexEvent);

    assert.equal(claudeEvent.proseDiff.removedUnits, 1);
    assert.equal(claudeEvent.proseDiff.addedUnits, 1);
    assert.ok(claudeEvent.proseDiff.removedChars > 0);
    assert.ok(claudeEvent.proseDiff.addedChars > 0);
    assert.match(claudeEvent.proseDiff.inline, /\[-safe\/\+fast\]/);

    assert.equal(codexEvent.proseDiff.removedUnits, 2);
    assert.equal(codexEvent.proseDiff.addedUnits, 2);
    assert.match(codexEvent.proseDiff.inline, /\[-strict\/\+safe\]/);
    assert.match(codexEvent.proseDiff.inline, /\[-users\/\+teams\]/);
  });
});

test("handoff --latest outputs Markdown and redacts sk-proj-... secrets", () => {
  withFixtures(({ runCli, claudeDir, codexDir, fakeSecret }) => {
    const res = runCli([
      "handoff",
      "--latest",
      "--extra-dir",
      claudeDir,
      "--extra-dir",
      codexDir,
    ]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /# Cross-Agent Handoff Pack/);
    assert.match(res.stdout, /\[REDACTED\]/);
    assert.equal(res.stdout.includes(fakeSecret), false);
    assert.equal(res.stdout.includes("sk-proj-"), false);
  });
});

test("empty handoff targets never fall back to the latest session", () => {
  withFixtures(({ runCli, claudeDir }) => {
    for (const flag of ["--session", "--file"]) {
      for (const args of [[`${flag}=`], [flag, ""], [flag, "   "]]) {
        const res = runCli(["handoff", ...args, "--extra-dir", claudeDir, "--json"]);
        assert.equal(res.status, 1);
        assert.equal(res.stdout, "");
        assert.ok(res.stderr.includes(`${flag} cannot be empty`), res.stderr);
      }
    }
  });
});

test("invalid args and missing handoff match exit 1 with stderr error", () => {
  withFixtures(({ runCli, claudeDir }) => {
    const badFlag = runCli(["list", "--not-a-real-flag"]);
    assert.equal(badFlag.status, 1);
    assert.match(badFlag.stderr, /unknown option/);

    const missingSession = runCli([
      "handoff",
      "--session",
      "missing-id",
      "--extra-dir",
      claudeDir,
    ]);
    assert.equal(missingSession.status, 1);
    assert.match(missingSession.stderr, /session not found/);
  });
});
