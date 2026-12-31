import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { existsSync, lstatSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  composeWorkspace,
  composedStatus,
  decomposeWorkspace,
  detectProjectLayout,
  readManifest,
  syncComposedWorkspace,
} from "../compose";
import { runGit } from "../git";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function makeRoot(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "streams-compose-")));
  tempDirs.push(dir);
  return dir;
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const res = await runGit(cwd, ["-c", "user.email=test@local", "-c", "user.name=Tester", ...args]);
  assert.equal(res.exitCode, 0, `git ${args.join(" ")}: ${res.stderr}`);
  return res.stdout;
}

async function makeRepo(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await git(dir, "init", "-q");
  await writeFile(join(dir, "README.md"), "# repo\n", "utf8");
  await git(dir, "add", ".");
  await git(dir, "commit", "-qm", "init");
}

/** A plain folder holding two repos, one of them under a container directory, plus loose files. */
async function makePlainProject(): Promise<{ project: string; dest: string }> {
  const root = await makeRoot();
  const project = join(root, "project");
  await makeRepo(join(project, "api"));
  await makeRepo(join(project, "repos", "libs"));
  await git(join(project, "repos", "libs"), "worktree", "add", "-q", "--detach", join(project, "libs-pinned"), "HEAD");
  await writeFile(join(project, "AGENTS.md"), "instructions\n", "utf8");
  return { project, dest: join(root, "ws", "one") };
}

describe("composed workspaces", () => {
  test("mirrors a plain multi-repo folder as worktrees plus shared links", async () => {
    const { project, dest } = await makePlainProject();
    const layout = await detectProjectLayout(project);
    assert.equal(layout.rootIsRepo, false);
    assert.deepEqual(layout.repos.map((r) => r.rel).sort(), ["api", "libs-pinned", "repos/libs"]);

    const manifest = await composeWorkspace({ layout, dest, id: "one", fetch: false });

    assert.equal(await readFile(join(dest, "AGENTS.md"), "utf8"), "instructions\n");
    assert.equal(lstatSync(join(dest, "AGENTS.md")).isSymbolicLink(), true);
    assert.equal(await git(join(dest, "api"), "rev-parse", "HEAD"), await git(join(project, "api"), "rev-parse", "HEAD"));
    assert.equal(manifest.repos.find((r) => r.rel === "libs-pinned")?.pinned, true);

    // Work in the composed copy never touches the shared checkout.
    await appendFile(join(dest, "api", "README.md"), "change\n", "utf8");
    assert.equal(await git(join(project, "api"), "status", "--porcelain"), "");
    const status = await composedStatus(manifest);
    assert.equal(status.find((s) => s.rel === "api")?.dirty, 1);
  });

  test("teardown keeps uncommitted work and rescues detached commits", async () => {
    const { project, dest } = await makePlainProject();
    await composeWorkspace({ layout: await detectProjectLayout(project), dest, id: "one", fetch: false });
    await appendFile(join(dest, "api", "README.md"), "uncommitted\n", "utf8");
    await appendFile(join(dest, "repos", "libs", "README.md"), "committed\n", "utf8");
    await git(join(dest, "repos", "libs"), "commit", "-qam", "detached work");
    const detachedSha = await git(join(dest, "repos", "libs"), "rev-parse", "HEAD");

    const first = await decomposeWorkspace(dest);
    assert.deepEqual(first?.kept, [{ rel: "api", reason: "uncommitted changes" }]);
    assert.equal(first?.directoryRemoved, false);
    assert.equal(await readFile(join(dest, "api", "README.md"), "utf8"), "# repo\nuncommitted\n");
    assert.equal(await git(join(project, "repos", "libs"), "rev-parse", "refs/streams/kept/one"), detachedSha);

    await git(join(dest, "api"), "checkout", "-q", ".");
    const second = await decomposeWorkspace(dest);
    assert.equal(second?.directoryRemoved, true);
    assert.equal(existsSync(dest), false);
    assert.equal((await git(join(project, "api"), "worktree", "list")).split("\n").length, 1);
  });

  test("a refresh adds repositories cloned into the project folder later and leaves existing work alone", async () => {
    const { project, dest } = await makePlainProject();
    await mkdir(join(project, "tools"), { recursive: true });
    await writeFile(join(project, "tools", "run.sh"), "#!/bin/sh\n", "utf8");
    await composeWorkspace({ layout: await detectProjectLayout(project), dest, id: "one", fetch: false });
    assert.equal(lstatSync(join(dest, "tools")).isSymbolicLink(), true);
    await appendFile(join(dest, "api", "README.md"), "in progress\n", "utf8");

    await makeRepo(join(project, "web"));
    // A repository inside a folder that was linked whole when the workspace was made.
    await makeRepo(join(project, "tools", "cli"));
    await writeFile(join(project, ".env"), "TOKEN=1\n", "utf8");
    // The workspace already has something where a new repository would go.
    await makeRepo(join(project, "docs"));
    await mkdir(join(dest, "docs"));

    const report = await syncComposedWorkspace(dest, { fetch: false });

    assert.deepEqual(report?.added, ["tools/cli", "web"]);
    assert.deepEqual(report?.linked, [".env"]);
    assert.deepEqual(report?.skipped.map((s) => s.rel), ["docs"]);
    assert.equal(await git(join(dest, "web"), "rev-parse", "--show-toplevel"), join(dest, "web"));
    assert.equal(await git(join(dest, "tools", "cli"), "rev-parse", "--show-toplevel"), join(dest, "tools", "cli"));
    assert.equal(lstatSync(join(dest, "tools")).isSymbolicLink(), false);
    assert.equal(existsSync(join(project, "tools", "run.sh")), true);
    assert.equal(await readFile(join(dest, "api", "README.md"), "utf8"), "# repo\nin progress\n");
    const manifest = await readManifest(dest);
    assert.deepEqual(manifest?.repos.map((r) => r.rel), ["api", "libs-pinned", "repos/libs", "tools/cli", "web"]);
    assert.deepEqual(manifest?.links.sort(), [".env", "AGENTS.md"]);

    // Nothing new: a second refresh changes nothing, and teardown still removes every worktree.
    assert.deepEqual(await syncComposedWorkspace(dest, { fetch: false }), { added: [], linked: [], skipped: report!.skipped });
    await git(join(dest, "api"), "checkout", "-q", ".");
    await rm(join(dest, "docs"), { recursive: true });
    const torn = await decomposeWorkspace(dest);
    assert.equal(torn?.directoryRemoved, true);
    assert.equal((await git(join(project, "web"), "worktree", "list")).split("\n").length, 1);
  });

  test("a git root becomes the workspace root with nested repos inside it", async () => {
    const root = await makeRoot();
    const project = join(root, "meta");
    await makeRepo(project);
    await writeFile(join(project, ".gitignore"), "svc/\n.env\n", "utf8");
    await git(project, "add", ".");
    await git(project, "commit", "-qm", "ignore");
    await makeRepo(join(project, "svc"));
    await writeFile(join(project, ".env"), "TOKEN=1\n", "utf8");
    const dest = join(root, "ws", "meta-one");

    const layout = await detectProjectLayout(project);
    assert.equal(layout.rootIsRepo, true);
    await composeWorkspace({ layout, dest, id: "meta-one", fetch: false });

    assert.equal(await git(dest, "rev-parse", "--show-toplevel"), dest);
    assert.equal(await git(join(dest, "svc"), "rev-parse", "--show-toplevel"), join(dest, "svc"));
    assert.equal(await git(dest, "status", "--porcelain"), "");
    assert.equal(await readFile(join(dest, ".env"), "utf8"), "TOKEN=1\n");

    const report = await decomposeWorkspace(dest);
    assert.equal(report?.directoryRemoved, true);
    assert.equal((await git(project, "worktree", "list")).split("\n").length, 1);
  });
});
