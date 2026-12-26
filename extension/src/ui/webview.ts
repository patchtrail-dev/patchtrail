import * as crypto from "node:crypto";
import * as vscode from "vscode";
import { computeProseDiff, extractBeforeAfter, isProseFile } from "../diff/prose";
import { buildFileHandoff, buildSessionHandoff } from "../handoff/builder";
import { SessionStore } from "../index/store";
import { LicenseClient } from "../license/client";
import { AgentSource, LicenseStatus } from "../types";

export class DashboardPanel {
  private static current: DashboardPanel | undefined;
  private readonly panel: vscode.WebviewPanel;
  private disposed = false;
  private ready = false;
  private initialSelection?: { sessionId?: string; filePath?: string };

  public static createOrShow(
    store: SessionStore,
    licenseClient: LicenseClient,
    statusProvider: () => LicenseStatus,
    onLicenseChanged: () => Promise<void>,
    initial?: { sessionId?: string; filePath?: string }
  ): void {
    const column = vscode.window.activeTextEditor?.viewColumn ?? vscode.ViewColumn.One;
    if (DashboardPanel.current && !DashboardPanel.current.disposed) {
      DashboardPanel.current.panel.reveal(column);
      DashboardPanel.current.pushState(initial);
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      "patchtrailDashboard",
      "PatchTrail",
      column,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [],
      }
    );
    DashboardPanel.current = new DashboardPanel(
      panel,
      store,
      licenseClient,
      statusProvider,
      onLicenseChanged
    );
    DashboardPanel.current.initialSelection = initial;
  }

  private constructor(
    panel: vscode.WebviewPanel,
    private readonly store: SessionStore,
    private readonly licenseClient: LicenseClient,
    private readonly statusProvider: () => LicenseStatus,
    private readonly onLicenseChanged: () => Promise<void>
  ) {
    this.panel = panel;
    this.panel.onDidDispose(() => {
      this.disposed = true;
      DashboardPanel.current = undefined;
    });
    this.panel.webview.onDidReceiveMessage(async (msg) => {
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "ready") {
        this.ready = true;
        this.pushState(this.initialSelection);
        this.initialSelection = undefined;
      } else if (msg.type === "query") {
        this.sendQueryResults(
          String(msg.query || ""),
          msg.agent || "all",
          Boolean(msg.includeSubagents)
        );
      } else if (msg.type === "refresh") {
        await vscode.commands.executeCommand("patchtrail.refreshIndex");
        this.pushState();
      } else if (msg.type === "copyHandoff") {
        // Free tier includes single-session secret-redacted handoff copy
        const session = this.store.getSessionById(String(msg.sessionId || ""));
        if (session) {
          const { markdown, redactedCount } = buildSessionHandoff(session);
          await vscode.env.clipboard.writeText(markdown);
          vscode.window.showInformationMessage(
            `Session Handoff copied (${redactedCount} secret pattern(s) redacted).`
          );
        }
      } else if (msg.type === "copyFileHandoff") {
        // Pro unlocks cross-agent multi-session File AI Blame handoff aggregation
        const status = this.statusProvider();
        if (!status.isPro) {
          vscode.window.showInformationMessage(
            "Cross-agent File Handoff Pack is a Pro feature ($14 early bird). Single-session handoff is free."
          );
          await vscode.commands.executeCommand("patchtrail.manageLicense");
          return;
        }
        const fp = String(msg.filePath || "");
        const events = this.store.getFileBlame(fp);
        const { markdown, redactedCount } = buildFileHandoff(fp, events);
        await vscode.env.clipboard.writeText(markdown);
        vscode.window.showInformationMessage(
          `File AI Blame Handoff copied (${redactedCount} secret pattern(s) redacted).`
        );
      } else if (msg.type === "activate") {
        await vscode.commands.executeCommand("patchtrail.activateLicense");
        await this.onLicenseChanged();
        this.pushState();
      } else if (msg.type === "upgrade") {
        const url = this.licenseClient.getCheckoutUrl();
        if (url) {
          await vscode.env.openExternal(vscode.Uri.parse(url));
        } else {
          vscode.window.showInformationMessage(
            "Set patchtrail.checkoutUrl in Settings to your Creem checkout link."
          );
        }
      }
    });
    this.panel.webview.html = this.getHtml();
  }

  public pushState(initial?: { sessionId?: string; filePath?: string }): void {
    if (this.disposed) return;
    if (!this.ready) {
      this.initialSelection = initial;
      return;
    }
    const status = this.statusProvider();
    const { visible, filteredSubagents, filteredNoise } =
      this.store.getVisibleSessions({
        includeSubagents: false,
        includeNoise: false,
      });
    const summary = this.store.getSummary();
    const sessions = visible.slice(0, 150);
    const target = initial?.sessionId && this.store.getSessionById(initial.sessionId);
    if (target && !sessions.includes(target)) sessions.unshift(target);
    this.panel.webview.postMessage({
      type: "state",
      status,
      summary,
      filteredSubagents,
      filteredNoise,
      initialSessionId: initial?.sessionId || "",
      initialFilePath: initial?.filePath || "",
      sessions: sessions.map((s) => this.serializeSession(s, status.isPro)),
    });
  }

  private sendQueryResults(
    query: string,
    agent: AgentSource | "all",
    includeSubagents: boolean
  ): void {
    const status = this.statusProvider();
    const results = this.store.searchSessions(query, agent, {
      includeSubagents,
      includeNoise: false,
    });
    this.panel.webview.postMessage({
      type: "results",
      sessions: results.slice(0, 150).map((s) => this.serializeSession(s, status.isPro)),
    });
  }

  private serializeSession(
    s: ReturnType<SessionStore["getSessionById"]> & object,
    isPro: boolean
  ) {
    return {
      id: s.id,
      agent: s.agent,
      title: s.title,
      cwd: s.cwd,
      branch: s.branch,
      updatedAt: s.updatedAt,
      turns: s.turns,
      isSubagent: Boolean(s.isSubagent),
      tokens: isPro ? s.tokens.inputTokens + s.tokens.outputTokens : null,
      userPrompts: s.userPrompts.slice(-12),
      totalEdits: s.edits.length,
      historyTruncated: s.historyTruncated,
      edits: s.edits.slice(-30).map((e) => {
        const pair = extractBeforeAfter(e.beforeSnippet, e.afterSnippet, e.patchText);
        return {
          id: e.id,
          filePath: e.filePath,
          tool: e.tool,
          inferred: Boolean(e.inferred),
          timestamp: e.timestamp,
          promptSummary: e.promptSummary,
          patchText: e.patchText,
          isProse: isProseFile(e.filePath),
          proseDiff: computeProseDiff(pair.before, pair.after),
        };
      }),
    };
  }

  private getHtml(): string {
    const nonce = crypto.randomBytes(16).toString("base64");
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>PatchTrail</title>
<style nonce="${nonce}">
  :root {
    --bg: var(--vscode-editor-background);
    --fg: var(--vscode-editor-foreground);
    --muted: var(--vscode-descriptionForeground);
    --border: var(--vscode-panel-border, rgba(128,128,128,0.22));
    --card: var(--vscode-sideBar-background, rgba(128,128,128,0.06));
    --accent: var(--vscode-button-background, #111111);
    --accent-fg: var(--vscode-button-foreground, #ffffff);
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 0;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
    background: var(--bg); color: var(--fg); font-size: 13px; line-height: 1.45;
  }
  header {
    display: flex; align-items: center; justify-content: space-between;
    padding: 14px 20px; border-bottom: 1px solid var(--border);
  }
  .brand { font-weight: 600; font-size: 15px; letter-spacing: -0.02em; }
  .sub { color: var(--muted); font-size: 12px; margin-left: 10px; }
  .actions { display: flex; gap: 8px; align-items: center; }
  button {
    border: 1px solid var(--border); background: transparent; color: var(--fg);
    padding: 5px 10px; border-radius: 6px; cursor: pointer; font-size: 12px;
  }
  button.primary { background: var(--accent); color: var(--accent-fg); border-color: transparent; }
  button:hover { opacity: 0.88; }
  .toolbar {
    display: flex; gap: 10px; padding: 12px 20px; border-bottom: 1px solid var(--border);
    align-items: center; flex-wrap: wrap;
  }
  input[type="text"] {
    flex: 1; min-width: 180px; padding: 6px 10px; border-radius: 6px;
    border: 1px solid var(--border); background: var(--vscode-input-background);
    color: var(--vscode-input-foreground); font-size: 13px;
  }
  label.toggle { display: inline-flex; align-items: center; gap: 5px; font-size: 12px; color: var(--muted); cursor: pointer; }
  .pill { padding: 4px 10px; border-radius: 999px; font-size: 11px; }
  .pill.active { background: var(--fg); color: var(--bg); border-color: transparent; }
  .layout { display: grid; grid-template-columns: 350px 1fr; height: calc(100vh - 108px); }
  .list { border-right: 1px solid var(--border); overflow-y: auto; padding: 8px; }
  .detail { overflow-y: auto; padding: 20px 24px; }
  .item {
    padding: 10px 12px; border-radius: 8px; cursor: pointer; margin-bottom: 4px;
    border: 1px solid transparent;
  }
  .item:hover { background: var(--card); }
  .item.selected { background: var(--card); border-color: var(--border); }
  .item-title { font-weight: 500; margin-bottom: 4px; word-break: break-word; }
  .meta { font-size: 11px; color: var(--muted); display: flex; gap: 8px; flex-wrap: wrap; }
  .badge {
    display: inline-block; padding: 1px 6px; border-radius: 4px; font-size: 10px;
    border: 1px solid var(--border); text-transform: uppercase; letter-spacing: 0.04em;
  }
  .card {
    background: var(--card); border: 1px solid var(--border); border-radius: 10px;
    padding: 14px 16px; margin-bottom: 14px;
  }
  pre {
    margin: 8px 0 0; padding: 10px; border-radius: 6px; overflow-x: auto;
    background: var(--vscode-textCodeBlock-background, rgba(128,128,128,0.1));
    font-family: var(--vscode-editor-font-family, monospace); font-size: 12px;
  }
  .banner {
    margin: 8px 12px; padding: 10px 12px; border-radius: 8px;
    border: 1px solid var(--border); font-size: 12px; color: var(--muted);
  }
  .add { color: #2da44e; }
  .del { color: #cf222e; }
  .diff-toggle {
    display: inline-flex; border: 1px solid var(--border); border-radius: 6px;
    overflow: hidden; background: var(--bg);
  }
  .diff-toggle button {
    border: 0; border-radius: 0; padding: 2px 7px; font-size: 11px; color: var(--muted);
  }
  .diff-toggle button.active { background: var(--fg); color: var(--bg); }
  .prose-meta { font-size: 11px; color: var(--muted); margin: 8px 0 4px; }
  .prose-box {
    margin: 0; padding: 10px 12px; border-radius: 6px; border: 1px solid var(--border);
    background: var(--bg); font-size: 12.5px; line-height: 1.65;
    white-space: pre-wrap; word-break: break-word; max-height: 300px; overflow-y: auto;
  }
  del.prose-del {
    background: rgba(207, 34, 46, 0.14); color: #cf222e;
    text-decoration: line-through; border-radius: 3px; padding: 0 2px;
  }
  ins.prose-add {
    background: rgba(45, 164, 78, 0.16); color: #1a7f37;
    text-decoration: none; border-radius: 3px; padding: 0 2px;
  }
</style>
</head>
<body>
<header>
  <div>
    <span class="brand">PatchTrail</span>
    <span class="sub" id="summaryText">Read-only · Zero telemetry</span>
  </div>
  <div class="actions">
    <span class="badge" id="tierBadge">FREE</span>
    <button id="refreshBtn">Refresh</button>
    <button id="activateBtn">Activate Key</button>
    <button class="primary" id="upgradeBtn">Pro $14</button>
  </div>
</header>
<div class="toolbar">
  <input id="searchInput" type="text" placeholder="Search all local prompts, workspaces, files..." />
  <button class="pill active" data-agent="all">All</button>
  <button class="pill" data-agent="claude">Claude</button>
  <button class="pill" data-agent="codex">Codex</button>
          <button class="pill" data-agent="gemini">Gemini CLI</button>
          <button class="pill" data-agent="antigravity">Antigravity</button>
          <button class="pill" data-agent="dsh">DSH</button>
  <label class="toggle"><input id="subagentToggle" type="checkbox" /> Subagents</label>
</div>
<div class="layout">
  <div class="list" id="sessionList"></div>
  <div class="detail" id="detailPane">
    <div class="card">Select a session to inspect prompts, file edits, diffs, and copy a redacted handoff.</div>
  </div>
</div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  let state = { sessions: [], status: { isPro: false }, filteredSubagents: 0, filteredNoise: 0 };
  let activeAgent = "all";
  let selectedId = "";
  const diffModes = {};

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function renderDiff(text) {
    if (!text) return '<div class="meta">No diff snippet captured for this edit.</div>';
    const lines = String(text).split("\\n").map((line) => {
      if (line.startsWith("+")) return '<span class="add">' + esc(line) + "</span>";
      if (line.startsWith("-")) return '<span class="del">' + esc(line) + "</span>";
      return esc(line);
    });
    return "<pre>" + lines.join("\\n") + "</pre>";
  }

  function renderProseDiff(pd) {
    if (!pd || !Array.isArray(pd.segments) || !pd.segments.length) {
      return '<div class="meta">No text diff available.</div>';
    }
    let summary = "No text changes";
    if (pd.isFullCreate) summary = "New doc · +" + pd.addedUnits + " units";
    else if (pd.isFullDelete) summary = "Deleted doc · -" + pd.removedUnits + " units";
    else if (pd.hasDiff) summary = pd.changedBlocks + " change(s) · -" + pd.removedUnits + " / +" + pd.addedUnits + " units";
    const body = pd.segments.map((seg) => {
      if (seg.kind === "del") return '<del class="prose-del">' + esc(seg.text) + "</del>";
      if (seg.kind === "add") return '<ins class="prose-add">' + esc(seg.text) + "</ins>";
      return esc(seg.text);
    }).join("");
    return '<div class="prose-meta">' + esc(summary) + '</div><div class="prose-box">' + body + "</div>";
  }

  function renderList() {
    const el = document.getElementById("sessionList");
    let html = "";
    const warnings = (state.summary && Array.isArray(state.summary.warnings)) ? state.summary.warnings : [];
    for (const w of warnings) {
      html += '<div class="banner">Warning: ' + esc(w) + '</div>';
    }
    if (!document.getElementById("subagentToggle").checked && (state.filteredSubagents > 0 || state.filteredNoise > 0)) {
      html += '<div class="banner">Hiding ' + esc(state.filteredSubagents) + ' subagent(s) and ' + esc(state.filteredNoise) + ' probe noise.</div>';
    }
    if (!state.sessions.length) {
      html += '<div class="banner">No matching sessions found.</div>';
    } else {
      for (const s of state.sessions) {
        const cls = s.id === selectedId ? "item selected" : "item";
        html += '<div class="' + cls + '" data-id="' + esc(s.id) + '">'
          + '<div class="item-title">' + esc(s.title) + '</div>'
          + '<div class="meta">'
          + '<span class="badge">' + esc(s.agent) + '</span>'
          + '<span>' + s.totalEdits + ' edits</span>'
          + '<span>' + new Date(s.updatedAt).toLocaleDateString() + '</span>'
          + '</div></div>';
      }
    }
    el.innerHTML = html;
    el.querySelectorAll(".item").forEach((node) => {
      node.addEventListener("click", () => {
        selectedId = node.getAttribute("data-id") || "";
        renderList();
        renderDetail();
      });
    });
  }

  function renderDetail() {
    const pane = document.getElementById("detailPane");
    const s = state.sessions.find((x) => x.id === selectedId);
    if (!s) {
      pane.innerHTML = '<div class="card">Select a session on the left.</div>';
      return;
    }
    const tokenText = s.tokens !== null && s.tokens !== undefined ? s.tokens + ' tokens' : 'Tokens (Pro)';
    let html = '<div class="card">'
      + '<div style="display:flex;justify-content:space-between;align-items:start;gap:12px;">'
      + '<div><h3 style="margin:0 0 6px;font-weight:600;">' + esc(s.title) + '</h3>'
      + '<div class="meta"><span class="badge">' + esc(s.agent) + '</span>'
      + '<span>' + esc(s.cwd || "no cwd") + '</span>'
      + '<span>' + s.turns + ' turns · ' + esc(tokenText) + '</span></div></div>'
      + '<button class="primary" id="handoffBtn">Copy Session Handoff</button>'
      + '</div></div>';

    if (s.historyTruncated) html += '<div class="banner">Large log. Only part of its history was indexed.</div>';
    if (s.userPrompts.length) {
      html += '<div class="card"><strong>Recent Prompts</strong><ul style="padding-left:18px;margin:8px 0 0;">';
      for (const p of s.userPrompts) html += '<li style="margin-bottom:4px;">' + esc(p) + '</li>';
      html += '</ul></div>';
    }

    html += '<div class="card"><strong>File Edits (' + (s.totalEdits > s.edits.length ? 'latest ' + s.edits.length + ' of ' : '') + s.totalEdits + ')</strong>';
    if (!s.edits.length) {
      html += '<div class="meta" style="margin-top:8px;">No direct file edit/write events recorded.</div>';
    } else {
      for (let i = 0; i < s.edits.length; i++) {
        const e = s.edits[i];
        const key = e.id || (s.id + ":" + i);
        const mode = diffModes[key] || (e.isProse ? "prose" : "code");
        html += '<div style="margin-top:12px;padding-top:12px;border-top:1px solid var(--border);">'
          + '<div class="meta" style="justify-content:space-between;align-items:center;">'
          + '<span><code>' + esc(e.filePath) + '</code> · ' + esc(e.tool) + (e.inferred ? ' (inferred)' : '') + '</span>'
          + '<div style="display:flex;gap:6px;align-items:center;">'
          + '<span class="diff-toggle">'
          + '<button class="diffModeBtn' + (mode === "prose" ? " active" : "") + '" data-key="' + esc(key) + '" data-mode="prose">Prose</button>'
          + '<button class="diffModeBtn' + (mode === "code" ? " active" : "") + '" data-key="' + esc(key) + '" data-mode="code">Code</button>'
          + '</span>'
          + '<button class="fileHandoffBtn" data-fp="' + esc(e.filePath) + '">Cross-Agent File Handoff (Pro)</button>'
          + '</div>'
          + '</div>'
          + (e.promptSummary ? '<div class="meta" style="margin-top:4px;">' + esc(e.promptSummary) + '</div>' : '')
          + (mode === "prose" ? renderProseDiff(e.proseDiff) : renderDiff(e.patchText))
          + '</div>';
      }
    }
    html += '</div>';
    pane.innerHTML = html;

    const hb = document.getElementById("handoffBtn");
    if (hb) hb.addEventListener("click", () => vscode.postMessage({ type: "copyHandoff", sessionId: s.id }));
    pane.querySelectorAll(".diffModeBtn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const k = btn.getAttribute("data-key");
        const m = btn.getAttribute("data-mode");
        if (k && m) {
          diffModes[k] = m;
          renderDetail();
        }
      });
    });
    pane.querySelectorAll(".fileHandoffBtn").forEach((btn) => {
      btn.addEventListener("click", () => vscode.postMessage({ type: "copyFileHandoff", filePath: btn.getAttribute("data-fp") }));
    });
  }

  function runQuery() {
    vscode.postMessage({
      type: "query",
      query: document.getElementById("searchInput").value,
      agent: activeAgent,
      includeSubagents: document.getElementById("subagentToggle").checked,
    });
  }

  document.getElementById("refreshBtn").addEventListener("click", () => vscode.postMessage({ type: "refresh" }));
  document.getElementById("activateBtn").addEventListener("click", () => vscode.postMessage({ type: "activate" }));
  document.getElementById("upgradeBtn").addEventListener("click", () => vscode.postMessage({ type: "upgrade" }));
  document.getElementById("searchInput").addEventListener("input", runQuery);
  document.getElementById("subagentToggle").addEventListener("change", runQuery);
  document.querySelectorAll(".pill").forEach((pill) => {
    pill.addEventListener("click", () => {
      document.querySelectorAll(".pill").forEach((x) => x.classList.remove("active"));
      pill.classList.add("active");
      activeAgent = pill.getAttribute("data-agent") || "all";
      runQuery();
    });
  });

  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (msg.type === "state") {
      state = msg;
      document.getElementById("tierBadge").textContent = msg.status.isPro ? "PRO" : "FREE";
      document.getElementById("summaryText").textContent =
        msg.summary.totalSessions + " sessions · " + msg.summary.totalEdits + " edits · Read-only · Zero telemetry";
      document.getElementById("upgradeBtn").style.display = msg.status.isPro ? "none" : "inline-block";
      if (msg.initialSessionId) selectedId = msg.initialSessionId;
      else if (!selectedId && msg.sessions.length) selectedId = msg.sessions[0].id;
      renderList();
      renderDetail();
    } else if (msg.type === "results") {
      state.sessions = msg.sessions;
      if (!state.sessions.some((x) => x.id === selectedId)) {
        selectedId = state.sessions[0]?.id || "";
      }
      renderList();
      renderDetail();
    }
  });
  vscode.postMessage({ type: "ready" });
</script>
</body>
</html>`;
  }
}
