import * as crypto from "crypto";
import * as path from "path";
import * as vscode from "vscode";

import * as registry from "./core/registry";
import * as git from "./core/git";
import { getColorForWorkspace, saveColorForWorkspace } from "./core/colorManager";
import { getNicknameForWorkspace } from "./core/nicknameManager";
import { startFocusServer, FocusServer } from "./core/focusServer";
import { applyWorkspaceColor, clearWorkspaceColor } from "./utils/applyColors";
import { debounce } from "./utils/debounce";
import { ensureGitFilterConfigured, isGitBusy } from "./utils/gitFilter";
import { showSwitcher } from "./switcher/switcherPanel";
import { showColorPicker } from "./colorPicker/colorPickerPanel";
import {
  initStatusBarTabs,
  teardownStatusBarTabs,
  refreshStatusBarTabs,
} from "./statusBar/statusBarTabs";
import { SidebarViewProvider } from "./sidebar/sidebarView";
import { createWorkspace, runPendingCommand } from "./core/workspaceCreator";
import { startUpdateChecker } from "./utils/updateChecker";

// ─── Module-level state (lifetime = one activation) ──────────────────────────

let self: registry.InstanceEntry | null = null;
let heartbeat: ReturnType<typeof setInterval> | null = null;
let focusSrv: FocusServer | null = null;

// ─── Activate ────────────────────────────────────────────────────────────────

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  // ── Workspace identity ────────────────────────────────────────────────────
  const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
  const workspacePath   = workspaceFolder?.uri.fsPath ?? "";
  const repoName        = workspacePath ? path.basename(workspacePath) : "untitled";

  // ── Instance ID (unique per window session, not persisted) ───────────────
  const instanceId = crypto.randomUUID();

  // ── Git branch ────────────────────────────────────────────────────────────
  let branch = workspacePath ? await git.getBranch(workspacePath) : "";

  // ── Saved color ───────────────────────────────────────────────────────────
  let color = workspacePath
    ? getColorForWorkspace(context, workspacePath) ?? ""
    : "";

  // ── Saved nickname ────────────────────────────────────────────────────────
  let nickname = workspacePath
    ? getNicknameForWorkspace(context, workspacePath) ?? ""
    : "";

  // ── Keep the colors out of git's way ──────────────────────────────────────
  if (workspacePath) {
    const syncGit = (): void => {
      const hideColors = vscode.workspace
        .getConfiguration("workspacehop")
        .get<boolean>("manageGitSkipWorktree", true);
      ensureGitFilterConfigured(workspacePath, context.extensionPath, hideColors).catch(() => {});
    };
    const syncGitSoon = debounce(syncGit, 300);

    // Git has to be told about every write to settings.json, whoever made it,
    // or it reports the file as modified and blocks checkout and stash.
    const settingsWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(workspacePath, ".vscode/settings.json")
    );
    settingsWatcher.onDidChange(syncGitSoon);
    settingsWatcher.onDidCreate(syncGitSoon);

    // The colors disappear when git checks out another version of the file, and
    // when VSCode's own settings reload races with activation. Put them back,
    // but not while git is still working: that could break its next step.
    // Reads the saved color, because `color` lags behind changes made elsewhere.
    const restoreColor = debounce(async () => {
      const saved = getColorForWorkspace(context, workspacePath);
      const current = vscode.workspace.getConfiguration()
        .inspect<Record<string, string>>("workbench.colorCustomizations")
        ?.workspaceValue ?? {};
      if (!saved || current["titleBar.activeBackground"]) { return; }
      if (isGitBusy(workspacePath)) {
        restoreColor();
        return;
      }
      await applyWorkspaceColor(saved, true).catch(() => {});
    }, 500);

    context.subscriptions.push(
      settingsWatcher,
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration("workbench.colorCustomizations")) { restoreColor(); }
      })
    );

    if (color) {
      // forceApply — ensures color re-lands after settings reload.
      // Non-fatal: might fail if workspace settings aren't writable.
      await applyWorkspaceColor(color, true).catch(() => {});
    }
    syncGit();
  }

  // ── Post-create command (set by another window via pending-commands.json) ──
  if (workspacePath) {
    runPendingCommand(workspacePath);
  }

  // ── Focus HTTP server ─────────────────────────────────────────────────────
  focusSrv = await startFocusServer(workspacePath);

  // ── Registry entry ────────────────────────────────────────────────────────
  self = {
    id: instanceId,
    port: focusSrv?.port ?? 0,
    workspacePath,
    repoName,
    branch,
    color,
    nickname,
    createdAt: Date.now(),
    lastActive: Date.now(),
    pid: process.pid,
  };
  await registry.upsertSelf(self);

  // ── Heartbeat — keeps lastActive fresh and proves this PID is alive ───────
  heartbeat = setInterval(async () => {
    if (self) {
      self.lastActive = Date.now();
      // Re-read nickname each tick so edits made from another window's switcher
      // are picked up rather than being overwritten by stale in-memory state.
      if (workspacePath) {
        self.nickname = getNicknameForWorkspace(context, workspacePath) ?? "";

        // Detect cross-window color changes (e.g. set from another window's switcher)
        const latestColor = getColorForWorkspace(context, workspacePath) ?? "";
        if (latestColor !== color) {
          color = latestColor;
          self.color = color;
          if (color) {
            await applyWorkspaceColor(color).catch(() => {});
          } else {
            await clearWorkspaceColor().catch(() => {});
          }
        }
      }
      await registry.upsertSelf(self).catch(() => { /* non-fatal */ });
    }
  }, 2000);

  // ── Status-bar tab row ────────────────────────────────────────────────────
  initStatusBarTabs(context, instanceId);

  // ── Sidebar view ──────────────────────────────────────────────────────────
  const sidebarProvider = new SidebarViewProvider(context, instanceId, workspacePath);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider("workspacehop.sidebarView", sidebarProvider)
  );

  // ── Git HEAD watcher ──────────────────────────────────────────────────────
  if (workspacePath) {
    const watcher = git.watchBranch(workspacePath, async (newBranch) => {
      branch = newBranch;
      if (self) {
        self.branch = branch;
        await registry.upsertSelf(self).catch(() => { /* non-fatal */ });
      }
      refreshStatusBarTabs();
    });
    context.subscriptions.push(watcher);
  }

  // ── Commands ──────────────────────────────────────────────────────────────
  context.subscriptions.push(
    vscode.commands.registerCommand("workspacehop.openSwitcher", () =>
      showSwitcher(context, instanceId)
    ),

    vscode.commands.registerCommand("workspacehop.createWorkspace", () =>
      createWorkspace(context, workspacePath)
    ),

    vscode.commands.registerCommand("workspacehop.setColor", () => {
      if (!workspacePath) {
        vscode.window.showInformationMessage(
          "WorkspaceHop: Open a workspace folder to set a workspace color."
        );
        return;
      }
      showColorPicker(color || undefined, nickname || repoName, async (newColor) => {
        color = newColor;
        await saveColorForWorkspace(context, workspacePath, newColor);
        if (newColor) {
          await applyWorkspaceColor(newColor).catch(() => {});
        } else {
          await clearWorkspaceColor().catch(() => {});
        }
        if (self) {
          self.color = color;
          await registry.upsertSelf(self).catch(() => { /* non-fatal */ });
        }
        refreshStatusBarTabs();
      });
    })
  );

  // ── Update checker ────────────────────────────────────────────────────────
  startUpdateChecker(context);

  // ── Custom title bar hint ─────────────────────────────────────────────────
  promptForCustomTitleBar();
}

// ─── Deactivate ──────────────────────────────────────────────────────────────

export async function deactivate(): Promise<void> {
  teardownStatusBarTabs();

  if (heartbeat !== null) {
    clearInterval(heartbeat);
    heartbeat = null;
  }
  if (self) {
    await registry.removeSelf(self.id).catch(() => { /* non-fatal */ });
    self = null;
  }
  if (focusSrv) {
    focusSrv.stop();
    focusSrv = null;
  }
  // Tab StatusBarItems and git watcher are cleaned up via context.subscriptions
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function promptForCustomTitleBar(): void {
  const config = vscode.workspace.getConfiguration("window");
  if (config.get<string>("titleBarStyle") === "custom") {
    return; // Already set — nothing to do
  }

  vscode.window
    .showInformationMessage(
      "WorkspaceHop: Enable the custom title bar so workspace colors appear in the title area.",
      "Enable"
    )
    .then((choice) => {
      if (choice === "Enable") {
        config.update("titleBarStyle", "custom", vscode.ConfigurationTarget.Global);
      }
    });
}
