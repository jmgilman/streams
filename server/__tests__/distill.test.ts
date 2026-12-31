import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  formatTimelineDigest,
  isDigestSubstantive,
  parseDistillationOutput,
  pickFastDistillModel,
  type TimelineEntryLike,
} from "../distill";

describe("Background distillation helpers", () => {
  test("formatTimelineDigest filters by afterSeq and summarizes tools without raw dumps", () => {
    const entries: TimelineEntryLike[] = [
      {
        seqEnd: 1,
        item: { type: "user_message", text: "Old turn user message" },
      },
      {
        seqEnd: 2,
        item: { type: "assistant_message", text: "Old turn reply" },
      },
      {
        seqEnd: 3,
        item: { type: "user_message", text: "Review server/git.ts for race conditions" },
      },
      {
        seqEnd: 4,
        item: {
          type: "tool_call",
          callId: "c1",
          name: "read",
          status: "completed",
          error: null,
          detail: { type: "unknown", input: null, output: null },
        },
      },
      {
        seqEnd: 5,
        item: {
          type: "assistant_message",
          text: "Found 2 concrete issues in server/git.ts: missing lock around remote URL updates and unhandled non-UTF8 binary scan edge case.",
        },
      },
    ];

    const digest = formatTimelineDigest(entries, 2);
    assert.equal(digest.maxSeq, 5);
    assert.equal(digest.entryCount, 3);
    assert.equal(digest.toolCallCount, 1);
    assert.equal(digest.hasAssistantMessage, true);
    assert.doesNotMatch(digest.text, /Old turn/);
    assert.match(digest.text, /USER:\nReview server\/git\.ts/);
    assert.match(digest.text, /\[tool\] read \(completed\)/);
    assert.match(digest.text, /Found 2 concrete issues/);
    assert.equal(isDigestSubstantive(digest), true);
  });

  test("isDigestSubstantive skips trivial short chatter without tool calls", () => {
    const trivial = formatTimelineDigest(
      [
        { seqEnd: 1, item: { type: "user_message", text: "thanks!" } },
        { seqEnd: 2, item: { type: "assistant_message", text: "You're welcome!" } },
      ],
      0,
    );
    assert.equal(isDigestSubstantive(trivial), false);
  });

  test("parseDistillationOutput handles fenced JSON and prose-wrapped JSON", () => {
    const fenced = [
      "Here is the distilled output:",
      "```json",
      JSON.stringify({
        skip: false,
        thread: {
          title: "MVP code review",
          summary: "Flagged 3 issues across git sync and panel watchers.",
          notes: "## Findings\n- Fix watcher cleanup on rename",
        },
        brief: null,
      }),
      "```",
    ].join("\n");

    const parsed = parseDistillationOutput(fenced);
    assert.ok(parsed);
    assert.equal(parsed.skip, false);
    assert.equal(parsed.thread?.title, "MVP code review");
    assert.equal(parsed.brief, null);

    const skipped = parseDistillationOutput('{"skip": true}');
    assert.ok(skipped);
    assert.equal(skipped.skip, true);
    assert.equal(parseDistillationOutput("not json at all"), null);

    // Inner code fences inside JSON notes + trailing prose with braces.
    const nestedFence = [
      "```json",
      JSON.stringify({
        skip: false,
        thread: {
          title: "Git sync fix",
          summary: "Moved local ignores to .git/info/exclude.",
          notes: "Example:\n```ts\nconst x = { a: 1 };\n```",
        },
        brief: null,
      }),
      "```",
      "Done (note: {not json}).",
    ].join("\n");
    const parsedNested = parseDistillationOutput(nestedFence);
    assert.ok(parsedNested);
    assert.equal(parsedNested.thread?.title, "Git sync fix");
    assert.match(parsedNested.thread?.notes ?? "", /const x = \{ a: 1 \}/);
  });

  test("pickFastDistillModel prefers flash-lite / haiku and light thinking option", () => {
    const picked = pickFastDistillModel(
      "omp",
      [
        { id: "google-ai-ultra/gemini-4-neon", thinkingOptions: [{ id: "high" }] },
        {
          id: "google-ai-ultra/gemini-3.5-flash-lite",
          thinkingOptions: [{ id: "minimal" }, { id: "low" }, { id: "high" }],
        },
        { id: "anthropic/claude-haiku-4-5", thinkingOptions: [{ id: "minimal" }] },
      ],
      "google-ai-ultra/gemini-4-neon",
    );
    assert.equal(picked.provider, "omp/google-ai-ultra/gemini-3.5-flash-lite");
    assert.equal(picked.thinkingOptionId, "minimal");
  });
});
