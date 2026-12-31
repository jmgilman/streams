import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { buildStreamSystemPrompt } from "../prompt";
import type { StreamsStore } from "../store";
import { createStreamTools } from "../tools";

const BASE_PARAMS = {
  projectName: "streams",
  workspaceTitle: "Explore MVP",
  stream: {
    number: 1,
    workspaceId: "wks_1",
    title: "Explore MVP",
    status: "active" as const,
    originHost: "mac",
    createdAt: "2026-12-30T00:00:00.000Z",
    updatedAt: "2026-12-30T00:00:00.000Z",
  },
  brief: "Goal: Build Streams MVP.",
  scratchPath: "/tmp/scratch",
  scratchFiles: [],
  threads: [
    {
      number: 1,
      agentId: "agent_parent",
      title: "Main Thread",
      summary: "Implemented Slice 1 & 2",
      originHost: "mac",
      status: "active" as const,
      reachability: "live" as const,
      createdAt: "2026-12-30T00:00:00.000Z",
      updatedAt: "2026-12-30T00:00:00.000Z",
      filePath: "/tmp/001/threads/01.md",
    },
  ],
  siblingStreams: [],
};

describe("buildStreamSystemPrompt", () => {
  test("top-level tab gets full tools and [this tab] marker", () => {
    const prompt = buildStreamSystemPrompt({
      ...BASE_PARAMS,
      currentAgentId: "agent_parent",
    });

    assert.equal(prompt.includes("## Parent Thread Context"), false);
    assert.equal(prompt.includes("**t01** (Main Thread) [this tab]"), true);
    assert.equal(prompt.includes("`stream_checkpoint`"), true);
    assert.equal(prompt.includes("`stream_brief_update`"), true);
    assert.equal(prompt.includes("`stream_set_resolution`"), true);
  });

  test("filters abandoned and superseded sibling streams from default prompt while keeping completed", () => {
    const prompt = buildStreamSystemPrompt({
      ...BASE_PARAMS,
      currentAgentId: "agent_parent",
      siblingStreams: [
        {
          number: 2,
          workspaceId: "wks_2",
          title: "Completed Auth",
          status: "archived",
          resolution: "completed",
          supersededBy: null,
          updatedAt: "2026-12-30T00:00:00.000Z",
          briefExcerpt: "Shipped Ed25519",
          threadCount: 1,
          scratchCount: 0,
        },
        {
          number: 3,
          workspaceId: "wks_3",
          title: "Dead Spike",
          status: "archived",
          resolution: "abandoned",
          supersededBy: null,
          updatedAt: "2026-12-30T00:00:00.000Z",
          briefExcerpt: "Abandoned experiment",
          threadCount: 1,
          scratchCount: 0,
        },
        {
          number: 4,
          workspaceId: "wks_4",
          title: "Old Plan",
          status: "archived",
          resolution: "superseded",
          supersededBy: 2,
          updatedAt: "2026-12-30T00:00:00.000Z",
          briefExcerpt: "Replaced by #2",
          threadCount: 1,
          scratchCount: 0,
        },
      ],
    });

    assert.equal(prompt.includes("**#2** [completed] Completed Auth"), true);
    assert.equal(prompt.includes("Dead Spike"), false);
    assert.equal(prompt.includes("Old Plan"), false);
  });

  test("subagent gets parent thread notes, parent marker, and read-only tools", () => {
    const longNotes = Array.from({ length: 130 }, (_, i) => `Line ${i + 1}`).join("\n");
    const prompt = buildStreamSystemPrompt({
      ...BASE_PARAMS,
      currentAgentId: "agent_child",
      parentThread: {
        agentId: "agent_parent",
        title: "Main Thread",
        threadNumber: 1,
        summary: "Implemented Slice 1 & 2",
        notes: longNotes,
      },
    });

    assert.equal(prompt.includes("## Parent Thread Context"), true);
    assert.equal(
      prompt.includes("working under thread **t01** (Main Thread) [agentId=agent_parent]"),
      true,
    );
    assert.equal(prompt.includes("Line 120"), true);
    assert.equal(prompt.includes("Line 121"), false);
    assert.equal(
      prompt.includes('10 more lines truncated; call `stream_read_thread("t01")`'),
      true,
    );
    assert.equal(
      prompt.includes("**t01** (Main Thread) [parent thread: agentId=agent_parent]"),
      true,
    );
    assert.equal(prompt.includes("Tools (read-only for subagents):"), true);
    assert.equal(prompt.includes("`stream_checkpoint`"), false);
    assert.equal(prompt.includes("`stream_brief_update`"), false);
  });

  test("subagent with uncheckpointed parent tab renders fallback context", () => {
    const prompt = buildStreamSystemPrompt({
      ...BASE_PARAMS,
      threads: [],
      currentAgentId: "agent_child",
      parentThread: {
        agentId: "agent_parent",
        title: "Brand New Tab",
        threadNumber: null,
        summary: null,
        notes: null,
      },
    });

    assert.equal(prompt.includes("## Parent Thread Context"), true);
    assert.equal(prompt.includes("parent tab (Brand New Tab) [agentId=agent_parent]"), true);
    assert.equal(prompt.includes("has not recorded a checkpoint yet"), true);
    assert.equal(prompt.includes("call `stream_checkpoint`"), false);
  });
});

describe("createStreamTools", () => {
  const stubDeps = {
    store: {} as StreamsStore,
    identity: {
      repoRoot: "/tmp/repo",
      remoteUrl: null,
      projectKey: "local/repo",
      storeSlug: "local--repo",
      displayName: "repo",
    },
    getBranchName: async () => "streams/test",
    workspaceId: "wks_1",
    getWorkspaceTitle: async () => "Test",
    getLiveAgents: async () => ({ byId: new Map() }),
    onMutated: () => {},
  };

  test("returns all 6 tools by default and 3 read-only tools when readOnly is true", () => {
    const fullNames = createStreamTools(stubDeps).map((t) => t.name);
    assert.deepEqual(fullNames, [
      "stream_checkpoint",
      "stream_brief_update",
      "stream_set_resolution",
      "stream_read_thread",
      "stream_inspect",
      "stream_search",
    ]);

    const readOnlyNames = createStreamTools({ ...stubDeps, readOnly: true }).map((t) => t.name);
    assert.deepEqual(readOnlyNames, ["stream_read_thread", "stream_inspect", "stream_search"]);
  });
});
