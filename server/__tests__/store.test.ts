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

  test("serializes concurrent checkpoints, isolates local excludes per host, and matches thread selectors accurately", async () => {
    const { bareDir, identity } = await createBareOriginWithMain();
    const storeRootA = await makeTempDir("streams-lock-a-");
    const storeRootB = await makeTempDir("streams-lock-b-");
    const branchName = "streams/tester";
    const storeA = new StreamsStore(storeRootA, 256);
    const storeB = new StreamsStore(storeRootB, 256);

    // Concurrent checkpoints in the same stream must get distinct thread numbers (1 and 2).
    const [r1, r2] = await Promise.all([
      storeA.upsertThreadCheckpoint({
        identity,
        branchName,
        workspaceId: "ws-conc",
        workspaceTitle: "Concurrency Test",
        agentId: "t-agent-1",
        title: "Alpha Work",
        summary: "Added unit checks",
        notes: "Alpha notes.",
      }),
      storeA.upsertThreadCheckpoint({
        identity,
        branchName,
        workspaceId: "ws-conc",
        workspaceTitle: "Concurrency Test",
        agentId: "ag-2",
        title: "Bravo Work",
        summary: "Bravo summary",
        notes: "Bravo notes.",
      }),
    ]);
    assert.deepEqual([r1.threadNumber, r2.threadNumber].sort(), [1, 2]);

    const storeADir = storeA.projectStoreDir(identity.storeSlug);
    // Selector must not strip leading "t" from agent IDs or turn "t" into a wildcard "".
    const byAgent = await storeA.readThreadContent(storeADir, 1, "t-agent-1");
    assert.equal(byAgent?.entry.title, "Alpha Work");
    assert.equal(await storeA.readThreadContent(storeADir, 1, "t"), null);
    assert.equal(await storeA.readThreadContent(storeADir, 1, ""), null);

    // Host A creates an oversized local-only scratch file and syncs; .gitignore must stay static.
    await storeA.createScratchFile({
      identity,
      branchName,
      workspaceId: "ws-conc",
      workspaceTitle: "Concurrency Test",
      filename: "host-a-big.bin",
      initialContent: "A".repeat(400),
    });
    const syncA = await storeA.syncProject({ identity, branchName, commitMessage: "host A sync" });
    assert.equal(syncA.status, "synced");
    const gitignoreA = await readFile(join(storeADir, ".gitignore"), "utf8");
    assert.doesNotMatch(gitignoreA, /host-a-big\.bin/);
    const excludeA = await readFile(join(storeADir, ".git", "info", "exclude"), "utf8");
    assert.match(excludeA, /host-a-big\.bin/);

    // Host B clones, adds its OWN different oversized scratch file + a normal file, and syncs cleanly without .gitignore conflict.
    await storeB.ensureProject(identity, branchName);
    await storeB.createScratchFile({
      identity,
      branchName,
      workspaceId: "ws-conc",
      workspaceTitle: "Concurrency Test",
      filename: "host-b-big.bin",
      initialContent: "B".repeat(400),
    });
    await storeB.createScratchFile({
      identity,
      branchName,
      workspaceId: "ws-conc",
      workspaceTitle: "Concurrency Test",
      filename: "notes.md",
      initialContent: "# Shared\n",
    });
    const syncB = await storeB.syncProject({ identity, branchName, commitMessage: "host B sync" });
    assert.equal(syncB.status, "synced");

    const originTree = await runGit(bareDir, ["ls-tree", "-r", "--name-only", branchName]);
    assert.match(originTree.stdout, /001\/scratch\/notes\.md/);
    assert.doesNotMatch(originTree.stdout, /host-a-big\.bin/);
    assert.doesNotMatch(originTree.stdout, /host-b-big\.bin/);
  });

  test("promoteIfStagingNonEmpty returns null once materialized, optimistic guards prevent stale overwrites, and thread selectors prioritize exact matches", async () => {
    const tmp = await makeTempDir("streams-guards-");
    const store = new StreamsStore(join(tmp, "store"));
    const identity: ProjectIdentity = {
      repoRoot: join(tmp, "repo"),
      remoteUrl: null,
      projectKey: "local/guards",
      storeSlug: "local--guards",
      displayName: "guards",
    };
    const branchName = "streams/tester";
    const { storeDir } = await store.ensureProject(identity, branchName);

    // 1. promoteIfStagingNonEmpty returns newly materialized stream once, then null on repeat calls.
    const { scratchLinkPath } = await store.ensureScratchPath(storeDir, "ws-1");
    assert.equal(
      await store.promoteIfStagingNonEmpty({
        identity,
        branchName,
        workspaceId: "ws-1",
        title: "Guard Stream",
      }),
      null,
    );
    await writeFile(join(scratchLinkPath, "plan.md"), "# Plan\n", "utf8");
    const firstPromote = await store.promoteIfStagingNonEmpty({
      identity,
      branchName,
      workspaceId: "ws-1",
      title: "Guard Stream",
    });
    assert.equal(firstPromote?.number, 1);
    const secondPromote = await store.promoteIfStagingNonEmpty({
      identity,
      branchName,
      workspaceId: "ws-1",
      title: "Guard Stream",
    });
    assert.equal(secondPromote, null);

    // 2. Optimistic concurrency on checkpoint + brief + persisted lastDistilledSeq.
    await store.upsertThreadCheckpoint({
      identity,
      branchName,
      workspaceId: "ws-1",
      workspaceTitle: "Guard Stream",
      agentId: "agent-1",
      title: "Phase 2 / t2 prep",
      summary: "Initial distilled checkpoint",
      notes: "Notes v1",
      expectedUpdatedAt: null,
      lastDistilledSeq: 17,
    });
    const t1Initial = await store.readThreadContent(storeDir, 1, "agent-1");
    assert.equal(t1Initial?.entry.lastDistilledSeq, 17);

    // Simulate a manual checkpoint landing while an older distillation is still in-flight.
    await store.upsertThreadCheckpoint({
      identity,
      branchName,
      workspaceId: "ws-1",
      workspaceTitle: "Guard Stream",
      agentId: "agent-1",
      title: "Phase 2 / t2 prep",
      summary: "Manual update",
      notes: "Manual notes v2",
    });
    const staleWrite = await store.upsertThreadCheckpoint({
      identity,
      branchName,
      workspaceId: "ws-1",
      workspaceTitle: "Guard Stream",
      agentId: "agent-1",
      title: "Stale title",
      summary: "Stale summary",
      notes: "Stale notes",
      expectedUpdatedAt: t1Initial?.entry.updatedAt ?? null,
    });
    assert.equal(staleWrite.skipped, true);
    const t1After = await store.readThreadContent(storeDir, 1, 1);
    assert.equal(t1After?.entry.body, "Manual notes v2");
    assert.equal(t1After?.entry.lastDistilledSeq, 17);

    // Brief optimistic guard.
    await store.updateBrief({
      identity,
      branchName,
      workspaceId: "ws-1",
      workspaceTitle: "Guard Stream",
      content: "# Manual Brief\n",
    });
    const staleBrief = await store.updateBrief({
      identity,
      branchName,
      workspaceId: "ws-1",
      workspaceTitle: "Guard Stream",
      content: "# Stale Brief\n",
      expectedContent: "# Guard Stream\n",
    });
    assert.equal(staleBrief.skipped, true);
    assert.equal((await store.readBrief(storeDir, 1)).content.trim(), "# Manual Brief");

    // 3. Exact numeric thread selector beats earlier thread whose title contains "2" / "t2".
    await store.upsertThreadCheckpoint({
      identity,
      branchName,
      workspaceId: "ws-1",
      workspaceTitle: "Guard Stream",
      agentId: "agent-2",
      title: "Second Thread",
      summary: "Actual thread 2",
      notes: "Body 2",
    });
    assert.equal((await store.readThreadContent(storeDir, 1, "2"))?.entry.number, 2);
    assert.equal((await store.readThreadContent(storeDir, 1, "t2"))?.entry.number, 2);
    assert.equal((await store.readThreadContent(storeDir, 1, "prep"))?.entry.number, 1);
  });

  test("stream resolution tagging persists, rejects self-superseding, and downranks stale hits in search", async () => {
    const storeRoot = await makeTempDir("streams-res-");
    const store = new StreamsStore(storeRoot);
    const identity: ProjectIdentity = {
      projectKey: "local/res-test",
      storeSlug: "local--res-test",
      displayName: "res-test",
      repoRoot: "/tmp/res-test",
      remoteUrl: null,
    };
    const branchName = "streams/tester";
    const { storeDir } = await store.ensureProject(identity, branchName);

    await store.updateBrief({
      identity,
      branchName,
      workspaceId: "ws-old",
      workspaceTitle: "Old Cache Spike",
      content: "# Cache Spike\nTesting cache eviction architecture.",
    });
    await store.archiveWorkspace({ identity, workspaceId: "ws-old" });

    await store.updateBrief({
      identity,
      branchName,
      workspaceId: "ws-good",
      workspaceTitle: "Shipped Cache",
      content: "# Cache\nTesting cache eviction architecture.",
    });
    await store.archiveWorkspace({ identity, workspaceId: "ws-good" });

    // Reject self-superseding.
    await assert.rejects(
      () =>
        store.setStreamResolution({
          storeDir,
          streamNumber: 1,
          resolution: "superseded",
          supersededBy: 1,
        }),
      /cannot supersede itself/,
    );

    const markedOld = await store.setStreamResolution({
      storeDir,
      streamNumber: 1,
      resolution: "superseded",
      supersededBy: 2,
      note: "Replaced by production implementation",
    });
    assert.equal(markedOld?.resolution, "superseded");
    assert.equal(markedOld?.supersededBy, 2);
    assert.equal(markedOld?.status, "archived");

    const markedGood = await store.setStreamResolution({
      storeDir,
      streamNumber: 2,
      resolution: "completed",
    });
    assert.equal(markedGood?.resolution, "completed");
    assert.equal(markedGood?.supersededBy, null);

    // Search returns both, but completed stream #2 outranks superseded stream #1.
    const hits = await store.searchStreams(storeDir, "cache eviction");
    assert.equal(hits.length, 2);
    assert.equal(hits[0].streamNumber, 2);
    assert.equal(hits[0].streamResolution, "completed");
    assert.equal(hits[1].streamNumber, 1);
    assert.equal(hits[1].streamResolution, "superseded");
    assert.equal(hits[1].supersededBy, 2);

    // Clearing resolution resets both resolution and supersededBy.
    const cleared = await store.setStreamResolution({
      storeDir,
      streamNumber: 1,
      resolution: null,
    });
    assert.equal(cleared?.resolution, null);
    assert.equal(cleared?.supersededBy, null);
    assert.equal(cleared?.resolutionNote, null);
  });

  test("pullProjectIfStale fast-forwards remote streams, throttles repeats, and skips dirty trees", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "streams-pull-test-"));
    const remoteDir = join(tmp, "remote.git");
    await mkdir(remoteDir, { recursive: true });
    const initBare = await runGit(remoteDir, ["init", "--bare"]);
    assert.equal(initBare.exitCode, 0);

    const storeA = new StreamsStore(join(tmp, "host-a"), 1024 * 1024);
    const storeB = new StreamsStore(join(tmp, "host-b"), 1024 * 1024);
    const identity: ProjectIdentity = {
      projectKey: "test/pull-sync",
      storeSlug: "test--pull-sync",
      displayName: "pull-sync",
      repoRoot: tmp,
      remoteUrl: remoteDir,
    };

    // Host A creates and pushes Stream #1.
    await storeA.updateBrief({
      identity,
      branchName: "streams/josh",
      workspaceId: "wks_host_a",
      workspaceTitle: "Host A stream",
      content: "Goal: test second-machine pull.",
    });
    const syncA = await storeA.syncProject({
      identity,
      branchName: "streams/josh",
      commitMessage: "host A stream 1",
      push: true,
    });
    assert.equal(syncA.status, "synced");

    // Host B initializes empty (clone picks up Stream #1), then Host A pushes Stream #2.
    const { storeDir: dirB } = await storeB.ensureProject(identity, "streams/josh");
    assert.equal((await storeB.listStreams(dirB)).length, 1);

    await storeA.updateBrief({
      identity,
      branchName: "streams/josh",
      workspaceId: "wks_host_a_2",
      workspaceTitle: "Host A stream 2",
      content: "Goal: second stream from Host A.",
    });
    const syncA2 = await storeA.syncProject({
      identity,
      branchName: "streams/josh",
      commitMessage: "host A stream 2",
      push: true,
    });
    assert.equal(syncA2.status, "synced");

    // Host B pulls cleanly and immediately sees Stream #2.
    const pull1 = await storeB.pullProjectIfStale({
      identity,
      branchName: "streams/josh",
      minIntervalMs: 60_000,
    });
    assert.equal(pull1.updated, true);
    const streamsOnB = await storeB.listStreams(dirB);
    assert.equal(streamsOnB.length, 2);
    assert.equal(streamsOnB[0].title, "Host A stream 2");

    // Immediate repeat call is throttled without touching git.
    const pull2 = await storeB.pullProjectIfStale({
      identity,
      branchName: "streams/josh",
      minIntervalMs: 60_000,
    });
    assert.equal(pull2.updated, false);

    // Dirty working tree on Host B skips pull instead of overwriting uncommitted changes.
    await writeFile(join(dirB, "001", "brief.md"), "Uncommitted local edit\n", "utf8");
    const pullDirty = await storeB.pullProjectIfStale({
      identity,
      branchName: "streams/josh",
      minIntervalMs: 0,
    });
    assert.equal(pullDirty.updated, false);
    assert.equal(pullDirty.skippedDirty, true);
    assert.equal(
      await readFile(join(dirB, "001", "brief.md"), "utf8"),
      "Uncommitted local edit\n",
    );
  });
});
