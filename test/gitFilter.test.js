// Runs the compiled git integration against real repositories.
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const cp = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { promisify } = require("node:util");
const jsonc = require("jsonc-parser");

const { ensureGitFilterConfigured } = require("../out/utils/gitFilter.js");

const EXT = path.join(__dirname, "..");
const SCRIPT = path.join(EXT, "out", "utils", "workspacehop-clean-filter.py");
const FILE = ".vscode/settings.json";
const COLORS = {
  "titleBar.activeBackground": "#7C3AED",
  "activityBar.background": "#7C3AED",
  "statusBar.background": "#1a1a1a",
  "statusBarItem.warningBackground": "#7C3AED",
};
const execFile = promisify(cp.execFile);

/** Formats a committed settings.json can have. `N` differs between branches. */
const FORMATS = {
  "2 spaces": '{\n  "a": N,\n  "b": true\n}\n',
  "4 spaces": '{\n    "a": N\n}\n',
  "tabs": '{\n\t"a": N\n}\n',
  "no trailing newline": '{\n  "a": N\n}',
  "one-line arrays and objects": '{\n  "editor.rulers": [80, 120],\n  "files.exclude": { "**/x": true },\n  "a": N\n}\n',
  "minified": '{"a":N,"b":[1,2]}\n',
  "CRLF": '{\r\n  "a": N\r\n}\r\n',
  "BOM": '\ufeff{\n  "a": N\n}\n',
  "non-ASCII and escapes": '{\n  "é": "ü \\u00e9 \\"q\\" // no",\n  "a": N\n}\n',
  "comments": '{\n  // why\n  "a": N, // trailing\n  /* block */\n  "b": 1 // last\n}\n',
  "trailing comma": '{\n  "a": N,\n}\n',
  "user's own colors": '{\n  "workbench.colorCustomizations": {\n    "editor.background": "#000"\n  },\n  "a": N\n}\n',
  "committed WorkspaceHop colors": '{\n  "workbench.colorCustomizations": {\n    "titleBar.activeBackground": "#111111",\n    "editor.background": "#000"\n  },\n  "a": N\n}\n',
  "empty color object": '{\n  "a": N,\n  "workbench.colorCustomizations": {}\n}\n',
};

async function repo(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wshop-"));
  const file = path.join(dir, FILE);
  const git = async (...args) => (await execFile("git", args, { cwd: dir })).stdout;
  await git("init", "-q", "-b", "main");
  for (const [k, v] of [["user.email", "t@t"], ["user.name", "t"], ["core.autocrlf", "false"]]) {
    await git("config", k, v);
  }
  fs.mkdirSync(path.join(dir, ".vscode"));
  fs.writeFileSync(path.join(dir, "code.txt"), "1\n");
  if (content) { fs.writeFileSync(file, content.replace("N", "1")); }
  await git("add", "-A");
  await git("commit", "-qm", "one");
  if (content) {
    await git("checkout", "-qb", "other");
    fs.writeFileSync(file, content.replace("N", "2"));
    await git("commit", "-qam", "two");
    await git("checkout", "-q", "main");
  }
  return {
    dir, file, git,
    read: () => fs.readFileSync(file, "utf8"),
    sync: (hide = true) => ensureGitFilterConfigured(dir, EXT, hide),
    status: () => git("status", "--porcelain"),
  };
}

/** Writes the colors the way VS Code's config.update() does. VS Code detects the
 *  file's indentation; the default here is wrong for most formats on purpose,
 *  since the writer then also disturbs the spacing of neighbouring lines. */
function paint(file, tabSize = 4) {
  let text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "{}";
  const bom = text.startsWith("\ufeff") ? "\ufeff" : "";
  text = text.slice(bom.length);
  const key = "workbench.colorCustomizations";
  const current = (jsonc.parse(text) ?? {})[key] ?? {};
  const edits = jsonc.modify(text, [key], { ...current, ...COLORS }, {
    formattingOptions: { insertSpaces: true, tabSize, eol: text.includes("\r\n") ? "\r\n" : "\n" },
  });
  fs.writeFileSync(file, bom + jsonc.applyEdits(text, edits));
}

const filter = (input) => cp.execFileSync("python3", [SCRIPT, "none"], { input, cwd: os.tmpdir(), encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] });

describe("with colors set, git behaves as if they were not there", { concurrency: true }, () => {
  for (const [name, content] of Object.entries(FORMATS)) {
    it(name, async () => {
      const r = await repo(content);
      paint(r.file);
      await r.sync();
      assert.equal(await r.status(), "", "status is clean");

      // Checkout across branches that both change the file, there and back.
      await r.git("checkout", "-q", "other");
      paint(r.file);
      await r.sync();
      assert.equal(await r.status(), "", "status is clean on the other branch");
      await r.git("checkout", "-q", "main");
      paint(r.file);
      await r.sync();

      // Stash and pop unrelated work.
      fs.writeFileSync(path.join(r.dir, "code.txt"), "2\n");
      await r.git("stash");
      await r.git("stash", "pop");
      assert.equal(await r.status(), " M code.txt\n");

      // Committing everything never picks up the colors.
      await r.git("commit", "-qam", "work");
      assert.equal(await r.git("show", "HEAD:" + FILE), content.replace("N", "1"));
    });
  }
});

describe("real edits", { concurrency: true }, () => {
  it("are visible, minimal, and committed without the colors", async () => {
    const r = await repo(FORMATS["one-line arrays and objects"]);
    paint(r.file, 2);
    await r.sync();
    fs.writeFileSync(r.file, r.read().replace('"a": 1', '"a": 42'));
    await r.sync();
    assert.equal(await r.status(), " M " + FILE + "\n");
    assert.equal(await r.git("diff", "--cached", "--name-only"), "", "nothing was staged for the user");
    await r.git("commit", "-qam", "edit");
    assert.equal(await r.git("show", "HEAD:" + FILE), FORMATS["one-line arrays and objects"].replace("N", "42"));
    await r.sync();
    assert.equal(await r.status(), "");
  });

  it("to a comment are visible too", async () => {
    const r = await repo(FORMATS.comments);
    paint(r.file);
    fs.writeFileSync(r.file, r.read().replace("// why", "// because"));
    await r.sync();
    assert.equal(await r.status(), " M " + FILE + "\n");
  });
});

describe("repositories set up by earlier versions", { concurrency: true }, () => {
  it("skip-worktree is cleared so checkout works again", async () => {
    const r = await repo(FORMATS["2 spaces"]);
    await r.git("update-index", "--skip-worktree", FILE);
    paint(r.file);
    await assert.rejects(r.git("checkout", "-q", "other"), /would be overwritten/);
    await r.sync();
    await r.git("checkout", "-q", "other");
  });

  it("intent-to-add is undone so stash works again", async () => {
    const r = await repo();
    fs.writeFileSync(path.join(r.dir, ".gitignore"), ".vscode/*\n!.vscode/settings.json\n");
    await r.git("add", ".gitignore");
    await r.git("commit", "-qm", "ignore");
    paint(r.file);
    await r.git("add", "--intent-to-add", FILE);
    await r.git("update-index", "--skip-worktree", FILE);
    fs.writeFileSync(path.join(r.dir, "code.txt"), "2\n");
    await assert.rejects(r.git("stash"));
    await r.sync();
    await r.git("stash");
    assert.ok(fs.existsSync(r.file));
  });

  it("the user's own intent-to-add is left alone", async () => {
    const r = await repo();
    paint(r.file);
    await r.git("add", "--intent-to-add", FILE);
    await r.sync();
    assert.equal((await r.git("ls-files", "--", FILE)).trim(), FILE);
  });
});

describe("setup", { concurrency: true }, () => {
  it("hides an untracked settings file", async () => {
    const r = await repo();
    paint(r.file);
    assert.notEqual(await r.status(), "");
    await r.sync();
    assert.equal(await r.status(), "");
  });

  it("works in a linked worktree", async () => {
    const r = await repo(FORMATS["2 spaces"]);
    const tree = r.dir + "-tree";
    await r.git("worktree", "add", "-q", "-b", "wt", tree);
    paint(path.join(tree, FILE));
    await ensureGitFilterConfigured(tree, EXT, true);
    assert.equal((await execFile("git", ["status", "--porcelain"], { cwd: tree })).stdout, "");
    await execFile("git", ["checkout", "-q", "--detach", "other"], { cwd: tree });
  });

  it("turning the setting off shows the colors as a real diff, and on hides them", async () => {
    const r = await repo(FORMATS["2 spaces"]);
    paint(r.file);
    await r.sync();
    await r.sync(false);
    assert.equal(await r.status(), " M " + FILE + "\n");
    assert.match(await r.git("diff"), /\+.*titleBar\.activeBackground/);
    await r.sync(true);
    assert.equal(await r.status(), "");
  });
});

describe("filter output", () => {
  const cc = "workbench.colorCustomizations";
  const m = '"titleBar.activeBackground": "#1"';
  const n = '"activityBar.background": "#2"';
  for (const [name, input, expected] of [
    ["no managed keys: untouched", '{"a":[1,2],\t"' + cc + '": { }}', null],
    ["invalid JSON: untouched", '{ "' + cc + '": { ' + m + " ", null],
    ["conflict markers: untouched", "<<<<<<< HEAD\n{ " + m + " }\n=======\n", null],
    ["empty: untouched", "", null],
    ["first property", `{\n  "${cc}": { ${m} },\n  "a": 1\n}`, '{\n  "a": 1\n}'],
    ["middle property", `{\n  "a": 1,\n  "${cc}": { ${m} },\n  "b": 2\n}`, '{\n  "a": 1,\n  "b": 2\n}'],
    ["adjacent keys, first", `{ "${cc}": { ${m}, ${n}, "x": "#3" } }`, `{ "${cc}": { "x": "#3" } }`],
    ["adjacent keys, last", `{ "${cc}": { "x": "#3", ${m}, ${n} } }`, `{ "${cc}": { "x": "#3" } }`],
    ["keys on both sides", `{ "${cc}": { ${m}, "x": "#3", ${n} } }`, `{ "${cc}": { "x": "#3" } }`],
    ["comment before, more after", `{\n  "a": 1, // c\n  "${cc}": { ${m} },\n  "b": 2\n}`, '{\n  "a": 1, // c\n  "b": 2\n}'],
    ["comment before, last", `{\n  "a": 1, // c\n  "${cc}": { ${m} }\n}`, '{\n  "a": 1 // c\n}'],
    ["managed name elsewhere is kept", `{ "x": { ${m} }, "${cc}": { ${n} } }`, `{ "x": { ${m} } }`],
  ]) {
    it(name, () => assert.equal(filter(input), expected ?? input));
  }
});
