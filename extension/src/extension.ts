import * as vscode from "vscode";
import { buildFileHandoff } from "./handoff/builder";
import { SessionStore } from "./index/store";
import { LicenseClient } from "./license/client";
import { FileBlameProvider, SessionsProvider } from "./ui/treeProviders";
import { DashboardPanel } from "./ui/webview";

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const store = new SessionStore();
  const licenseClient = new LicenseClient(context.secrets);

  await licenseClient.getStatus();

  const loadIndex = () => {
    const extraDirs =
      vscode.workspace
        .getConfiguration("patchtrail")
        .get<string[]>("extraLogDirs") || [];
    return store.loadFromLocalLogs(extraDirs);
  };

  const blameProvider = new FileBlameProvider(store);
  const sessionsProvider = new SessionsProvider(store);

  const refreshViews = () => {
    blameProvider.refresh();
    sessionsProvider.refresh();
  };

  const syncActiveFile = (editor?: vscode.TextEditor) => {
    blameProvider.setActiveFile(editor?.document?.uri?.fsPath || "");
  };

  loadIndex();
  syncActiveFile(vscode.window.activeTextEditor);

  context.subscriptions.push(
    vscode.window.registerTreeDataProvider("patchtrail.fileBlameView", blameProvider),
    vscode.window.registerTreeDataProvider("patchtrail.sessionsView", sessionsProvider),
    vscode.window.onDidChangeActiveTextEditor((ed) => syncActiveFile(ed)),
    vscode.commands.registerCommand("patchtrail.refreshIndex", () => {
      const summary = loadIndex();
      refreshViews();
      const warningNote =
        summary.warnings && summary.warnings.length > 0
          ? ` (${summary.warnings.length} warning(s) — see Dashboard)`
          : "";
      vscode.window.showInformationMessage(
        `PatchTrail indexed ${summary.totalSessions} session(s) and ${summary.totalEdits} file edit(s).${warningNote}`
      );
    }),
    vscode.commands.registerCommand(
      "patchtrail.openDashboard",
      (initial?: { sessionId?: string; filePath?: string }) => {
        DashboardPanel.createOrShow(
          store,
          licenseClient,
          () => licenseClient.status,
          async () => refreshViews(),
          initial
        );
      }
    ),
    vscode.commands.registerCommand("patchtrail.showFileBlame", async () => {
      const fsPath = vscode.window.activeTextEditor?.document?.uri?.fsPath;
      if (!fsPath) {
        vscode.window.showWarningMessage("Open a file to inspect its AI Blame timeline.");
        return;
      }
      blameProvider.setActiveFile(fsPath);
      await vscode.commands.executeCommand("patchtrail.fileBlameView.focus");
    }),
    vscode.commands.registerCommand("patchtrail.generateHandoff", async () => {
      if (!licenseClient.status.isPro) {
        vscode.window.showInformationMessage(
          "File handoff requires Pro. To copy a single session for free, open Timeline & Search."
        );
        await vscode.commands.executeCommand("patchtrail.manageLicense");
        return;
      }
      const fsPath = vscode.window.activeTextEditor?.document?.uri?.fsPath;
      if (!fsPath) {
        vscode.window.showWarningMessage("Open a file first to copy its AI Blame Handoff Pack.");
        return;
      }
      const events = store.getFileBlame(fsPath);
      if (events.length === 0) {
        vscode.window.showInformationMessage("No indexed AI edits found for the active file.");
        return;
      }
      const { markdown, redactedCount } = buildFileHandoff(fsPath, events);
      await vscode.env.clipboard.writeText(markdown);
      vscode.window.showInformationMessage(
        `Handoff Pack copied (${redactedCount} common secret pattern(s) redacted — review before sharing).`
      );
    }),
    vscode.commands.registerCommand("patchtrail.activateLicense", async () => {
      const key = await vscode.window.showInputBox({
        prompt: "Enter your PatchTrail Pro license key",
        placeHolder: "creem_lic_...",
        password: true,
        ignoreFocusOut: true,
      });
      if (!key) return;
      try {
        const licenseStatus = await licenseClient.activate(key);
        refreshViews();
        vscode.window.showInformationMessage(`PatchTrail Pro activated (${licenseStatus.maskedKey}).`);
      } catch (err) {
        vscode.window.showErrorMessage(
          `Activation failed: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }),
    vscode.commands.registerCommand("patchtrail.deactivateLicense", async () => {
      try {
        const released = await licenseClient.deactivate();
        refreshViews();
        vscode.window.showInformationMessage(
          released
            ? "Current device deactivated. Reverted to Free tier."
            : "No device activation is stored."
        );
      } catch (err) {
        vscode.window.showErrorMessage(
          `Deactivation failed: ${err instanceof Error ? err.message : String(err)} ` +
          "Your saved license was kept. Retry from License Status & Upgrade."
        );
      }
    }),
    vscode.commands.registerCommand("patchtrail.manageLicense", async () => {
      const licenseStatus = licenseClient.status;
      const choices: vscode.QuickPickItem[] = [];
      if (licenseStatus.maskedKey) {
        choices.push(
          { label: "Status", description: `${licenseStatus.reason} (${licenseStatus.maskedKey})` },
          { label: "Revalidate License", description: "Check status online now" },
          { label: "Deactivate Device", description: "Free up this activation slot" }
        );
      }
      if (!licenseStatus.isPro) {
        choices.push(
          { label: "Activate License Key", description: "Unlock file handoff packs and token stats" },
          { label: "Buy Pro (One-Time)", description: "Open external checkout page" }
        );
      }
      const pick = await vscode.window.showQuickPick(
        choices,
        { placeHolder: licenseStatus.reason }
      );
      if (!pick) return;
      if (pick.label === "Activate License Key") {
        await vscode.commands.executeCommand("patchtrail.activateLicense");
      } else if (pick.label === "Revalidate License") {
        try {
          const updated = await licenseClient.getStatus(true);
          refreshViews();
          vscode.window.showInformationMessage(updated.reason);
        } catch (err) {
          vscode.window.showErrorMessage(
            `Revalidation failed: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      } else if (pick.label === "Deactivate Device") {
        await vscode.commands.executeCommand("patchtrail.deactivateLicense");
      } else if (pick.label === "Buy Pro (One-Time)") {
        const url = licenseClient.getCheckoutUrl();
        if (url) await vscode.env.openExternal(vscode.Uri.parse(url));
        else vscode.window.showInformationMessage("Set patchtrail.checkoutUrl in Settings.");
      }
    })
  );

  // Refresh a saved license in the background without delaying local history.
  if (licenseClient.status.maskedKey) {
    void licenseClient.getStatus(true).then(refreshViews, () => {
      // Keep using the cached entitlement if SecretStorage is unavailable.
    });
  }
}

export function deactivate(): void {
  // Zero background daemons or telemetry to tear down.
}
