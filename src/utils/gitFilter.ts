import * as cp from "child_process";
import * as fs from "fs";
import * as path from "path";

const FILTER_NAME = "workspacehop";
const SETTINGS_FILE = ".vscode/settings.json";
const ATTRIBUTES_ENTRY = `.vscode/settings.json filter=${FILTER_NAME}`;
const ATTRIBUTES_COMMENT = "# WorkspaceHop — strip per-window color identity before staging";
const EXCLUDE_ENTRY = ".vscode/settings.json";
const EXCLUDE_COMMENT = "# WorkspaceHop — hide per-window color file from git status";

// Git operations are queued so our own calls never compete for .git/index.lock.
let queue: Promise<unknown> = Promise.resolve();

/**
 * Configures machine-local git settings so WorkspaceHop's color keys in
 * `.vscode/settings.json` neither show up in git nor get in its way.
 *
 * Tracked file: a clean filter strips the managed keys whenever git reads the
 * file, and `syncIndex` records the file's new size in the index. Both are
 * needed. Git compares sizes before it runs any filter, so without the second
 * step the file shows as modified with an empty diff, and checkout, stash and
 * rebase refuse to run.
 *
 * Untracked file: hidden through `.git/info/exclude`.
 *
 * `skip-worktree` is deliberately NOT used when the filter works. It hides the
 * file from `git status`, but git also stops checking its content, so every
 * checkout or stash that touches the file fails with "local changes would be
 * overwritten". Earlier versions set it; it is cleared here. It remains only
 * as a fallback for machines without python3, where the filter cannot run.
 *
 * With `hideColors` off, all of this is removed and the colors are ordinary,
 * visible changes.
 *
 * All changes are machine-local (.git/config, .git/index, .git/info) — never
 * committed or shared. Idempotent and non-fatal: silently no-ops if git is
 * unavailable, the workspace is not a git repo, or any operation fails.
 */
export function ensureGitFilterConfigured(
  workspacePath: string,
  extensionPath: string,
  hideColors: boolean
): Promise<void> {
  const run = queue.then(() => configure(workspacePath, extensionPath, hideColors));
  queue = run.catch(() => { /* keep the queue usable */ });
  return run;
}

/** True while git is in the middle of an operation that rewrites the working
 *  tree. Writing to settings.json then could make its next step fail. */
export function isGitBusy(workspacePath: string): boolean {
  const found = findGitDir(workspacePath);
  return !!found && ["index.lock", "rebase-merge", "rebase-apply", "sequencer"]
    .some(name => fs.existsSync(path.join(found.gitDir, name)));
}

async function configure(
  workspacePath: string,
  extensionPath: string,
  hideColors: boolean
): Promise<void> {
  const found = findGitDir(workspacePath);
  if (!found) { return; }
  if (!await succeeds("git", ["--version"])) { return; }

  const { gitDir, repoRoot } = found;
  const infoDir = path.join(commonDir(gitDir), "info");

  await removeIntentToAdd(repoRoot);

  if (!hideColors) {
    await git(repoRoot, ["update-index", "--no-skip-worktree", SETTINGS_FILE]);
    removeEntry(path.join(infoDir, "exclude"), EXCLUDE_ENTRY, EXCLUDE_COMMENT);
    if (removeEntry(path.join(infoDir, "attributes"), ATTRIBUTES_ENTRY, ATTRIBUTES_COMMENT)) {
      await git(repoRoot, ["config", "--local", "--remove-section", `filter.${FILTER_NAME}`]);
      // The index still describes the filtered file as unchanged. A new mtime
      // makes git read it again, so the colors show up as a real diff.
      touch(path.join(repoRoot, SETTINGS_FILE));
    }
    return;
  }

  const scriptPath = path.join(extensionPath, "out", "utils", "workspacehop-clean-filter.py");
  const filterWorks = fs.existsSync(scriptPath) && await succeeds("python3", ["-c", ""]);
  if (filterWorks) {
    // Forward slashes: git passes the command to sh, even on Windows.
    // `%` is git's placeholder character, so a literal one is doubled.
    const script = scriptPath.replace(/\\/g, "/").replace(/%/g, "%%");
    for (const [key, value] of [
      ["clean", `python3 "${script}" %f`],
      ["smudge", "cat"],
      ["required", "false"],
    ]) {
      await git(repoRoot, ["config", "--local", `filter.${FILTER_NAME}.${key}`, value]);
    }
    addEntry(path.join(infoDir, "attributes"), ATTRIBUTES_ENTRY, ATTRIBUTES_COMMENT);
  }

  if (await git(repoRoot, ["ls-files", "--", SETTINGS_FILE])) {
    await git(repoRoot, ["update-index", filterWorks ? "--no-skip-worktree" : "--skip-worktree", SETTINGS_FILE]);
    if (filterWorks) { await syncIndex(repoRoot); }
  } else {
    addEntry(path.join(infoDir, "exclude"), EXCLUDE_ENTRY, EXCLUDE_COMMENT);
  }
}

/**
 * Records the current size and mtime of settings.json in the index when its
 * filtered content is what the index already holds. Nothing gets staged: if
 * the user has a real edit in the file, the hashes differ and it is left alone.
 */
async function syncIndex(repoRoot: string): Promise<void> {
  if (await succeeds("git", ["diff-files", "--quiet", "--", SETTINGS_FILE], repoRoot)) { return; }

  const staged = (await git(repoRoot, ["ls-files", "-s", "--", SETTINGS_FILE]))
    ?.match(/^\d+ ([0-9a-f]+) 0\t[^\n]*$/); // no match while the file is in conflict
  if (!staged) { return; }
  const current = await git(repoRoot, ["hash-object", "--", SETTINGS_FILE]);
  if (current === staged[1]) {
    await git(repoRoot, ["update-index", "--", SETTINGS_FILE]);
  }
}

/** Earlier versions registered untracked settings files with
 *  `git add --intent-to-add` plus skip-worktree, which makes `git stash` fail.
 *  Undo that pair only: a plain intent-to-add is the user's own. */
async function removeIntentToAdd(repoRoot: string): Promise<void> {
  const entry = await git(repoRoot, ["ls-files", "--debug", "--", SETTINGS_FILE]);
  const flags = parseInt(entry?.match(/flags: ([0-9a-f]+)/)?.[1] ?? "0", 16);
  const INTENT_TO_ADD = 0x20000000;
  const SKIP_WORKTREE = 0x40000000;
  if ((flags & INTENT_TO_ADD) && (flags & SKIP_WORKTREE)) {
    await git(repoRoot, ["update-index", "--force-remove", "--", SETTINGS_FILE]);
  }
}

// ─── .git/info files ─────────────────────────────────────────────────────────

function addEntry(file: string, entry: string, comment: string): void {
  const existing = readText(file);
  if (existing.split(/\r?\n/).some(l => l.trim() === entry)) { return; }

  const separator = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${separator}\n${comment}\n${entry}\n`, "utf8");
  } catch { /* non-fatal — filesystem may be read-only */ }
}

/** Returns true if the entry was there and has been removed. */
function removeEntry(file: string, entry: string, comment: string): boolean {
  const lines = readText(file).split(/\r?\n/);
  if (!lines.some(l => l.trim() === entry)) { return false; }
  try {
    fs.writeFileSync(file, lines.filter(l => l.trim() !== entry && l.trim() !== comment).join("\n"), "utf8");
    return true;
  } catch {
    return false;
  }
}

function readText(file: string): string {
  try { return fs.readFileSync(file, "utf8"); } catch { return ""; }
}

function touch(file: string): void {
  const now = new Date();
  try { fs.utimesSync(file, now, now); } catch { /* file may not exist */ }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Runs git and returns its trimmed output, or undefined if it failed.
 *  Uses execFile (not exec) so arguments never pass through a shell. */
function git(cwd: string, args: string[]): Promise<string | undefined> {
  return new Promise(resolve => {
    cp.execFile("git", args, { cwd, timeout: 5000 }, (err, stdout) => resolve(err ? undefined : stdout.trim()));
  });
}

function succeeds(command: string, args: string[], cwd?: string): Promise<boolean> {
  return new Promise(resolve => {
    cp.execFile(command, args, { cwd, timeout: 5000 }, (err) => resolve(!err));
  });
}

/** In a worktree, git reads info/attributes and info/exclude from the main
 *  repository's .git directory, which the `commondir` file points to. */
function commonDir(gitDir: string): string {
  const pointer = readText(path.join(gitDir, "commondir")).trim();
  return pointer ? path.resolve(gitDir, pointer) : gitDir;
}

/** Walks up from startPath to find the `.git` directory.
 *  Handles both standard repos (.git is a directory) and worktrees
 *  (.git is a file containing "gitdir: <path>").
 *
 *  Returns both the resolved gitDir (where the index and the state of a
 *  running operation live) and repoRoot (the working-tree root — the directory
 *  that actually contains .vscode/settings.json). For worktrees these differ: gitDir points into
 *  the main repo's .git/worktrees/<name> while repoRoot is the worktree
 *  checkout directory. */
function findGitDir(startPath: string): { gitDir: string; repoRoot: string } | null {
  let dir = startPath;
  while (true) {
    const candidate = path.join(dir, ".git");
    try {
      const stat = fs.statSync(candidate);
      if (stat.isDirectory()) {
        return { gitDir: candidate, repoRoot: dir };
      }
      if (stat.isFile()) {
        // Worktree: .git is a file with "gitdir: /path/to/actual/git/dir"
        const content = fs.readFileSync(candidate, "utf8").trim();
        const match = content.match(/^gitdir:\s*(.+)$/);
        if (match) {
          const resolved = path.resolve(dir, match[1].trim());
          // repoRoot = the worktree checkout directory (where .git file lives),
          // not the resolved gitdir inside the main repo's .git/worktrees/
          return fs.existsSync(resolved) ? { gitDir: resolved, repoRoot: dir } : null;
        }
      }
    } catch {
      // Not found here — keep walking up
    }
    const parent = path.dirname(dir);
    if (parent === dir) { return null; }
    dir = parent;
  }
}
