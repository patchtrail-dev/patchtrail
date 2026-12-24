import * as path from "node:path";
import * as vscode from "vscode";
import { SessionStore } from "../index/store";
import { AgentSession, FileEditEvent } from "../types";
import { truncate } from "../utils";

function formatRelative(ts: number): string {
  const diffMin = Math.round((Date.now() - ts) / 60000);
  if (diffMin < 1) return "just now";
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.round(diffHr / 24);
  return `${diffDay}d ago`;
}

export class FileBlameItem extends vscode.TreeItem {
  constructor(public readonly event: FileEditEvent) {
    super(
      `${event.agent} · ${event.tool}`,
      vscode.TreeItemCollapsibleState.None
    );
    this.description = formatRelative(event.timestamp);
    this.tooltip = `${event.sessionTitle}\n\nPrompt: ${event.promptSummary || "(none)"}\nFile: ${event.filePath}\nTime: ${new Date(event.timestamp).toLocaleString()}`;
    this.iconPath = new vscode.ThemeIcon(
      event.agent === "claude"
        ? "sparkle"
        : event.agent === "codex"
          ? "terminal"
          : "comment-discussion"
    );
    this.command = {
      command: "patchtrail.openDashboard",
      title: "Inspect Change",
      arguments: [{ sessionId: `${event.agent}:${event.sessionId}`, filePath: event.filePath }],
    };
  }
}

export class NoticeItem extends vscode.TreeItem {
  constructor(label: string, description: string, command?: vscode.Command) {
    super(label, vscode.TreeItemCollapsibleState.None);
    this.description = description;
    this.iconPath = new vscode.ThemeIcon("info");
    if (command) this.command = command;
  }
}

export class FileBlameProvider
  implements vscode.TreeDataProvider<FileBlameItem | NoticeItem>
{
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<
    FileBlameItem | NoticeItem | undefined
  >();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private activeFilePath = "";

  constructor(private readonly store: SessionStore) {}

  public setActiveFile(fsPath: string): void {
    this.activeFilePath = fsPath;
    this._onDidChangeTreeData.fire(undefined);
  }

  public refresh(): void {
    this._onDidChangeTreeData.fire(undefined);
  }

  getTreeItem(element: FileBlameItem | NoticeItem): vscode.TreeItem {
    return element;
  }

  getChildren(): Array<FileBlameItem | NoticeItem> {
    if (!this.activeFilePath) {
      return [new NoticeItem("Open a file", "Active editor blame appears here")];
    }
    const events = this.store.getFileBlame(this.activeFilePath);
    if (events.length === 0) {
      const base = path.basename(this.activeFilePath);
      return [
        new NoticeItem(
          `No edits indexed for ${base}`,
          "All local history searched",
          {
            command: "patchtrail.openDashboard",
            title: "Open Search",
          }
        ),
      ];
    }
    return events.map((ev) => new FileBlameItem(ev));
  }
}

export class SessionItem extends vscode.TreeItem {
  constructor(public readonly session: AgentSession) {
    super(truncate(session.title, 48), vscode.TreeItemCollapsibleState.None);
    this.description = `${session.agent} · ${session.edits.length} edits · ${formatRelative(session.updatedAt)}`;
    this.tooltip = `${session.title}\nAgent: ${session.agent}\nWorkspace: ${session.cwd || "unknown"}\nTurns: ${session.turns}\nEdits: ${session.edits.length}`;
    this.iconPath = new vscode.ThemeIcon(
      session.agent === "claude"
        ? "sparkle"
        : session.agent === "codex"
          ? "terminal"
          : "comment-discussion"
    );
    this.command = {
      command: "patchtrail.openDashboard",
      title: "Open Session",
      arguments: [{ sessionId: session.id }],
    };
  }
}

export class SessionsProvider
  implements vscode.TreeDataProvider<SessionItem | NoticeItem>
{
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<
    SessionItem | NoticeItem | undefined
  >();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  constructor(private readonly store: SessionStore) {}

  public refresh(): void {
    this._onDidChangeTreeData.fire(undefined);
  }

  getTreeItem(element: SessionItem | NoticeItem): vscode.TreeItem {
    return element;
  }

  getChildren(): Array<SessionItem | NoticeItem> {
    const { visible, filteredSubagents, filteredNoise } =
      this.store.getVisibleSessions({
        includeSubagents: false,
        includeNoise: false,
      });
    const items: Array<SessionItem | NoticeItem> = visible
      .slice(0, 60)
      .map((s) => new SessionItem(s));

    if (items.length === 0) {
      items.push(
        new NoticeItem(
          "No local sessions found",
          "Check PatchTrail: Extra Log Dirs",
          {
            command: "patchtrail.refreshIndex",
            title: "Refresh",
          }
        )
      );
    }

    if (filteredSubagents > 0 || filteredNoise > 0) {
      items.push(
        new NoticeItem(
          `${filteredSubagents} subagent · ${filteredNoise} probe hidden`,
          "Toggle in Dashboard",
          {
            command: "patchtrail.openDashboard",
            title: "Open Dashboard",
          }
        )
      );
    }
    return items;
  }
}
