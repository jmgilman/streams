import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { appendFile, chmod, mkdir, mkdtemp, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DiffFileRow, parseUnifiedDiff } from "../../shared/diff";
import { composeWorkspace, detectProjectLayout } from "../compose";
import { runGit } from "../git";
import { repoDiff, resolveRepoTargets, workspaceRepoStates } from "../repos";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function git(cwd: string, ...args: string[]): Promise<string> {
  const res = await runGit(cwd, ["-c", "user.email=test@local", "-c", "user.name=Tester", ...args]);
  assert.equal(res.exitCode, 0, `git ${args.join(" ")}: ${res.stderr}`);
  return res.stdout;
}

async function makeRepo(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await git(dir, "init", "-q");
  await writeFile(join(dir, "README.md"), "# repo\n\nline two\n", "utf8");
  await writeFile(join(dir, "old.txt"), "old\n", "utf8");
  await git(dir, "add", ".");
  await git(dir, "commit", "-qm", "init");
}

/** A composed workspace over two repos, with committed, uncommitted, deleted and new files in one. */
async function makeWorkedWorkspace(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "streams-repos-")));
  tempDirs.push(root);
  const project = join(root, "project");
  await makeRepo(join(project, "api"));
  await makeRepo(join(project, "web"));
  const dest = join(root, "ws", "one");
  await composeWorkspace({ layout: await detectProjectLayout(project), dest, id: "one", fetch: false });

  const api = join(dest, "api");
  await git(api, "switch", "-qc", "feat/x");
  await appendFile(join(api, "README.md"), "committed\n", "utf8");
  await git(api, "commit", "-qam", "work");
  await appendFile(join(api, "README.md"), "uncommitted\n", "utf8");
  await git(api, "rm", "-q", "old.txt");
  await writeFile(join(api, "new.txt"), "one\ntwo\n", "utf8");
  return dest;
}

describe("multi-repo workspace status", () => {
  test("reports each repository's branch and its work since the starting commit", async () => {
    const dest = await makeWorkedWorkspace();
    const targets = await resolveRepoTargets(dest);
    assert.equal(targets.composed, true);
    const [api, web] = await workspaceRepoStates(targets);

    assert.equal(api.branch, "feat/x");
    assert.equal(api.ahead, 1);
    assert.equal(api.uncommitted, 3);
    assert.deepEqual(
      api.files.map((f) => [f.path, f.status, f.additions, f.deletions]),
      [
        ["new.txt", "?", 2, 0],
        ["old.txt", "D", 0, 1],
        ["README.md", "M", 2, 0],
      ],
    );
    assert.deepEqual([api.additions, api.deletions], [4, 1]);

    assert.equal(web.branch, null);
    assert.deepEqual([web.ahead, web.files.length], [0, 0]);
  });

  test("the diff covers committed, uncommitted and untracked work and matches the status totals", async () => {
    const dest = await makeWorkedWorkspace();
    const targets = await resolveRepoTargets(dest);
    const api = targets.repos.find((t) => t.rel === "api")!;

    const whole = parseUnifiedDiff((await repoDiff(api)).diff);
    const files = whole.filter((row): row is DiffFileRow => row.kind === "file");
    assert.deepEqual(
      files.map((f) => [f.path, f.status, f.additions, f.deletions]),
      [
        ["README.md", "modified", 2, 0],
        ["old.txt", "deleted", 0, 1],
        ["new.txt", "added", 2, 0],
      ],
    );

    const single = parseUnifiedDiff((await repoDiff(api, "new.txt")).diff);
    assert.deepEqual(
      single.filter((row) => row.kind === "add").map((row) => row.kind === "add" && [row.newNo, row.text]),
      [
        [1, "one"],
        [2, "two"],
      ],
    );
    await assert.rejects(repoDiff(api, "../web/README.md"), /invalid path/);
  });

  test("the diff can be narrowed to committed or to uncommitted work", async () => {
    const dest = await makeWorkedWorkspace();
    const api = (await resolveRepoTargets(dest)).repos.find((t) => t.rel === "api")!;
    const added = async (scope: "committed" | "uncommitted") =>
      parseUnifiedDiff((await repoDiff(api, undefined, scope)).diff)
        .filter((row) => row.kind === "add")
        .map((row) => row.kind === "add" && `${row.path}:${row.text}`);

    assert.deepEqual(await added("committed"), ["README.md:committed"]);
    assert.deepEqual(await added("uncommitted"), ["README.md:uncommitted", "new.txt:one", "new.txt:two"]);
  });

  test("a rewrite that keeps every count still changes the fingerprint", async () => {
    const dest = await makeWorkedWorkspace();
    const targets = await resolveRepoTargets(dest);
    const before = (await workspaceRepoStates(targets))[0];

    const file = join(dest, "api", "new.txt");
    await writeFile(file, "ONE\nTWO\n", "utf8");
    const later = new Date(Date.now() + 60_000);
    await utimes(file, later, later);
    const after = (await workspaceRepoStates(targets))[0];

    assert.deepEqual([after.additions, after.deletions], [before.additions, before.deletions]);
    assert.notEqual(after.fingerprint, before.fingerprint);
  });

  test("new folders list every file, and both halves of a rename count as uncommitted", async () => {
    const dest = await makeWorkedWorkspace();
    const web = join(dest, "web");
    await mkdir(join(web, "pkg"));
    await writeFile(join(web, "pkg", "a.txt"), "a\n", "utf8");
    await writeFile(join(web, "pkg", "b.txt"), "b\n", "utf8");
    await git(web, "mv", "old.txt", "renamed.txt");

    const state = (await workspaceRepoStates(await resolveRepoTargets(dest)))[1];
    assert.deepEqual(
      state.files.map((f) => [f.path, f.status, f.uncommitted]),
      [
        ["old.txt", "D", true],
        ["pkg/a.txt", "?", true],
        ["pkg/b.txt", "?", true],
        ["renamed.txt", "A", true],
      ],
    );
    assert.equal(state.uncommitted, 4);
  });

  test("a directory with several repos but no manifest is compared against the remote", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "streams-repos-")));
    tempDirs.push(root);
    await makeRepo(join(root, "api"));
    await makeRepo(join(root, "web"));
    await appendFile(join(root, "web", "README.md"), "edit\n", "utf8");

    const targets = await resolveRepoTargets(root);
    assert.equal(targets.composed, false);
    const states = await workspaceRepoStates(targets);
    assert.deepEqual(states.map((s) => [s.rel, s.files.length, s.additions]), [
      ["api", 0, 0],
      ["web", 1, 1],
    ]);
    assert.deepEqual((await resolveRepoTargets(join(root, "api"))).repos, []);
  });
});

describe("unified diff parsing", () => {
  test("a permission change shows as a mode change with no lines", async () => {
    const dest = await makeWorkedWorkspace();
    await chmod(join(dest, "web", "README.md"), 0o755);
    const web = (await resolveRepoTargets(dest)).repos.find((t) => t.rel === "web")!;
    const rows = parseUnifiedDiff((await repoDiff(web)).diff);
    assert.deepEqual(
      rows.map((row) => row.kind === "file" && [row.path, row.mode]),
      [["README.md", "644 → 755"]],
    );
  });

  test("numbers lines per side and keeps content that looks like a header", () => {
    const rows = parseUnifiedDiff(
      [
        "diff --git a/notes.md b/notes.md",
        "index 111..222 100644",
        "--- a/notes.md",
        "+++ b/notes.md",
        "@@ -10,3 +10,3 @@ heading",
        " keep",
        "--- a/not-a-header",
        "+++ b/not-a-header",
        " tail",
      ].join("\n"),
    );
    assert.deepEqual(
      rows.map((row) => (row.kind === "file" ? [row.kind, row.path, row.additions, row.deletions] : row.kind === "hunk" ? [row.kind] : [row.kind, row.oldNo, row.newNo, row.text])),
      [
        ["file", "notes.md", 1, 1],
        ["hunk"],
        ["ctx", 10, 10, "keep"],
        ["del", 11, null, "-- a/not-a-header"],
        ["add", null, 11, "++ b/not-a-header"],
        ["ctx", 12, 12, "tail"],
      ],
    );
  });
});
