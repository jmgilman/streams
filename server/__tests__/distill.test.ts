import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  applyNotesEdit,
  formatTimelineDigest,
  isDigestSubstantive,
  numberNoteItems,
  parseDistillationEdit,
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

  const NOTES = [
    "Free text above the sections.",
    "",
    "## State",
    "- PR #2 is open",
    "- Config lives in `a.json`",
    "  - nested detail",
    "",
    "## Custom heading",
    "1. First step",
    "2. Second step",
  ].join("\n");

  test("an edit keeps every item it does not remove, including hand-written sections", () => {
    assert.match(numberNoteItems(NOTES), /\[1\] PR #2 is open\n\[2\] Config lives in `a\.json`\n {2}- nested detail/);
    assert.match(numberNoteItems(NOTES), /\[4\] Second step/);

    const edit = parseDistillationEdit(
      [
        "```text",
        "TITLE: Git sync fix",
        "SUMMARY: PR #2 merged; release next",
        "REMOVE: [1], 3",
        "## State",
        '- PR #2 merged with `{ unmatched: "deny" }`',
        "## Open",
        "- [4] Ask before publishing",
        "```",
      ].join("\n"),
    );
    assert.ok(edit && edit !== "skip");
    assert.equal(edit.title, "Git sync fix");
    assert.equal(edit.brief, null);
    assert.equal(
      applyNotesEdit(NOTES, edit),
      [
        "Free text above the sections.",
        "",
        "## State",
        "- Config lives in `a.json`",
        "  - nested detail",
        '- PR #2 merged with `{ unmatched: "deny" }`',
        "",
        "## Custom heading",
        "- Second step",
        "",
        "## Open",
        "- Ask before publishing",
      ].join("\n"),
    );
  });

  test("an edit that would purge most of a long note only adds", () => {
    const long = ["## State", ...Array.from({ length: 12 }, (_, i) => `- fact ${i + 1}`)].join("\n");
    const add = [{ section: "State", items: ["new fact"] }];
    const purged = applyNotesEdit(long, { remove: [1, 2, 3, 4, 5, 6, 7], add });
    assert.equal(purged, `${long}\n- new fact`);
    const half = applyNotesEdit(long, { remove: [1, 2, 3, 4, 5, 6], add });
    assert.doesNotMatch(half, /- fact 6\n/);
    assert.match(half, /- fact 7\n/);
  });

  test("parseDistillationEdit separates the brief and ignores numbers outside REMOVE", () => {
    const edit = parseDistillationEdit(
      "TITLE: T\nSummary: S 7\nREMOVE: none\n=== BRIEF ===\n# Goal\n- Ship 2 things\n",
    );
    assert.deepEqual(edit, { title: "T", summary: "S 7", remove: [], add: [], brief: "# Goal\n- Ship 2 things" });
  });

  test("parseDistillationEdit distinguishes a skip from an unusable response", () => {
    assert.equal(parseDistillationEdit("SKIP"), "skip");
    assert.equal(parseDistillationEdit("I could not process this."), null);
    assert.equal(parseDistillationEdit('{"title": "JSON instead"}'), null);
  });

  test("pickFastDistillModel prefers Haiku 5.5 over flash-lite", () => {
    const picked = pickFastDistillModel(
      "omp",
      [
        { id: "google-ai-ultra/gemini-3.5-flash-lite", thinkingOptions: [{ id: "minimal" }] },
        { id: "anthropic/claude-haiku-4-5", thinkingOptions: [{ id: "minimal" }] },
        { id: "anthropic/claude-haiku-5-5", thinkingOptions: [{ id: "low" }, { id: "high" }] },
      ],
      "google-ai-ultra/gemini-3.5-flash-lite",
    );
    assert.equal(picked.provider, "omp/anthropic/claude-haiku-5-5");
    assert.equal(picked.thinkingOptionId, "low");
  });

  test("pickFastDistillModel falls back to flash-lite without Haiku 5.5", () => {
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
