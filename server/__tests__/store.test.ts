import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ProjectIdentity,
  normalizeRemoteUrl,
  projectKeyToSlug,
  runGit,
} from "../git";
import { buildStreamSystemPrompt } from "../prompt";
import { StreamsStore } from "../store";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

async function createBareOriginWithMain(): Promise<{ bareDir: string; identity: ProjectIdentity }> {
  const root = await makeTempDir("streams-git-");
  const bareDir = join(root, "origin.git");
  const seedDir = join(root, "seed");
  await mkdir(bareDir, { recursive: true });
  await mkdir(seedDir, { recursive: true });

  await runGit(bareDir, ["init", "--bare"]);
  await runGit(seedDir, ["init"]);
  await runGit(seedDir, ["config", "user.email", "test@local"]);
  await runGit(seedDir, ["config", "user.name", "Tester"]);
  await writeFile(join(seedDir, "README.md"), "# Main repo file\n", "utf8");
  await runGit(seedDir, ["add", "README.md"]);
  await runGit(seedDir, ["commit", "-m", "init main"]);
  await runGit(seedDir, ["remote", "add", "origin", bareDir]);
  await runGit(seedDir, ["push", "-u", "origin", "HEAD:main"]);

  const projectKey = normalizeRemoteUrl(`file://${bareDir}`);
  return {
    bareDir,
    identity: {
      projectKey,
      storeSlug: projectKeyToSlug(projectKey),
      displayName: "demo-repo",
      repoRoot: seedDir,
      remoteUrl: bareDir,
    },
  };
}

describe("StreamsStore lifecycle & symlink stability", () => {
  test("lazy materialization keeps $STREAM_SCRATCH symlink valid and throwaways burn zero numbers", async () => {
    const storeRoot = await makeTempDir("streams-store-");
    const store = new StreamsStore(storeRoot);
    const identity: ProjectIdentity = {
      projectKey: "local/demo-1234",
      storeSlug: "local--demo-1234",
      displayName: "demo",
      repoRoot: "/tmp/demo",
      remoteUrl: null,
    };

    const { storeDir } = await store.ensureProject(identity, "streams/tester");

    // 1. Throwaway workspace creates staging scratch, writes nothing, archives -> zero streams materialized.
    await store.ensureScratchPath(storeDir, "ws-throwaway");
    const archivedEmpty = await store.archiveWorkspace({ identity, workspaceId: "ws-throwaway" });
    assert.equal(archivedEmpty, null);
    assert.equal((await store.listStreams(storeDir)).length, 0);

    // 2. Real workspace writes a file through the stable $STREAM_SCRATCH symlink before materialization.
    const { scratchLinkPath } = await store.ensureScratchPath(storeDir, "ws-real");
    await writeFile(join(scratchLinkPath, "do_thing.sh"), "#!/usr/bin/env bash\necho ok\n", "utf8");

    const promoted = await store.promoteIfStagingNonEmpty({
      identity,
      branchName: "streams/tester",
      workspaceId: "ws-real",
      title: "Initial Build",
    });
    assert.equal(promoted?.number, 1);

    // Original $STREAM_SCRATCH path still reads the exact same file after promotion.
    const contentViaOriginalLink = await readFile(join(scratchLinkPath, "do_thing.sh"), "utf8");
    assert.match(contentViaOriginalLink, /echo ok/);
    assert.equal(existsSync(join(storeDir, "001", "scratch", "do_thing.sh")), true);
  });

  test("single-writer threads, reachability resolution, search, and prompt assembly", async () => {
    const storeRoot = await makeTempDir("streams-store-");
    const store = new StreamsStore(storeRoot);
    const identity: ProjectIdentity = {
      projectKey: "local/demo-5678",
      storeSlug: "local--demo-5678",
      displayName: "demo",
      repoRoot: "/tmp/demo",
      remoteUrl: null,
    };

    const { storeDir } = await store.ensureProject(identity, "streams/tester");

    const t1 = await store.upsertThreadCheckpoint({
      identity,
      branchName: "streams/tester",
      workspaceId: "ws-1",
      workspaceTitle: "Auth Overhaul",
      agentId: "agent-a",
      title: "Ed25519 Verify",
      summary: "Switched JWT verify to Ed25519",
      notes: "All unit tests pass; next step is key rotation.",
    });
    assert.equal(t1.stream.number, 1);
    assert.equal(t1.threadNumber, 1);

    // Updating the same agent updates thread 1 in place.
    const t1Update = await store.upsertThreadCheckpoint({
      identity,
      branchName: "streams/tester",
      workspaceId: "ws-1",
      workspaceTitle: "Auth Overhaul",
      agentId: "agent-a",
      title: "Ed25519 Verify",
      summary: "Finished Ed25519 verify + rotation tests",
      notes: "Key rotation verified.",
    });
    assert.equal(t1Update.threadNumber, 1);

    // Second tab writes its own exclusive thread 2.
    const t2 = await store.upsertThreadCheckpoint({
      identity,
      branchName: "streams/tester",
      workspaceId: "ws-1",
      workspaceTitle: "Auth Overhaul",
      agentId: "agent-b",
      title: "Benchmarks",
      summary: "Captured p99 latency under load",
      notes: "p99 dropped from 4.1ms to 0.7ms.",
    });
    assert.equal(t2.threadNumber, 2);

    // Simulate a remote-host thread file directly to verify notes-only reachability.
    await writeFile(
      join(storeDir, "001", "threads", "03.md"),
      [
        "---",
        "number: 3",
        'agentId: "agent-remote"',
        'title: "Laptop Repro"',
        'summary: "Reproduced timeout on ARM64"',
        'originHost: "other-laptop"',
        'status: "active"',
        'createdAt: "2026-12-30T00:00:00.000Z"',
        'updatedAt: "2026-12-30T00:00:00.000Z"',
        "---",
        "",
        "Keepalive timeout repro details.",
        "",
      ].join("\n"),
      "utf8",
    );

    const threads = await store.listThreads(storeDir, 1, {
      byId: new Map([
        ["agent-a", { id: "agent-a", archivedAt: null, title: "Raw truncated prompt from Paseo:" }],
        ["agent-b", { id: "agent-b", archivedAt: "2026-12-30T01:00:00Z", title: "Benchmarks" }],
      ]),
    });
    assert.equal(threads[0]?.title, "Ed25519 Verify");

    assert.deepEqual(
      threads.map((t) => [t.number, t.reachability]),
      [
        [1, "live"],
        [2, "archived"],
        [3, "notes-only"],
      ],
    );

    await store.updateBrief({
      identity,
      branchName: "streams/tester",
      workspaceId: "ws-1",
      workspaceTitle: "Auth Overhaul",
      content: "# Auth Overhaul\n\nMigrating signing keys to Ed25519.",
    });

    const hits = await store.searchStreams(storeDir, "keepalive");
    assert.ok(hits.length > 0);
    assert.equal(hits[0]?.streamNumber, 1);
    assert.equal(hits[0]?.kind, "thread");

    const prompt = buildStreamSystemPrompt({
      projectName: "demo",
      workspaceTitle: "Auth Overhaul",
      stream: t1.stream,
      brief: "# Auth Overhaul\n\nMigrating signing keys to Ed25519.",
      scratchPath: "/tmp/scratch",
      scratchFiles: [],
      threads,
      currentAgentId: "agent-a",
      siblingStreams: [],
    });
    assert.match(prompt, /Stream #1: Auth Overhaul/);
    assert.match(prompt, /\[this tab\]/);
    assert.match(prompt, /\[archived\]/);
    assert.match(prompt, /\[notes-only\]/);
    assert.match(prompt, /\$STREAM_SCRATCH/);
  });
});

describe("Orphan branch git sync, guards, and offline collision resolution", () => {
  test("orphan branch stays isolated from main, enforces secret & size gates, and resolves collisions", async () => {
    const { bareDir, identity } = await createBareOriginWithMain();
    const machineARoot = await makeTempDir("streams-machine-a-");
    const machineBRoot = await makeTempDir("streams-machine-b-");
    const branchName = "streams/tester";

    const storeA = new StreamsStore(machineARoot, 512);
    const storeB = new StreamsStore(machineBRoot, 512);

    // Machine A creates stream 1, writes a normal scratch file + an oversized local-only file.
    await storeA.upsertThreadCheckpoint({
      identity,
      branchName,
      workspaceId: "ws-a1",
      workspaceTitle: "Stream One",
      agentId: "ag-a1",
      title: "Setup",
      summary: "Initial setup",
      notes: "Working cleanly.",
    });
    await storeA.createScratchFile({
      identity,
      branchName,
      workspaceId: "ws-a1",
      workspaceTitle: "Stream One",
      filename: "DESIGN.md",
      initialContent: "# Draft\n",
    });
    await storeA.createScratchFile({
      identity,
      branchName,
      workspaceId: "ws-a1",
      workspaceTitle: "Stream One",
      filename: "big.bin",
      initialContent: "x".repeat(1024),
    });

    // Secret scanner must block a fake GitHub token in scratch.
    const secretFile = await storeA.createScratchFile({
      identity,
      branchName,
      workspaceId: "ws-a1",
      workspaceTitle: "Stream One",
      filename: "leak.txt",
      initialContent: "token=ghp_1234567890abcdef1234567890abcdef\n",
    });
    const blocked = await storeA.syncProject({
      identity,
      branchName,
      commitMessage: "should block",
    });
    assert.equal(blocked.status, "blocked");
    assert.equal(blocked.blockedFiles?.some((f) => f.endsWith("leak.txt")), true);

    // Remove the secret file; sync should now succeed, keep big.bin untracked, and push only orphan branch.
    await rm(secretFile.absPath);
    const syncA1 = await storeA.syncProject({
      identity,
      branchName,
      commitMessage: "sync stream 1",
    });
    assert.equal(syncA1.status, "synced");

    const storeADir = storeA.projectStoreDir(identity.storeSlug);
    assert.equal(existsSync(join(storeADir, "README.md")), false);
    const tracked = await runGit(storeADir, ["ls-files"]);
    assert.match(tracked.stdout, /001\/scratch\/DESIGN\.md/);
    assert.doesNotMatch(tracked.stdout, /001\/scratch\/big\.bin/);

    // Machine B clones only the orphan branch and sees stream 1 (and still zero main README.md).
    const { storeDir: storeBDir } = await storeB.ensureProject(identity, branchName);
    assert.equal(existsSync(join(storeBDir, "README.md")), false);
    assert.deepEqual(
      (await storeB.listStreams(storeBDir)).map((s) => s.number),
      [1],
    );

    // Simulate offline collision: both Machine A and Machine B mint stream 002 independently.
    await storeA.upsertThreadCheckpoint({
      identity,
      branchName,
      workspaceId: "ws-a2",
      workspaceTitle: "Machine A Second",
      agentId: "ag-a2",
      title: "A2",
      summary: "A2 work",
      notes: "Notes from A2.",
    });
    const syncA2 = await storeA.syncProject({
      identity,
      branchName,
      commitMessage: "sync A2",
    });
    assert.equal(syncA2.status, "synced");

    await storeB.ensureScratchPath(storeBDir, "ws-b2");
    await storeB.upsertThreadCheckpoint({
      identity,
      branchName,
      workspaceId: "ws-b2",
      workspaceTitle: "Machine B Second",
      agentId: "ag-b2",
      title: "B2",
      summary: "B2 work",
      notes: "Notes from B2.",
    });

    const syncB2 = await storeB.syncProject({
      identity,
      branchName,
      commitMessage: "sync B2",
    });
    assert.equal(syncB2.status, "synced");
    assert.deepEqual(syncB2.renumbered, [{ from: 2, to: 3, workspaceId: "ws-b2" }]);

    // Verify bare origin has all 3 streams cleanly on the orphan branch without touching main.
    const originTree = await runGit(bareDir, ["ls-tree", "--name-only", branchName]);
    assert.ok(originTree.stdout.split("\n").includes("001"));
    assert.ok(originTree.stdout.split("\n").includes("002"));
    assert.ok(originTree.stdout.split("\n").includes("003"));
    const mainTree = await runGit(bareDir, ["ls-tree", "--name-only", "main"]);
    assert.deepEqual(mainTree.stdout.split("\n"), ["README.md"]);
  });

  test("converges cleanly when two hosts initialize the orphan branch independently offline", async () => {
    const { bareDir, identity } = await createBareOriginWithMain();
    const storeRootA = await makeTempDir("streams-host-a-unrel-");
    const storeRootB = await makeTempDir("streams-host-b-unrel-");
    const branchName = "streams/tester";
    const storeA = new StreamsStore(storeRootA);
    const storeB = new StreamsStore(storeRootB);

    // Both hosts initialize before either pushes -> two independent orphan roots.
    await storeA.ensureProject(identity, branchName);
    await storeB.ensureProject(identity, branchName);

    await storeA.upsertThreadCheckpoint({
      identity,
      branchName,
      workspaceId: "ws-host-a",
      workspaceTitle: "Host A Offline",
      agentId: "ag-a",
      title: "Host A",
      summary: "Work from A",
      notes: "Host A notes.",
    });
    const syncA = await storeA.syncProject({
      identity,
      branchName,
      commitMessage: "push from host A",
    });
    assert.equal(syncA.status, "synced");

    await storeB.upsertThreadCheckpoint({
      identity,
      branchName,
      workspaceId: "ws-host-b",
      workspaceTitle: "Host B Offline",
      agentId: "ag-b",
      title: "Host B",
      summary: "Work from B",
      notes: "Host B notes.",
    });
    const syncB = await storeB.syncProject({
      identity,
      branchName,
      commitMessage: "push from host B",
    });
    assert.equal(syncB.status, "synced");
    assert.deepEqual(syncB.renumbered, [{ from: 1, to: 2, workspaceId: "ws-host-b" }]);

    const originTree = await runGit(bareDir, ["ls-tree", "--name-only", branchName]);
    assert.ok(originTree.stdout.split("\n").includes("001"));
    assert.ok(originTree.stdout.split("\n").includes("002"));
  });
});
