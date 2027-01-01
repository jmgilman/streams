import { type ProjectIdentity, getHostLabel } from "./git";
import type { AgentTimelineItem, PaseoApi } from "./paseo";
import type { StreamsStore } from "./store";

const MAX_DIGEST_CHARS = 16_000;
const MAX_USER_MSG_CHARS = 2_000;
const MAX_ASSISTANT_MSG_CHARS = 6_000;
const MIN_SUBSTANTIVE_ASSISTANT_CHARS = 120;
const DISTILL_TIMEOUT_MS = 90_000;
const PURGE_GUARD_MIN_ITEMS = 12;

const FAST_MODEL_PATTERNS: readonly RegExp[] = [
  /claude-haiku-5-5/i,
  /gemini.*flash-lite/i,
  /claude-haiku-4-5/i,
  /claude-haiku/i,
  /flash/i,
  /mini/i,
];

const SAFE_MODE_PREFERENCE: readonly string[] = ["ask", "plan", "default"];

const NOTE_SECTIONS = ["Decisions & constraints", "State", "Learned", "Open"] as const;

/** One distiller pass: edits to the numbered items of the existing notes. */
export interface DistillationEdit {
  title: string;
  summary: string;
  /** Item numbers as shown by `numberNoteItems`. */
  remove: number[];
  add: Array<{ section: string; items: string[] }>;
  brief: string | null;
}

export interface TimelineEntryLike {
  item: AgentTimelineItem;
  turnId?: string;
  seqEnd: number;
}

export interface TimelineDigest {
  text: string;
  maxSeq: number;
  entryCount: number;
  hasAssistantMessage: boolean;
  userChars: number;
  assistantChars: number;
  toolCallCount: number;
}

function truncateText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}\n... [truncated ${trimmed.length - maxChars} chars]`;
}

export function formatTimelineDigest(
  entries: readonly TimelineEntryLike[],
  afterSeq = 0,
): TimelineDigest {
  const fresh = entries.filter((e) => e.seqEnd > afterSeq);
  let maxSeq = afterSeq;
  let hasAssistantMessage = false;
  let userChars = 0;
  let assistantChars = 0;
  let toolCallCount = 0;
  const blocks: string[] = [];

  for (const entry of fresh) {
    if (entry.seqEnd > maxSeq) maxSeq = entry.seqEnd;
    const { item } = entry;
    if (item.type === "user_message") {
      const clean = truncateText(item.text, MAX_USER_MSG_CHARS);
      if (clean) {
        userChars += clean.length;
        blocks.push(`USER:\n${clean}`);
      }
    } else if (item.type === "assistant_message") {
      const clean = truncateText(item.text, MAX_ASSISTANT_MSG_CHARS);
      if (clean) {
        hasAssistantMessage = true;
        assistantChars += clean.length;
        blocks.push(`ASSISTANT:\n${clean}`);
      }
    } else if (item.type === "tool_call") {
      toolCallCount += 1;
      blocks.push(`[tool] ${item.name} (${item.status})`);
    }
  }

  let text = blocks.join("\n\n");
  if (text.length > MAX_DIGEST_CHARS) {
    text = `... [earlier turns trimmed]\n\n${text.slice(text.length - MAX_DIGEST_CHARS)}`;
  }

  return {
    text,
    maxSeq,
    entryCount: fresh.length,
    hasAssistantMessage,
    userChars,
    assistantChars,
    toolCallCount,
  };
}

export function isDigestSubstantive(digest: TimelineDigest): boolean {
  if (!digest.hasAssistantMessage) return false;
  if (digest.toolCallCount > 0) return true;
  return digest.assistantChars >= MIN_SUBSTANTIVE_ASSISTANT_CHARS;
}

const ITEM_START = /^(?:[-*]|\d+\.)\s+/;

/** Groups lines so that each top-level list item carries its indented continuation lines. */
function splitNoteBlocks(notes: string): Array<{ item: boolean; lines: string[] }> {
  const blocks: Array<{ item: boolean; lines: string[] }> = [];
  for (const line of notes.split(/\r?\n/)) {
    const last = blocks[blocks.length - 1];
    if (ITEM_START.test(line)) blocks.push({ item: true, lines: [line] });
    else if (last?.item && /^\s+\S/.test(line)) last.lines.push(line);
    else blocks.push({ item: false, lines: [line] });
  }
  return blocks;
}

/** Prefixes every top-level list item with the number the distiller uses to refer to it. */
export function numberNoteItems(notes: string): string {
  let next = 1;
  return splitNoteBlocks(notes)
    .map(({ item, lines }) =>
      item ? [`[${next++}] ${lines[0]!.replace(ITEM_START, "")}`, ...lines.slice(1)].join("\n") : lines.join("\n"),
    )
    .join("\n");
}

/**
 * Applies an edit. Items the edit does not remove are kept verbatim. Models occasionally list nearly every item for
 * removal; no single turn invalidates most of a long note, so such a list is ignored and only the additions apply.
 */
export function applyNotesEdit(notes: string, edit: Pick<DistillationEdit, "remove" | "add">): string {
  const blocks = splitNoteBlocks(notes);
  const itemCount = blocks.filter(({ item }) => item).length;
  const requested = new Set(edit.remove);
  const isPurge = itemCount >= PURGE_GUARD_MIN_ITEMS && requested.size > itemCount / 2;
  const removed = isPurge ? new Set<number>() : requested;
  let index = 0;
  const sections: Array<{ heading: string | null; lines: string[] }> = [{ heading: null, lines: [] }];
  for (const { item, lines } of blocks) {
    const heading = item ? undefined : /^##\s+(.+?)\s*$/.exec(lines[0]!)?.[1];
    if (heading) {
      sections.push({ heading, lines: [] });
      continue;
    }
    if (item && removed.has(++index)) continue;
    sections[sections.length - 1]!.lines.push(
      ...(item ? [lines[0]!.replace(ITEM_START, "- "), ...lines.slice(1)] : lines),
    );
  }

  for (const { section, items } of edit.add) {
    let target = sections.find((s) => s.heading?.toLowerCase() === section.toLowerCase());
    if (!target) {
      target = { heading: section, lines: [] };
      sections.push(target);
    }
    while (target.lines.length > 0 && !target.lines[target.lines.length - 1]!.trim()) target.lines.pop();
    target.lines.push(...items.map((text) => `- ${text}`));
  }

  return sections
    .map(({ heading, lines }) => ({ heading, body: lines.join("\n").trim() }))
    .filter(({ body }) => body)
    .map(({ heading, body }) => (heading ? `## ${heading}\n${body}` : body))
    .join("\n\n");
}

/** Returns "skip" when the turn added nothing, or null when the response is not a usable edit. */
export function parseDistillationEdit(raw: string): DistillationEdit | "skip" | null {
  const text = raw
    .trim()
    .replace(/^```\w*\s*\n/, "")
    .replace(/\n```\s*$/, "");
  if (/^SKIP\s*$/i.test(text)) return "skip";

  const [edits = "", brief = ""] = text.split(/^=+\s*BRIEF\s*=+\s*$/im);
  const title = /^TITLE:\s*(.+)$/im.exec(edits)?.[1]?.trim();
  const summary = /^SUMMARY:\s*(.+)$/im.exec(edits)?.[1]?.trim();
  if (!title || !summary) return null;

  const remove = (/^REMOVE:(.*)$/im.exec(edits)?.[1]?.match(/\d+/g) ?? []).map(Number);
  const add: DistillationEdit["add"] = [];
  for (const { item, lines } of splitNoteBlocks(edits)) {
    const heading = item ? undefined : /^##\s+(.+?)\s*$/.exec(lines[0]!)?.[1];
    if (heading) {
      const section = NOTE_SECTIONS.find((name) => name.toLowerCase() === heading.toLowerCase());
      add.push({ section: section ?? heading, items: [] });
    } else if (item) {
      const first = lines[0]!.replace(ITEM_START, "").replace(/^\[\d+\]\s+/, "");
      add[add.length - 1]?.items.push([first, ...lines.slice(1)].join("\n"));
    }
  }

  return { title, summary, remove, add: add.filter(({ items }) => items.length > 0), brief: brief.trim() || null };
}

export interface ModelCandidate {
  id: string;
  thinkingOptions?: ReadonlyArray<{ id: string }> | null;
}

export function pickFastDistillModel(
  baseProvider: string,
  models: readonly ModelCandidate[],
  fallbackModel?: string | null,
): { provider: string; thinkingOptionId?: string } {
  for (const pattern of FAST_MODEL_PATTERNS) {
    const match = models.find((m) => pattern.test(m.id));
    if (match) {
      const thinkingOptionId = pickLightThinkingOption(match.thinkingOptions);
      return {
        provider: `${baseProvider}/${match.id}`,
        ...(thinkingOptionId ? { thinkingOptionId } : {}),
      };
    }
  }

  if (fallbackModel) {
    const fallbackEntry = models.find((m) => m.id === fallbackModel);
    const thinkingOptionId = pickLightThinkingOption(fallbackEntry?.thinkingOptions);
    return {
      provider: `${baseProvider}/${fallbackModel}`,
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
    };
  }

  return { provider: baseProvider };
}

function pickLightThinkingOption(
  options?: ReadonlyArray<{ id: string }> | null,
): string | undefined {
  if (!options || options.length === 0) return undefined;
  for (const preferred of ["minimal", "low", "off"]) {
    if (options.some((o) => o.id === preferred)) return preferred;
  }
  return undefined;
}

export const DISTILL_SYSTEM_PROMPT = `You maintain the handoff notes for one coding-agent thread. After each turn you get the existing notes, with a number on every item, and the new activity. You reply with edits. Items you do not list under REMOVE stay exactly as they are. The reader is a fresh agent, possibly on another machine, who has the repository and these notes but cannot see the conversation.

Reply in exactly this plain-text format, with nothing before or after it:

TITLE: 3-7 words naming this thread's task. Keep the existing title unless the task itself changed.
SUMMARY: one line, at most 160 characters: current status and what happens next
REMOVE: 4, 9
## Decisions & constraints
- new item
## State
- new item
## Learned
- new item
## Open
- new item
=== BRIEF ===
the full new stream brief

- REMOVE lists items that the new activity shows are finished with no lasting consequence, no longer true, or replaced by an item you are adding. Not being mentioned this turn is not a reason to remove an item. Write "REMOVE: none" if there are none.
- To change an item, remove it and add the corrected version, keeping the details that are still true. Do not add something the notes already say.
- Leave out any section that gets no new item.
- Leave out BRIEF unless the stream's goal, status or decisions changed, or its brief is still empty. It replaces the old brief: at most 35 lines covering Goal, Status, Decisions and Blockers.
- If the turn added nothing worth recording, reply with only the word SKIP.

What goes where. One fact per item, in plain words, with exact names, IDs, paths, commands and numbers, and the reason when there is one:
- Decisions & constraints: choices the user made or approved and why; limits the user set, such as "do not merge yet" or "ask before publishing"; rejected options and why.
- State: what exists now and where: PRs, versions, branches, external settings, deadlines. Say what was actually checked and what was not tested.
- Learned: surprises, causes of failures, approaches that did not work, workarounds. These outlive the task, so they are the last thing to remove.
- Open: remaining work, who it waits on, and anything that needs the user's approval or cannot be undone. Remove these as soon as they are done.

Rules:
- Record only what the input supports. If the agent planned or offered something, do not write that it happened.
- Leave out narration, tool counts, and facts a reader could get from the repository in seconds.
- Never call tools.`;

export function buildDistillUserPrompt(params: {
  projectName: string;
  workspaceTitle: string;
  streamNumber: number | null;
  currentBrief: string;
  existingThread: { title: string; summary: string; body: string } | null;
  transcript: string;
}): string {
  const sections: string[] = [
    `Project: ${params.projectName}`,
    `Stream: ${params.streamNumber ? `#${params.streamNumber} ` : "(pending materialization) "}${params.workspaceTitle}`,
  ];

  if (params.currentBrief.trim()) {
    sections.push(`## Current Stream Brief\n${params.currentBrief.trim()}`);
  } else {
    sections.push("## Current Stream Brief\n(empty — consider providing a concise initial brief if this work establishes a clear goal/status)");
  }

  if (params.existingThread) {
    sections.push(
      `## Existing Thread Notes\nTitle: ${params.existingThread.title}\nSummary: ${params.existingThread.summary}\n\n${numberNoteItems(params.existingThread.body.trim())}`,
    );
  } else {
    sections.push("## Existing Thread Notes\n(none yet — this is the first checkpoint for this thread)");
  }

  sections.push(`## New Thread Activity\n${params.transcript}`);
  sections.push("Reply with the edits only.");
  return sections.join("\n\n");
}

async function resolveDistillConfig(params: {
  paseo: PaseoApi;
  configuredProvider: string;
  sourceProvider: string;
  sourceModel: string | null;
  cwd: string;
}): Promise<{ provider: string; modeId?: string; thinkingOptionId?: string }> {
  const { paseo, configuredProvider, sourceProvider, sourceModel, cwd } = params;
  const trimmedConfigured = configuredProvider.trim();
  const baseProvider = (trimmedConfigured || sourceProvider).split("/")[0] || "omp";

  let modeId: string | undefined;
  try {
    const modesRes = await paseo.providers.listModes(baseProvider, { cwd });
    const modes = modesRes.modes ?? [];
    for (const preferred of SAFE_MODE_PREFERENCE) {
      if (modes.some((m) => m.id === preferred)) {
        modeId = preferred;
        break;
      }
    }
  } catch {
    // Provider may not expose modes.
  }

  if (trimmedConfigured) {
    return { provider: trimmedConfigured, ...(modeId ? { modeId } : {}) };
  }

  try {
    const modelsRes = await paseo.providers.listModels(baseProvider, { cwd });
    const picked = pickFastDistillModel(baseProvider, modelsRes.models ?? [], sourceModel);
    return {
      provider: picked.provider,
      ...(modeId ? { modeId } : {}),
      ...(picked.thinkingOptionId ? { thinkingOptionId: picked.thinkingOptionId } : {}),
    };
  } catch {
    const fallback = sourceModel ? `${baseProvider}/${sourceModel}` : baseProvider;
    return { provider: fallback, ...(modeId ? { modeId } : {}) };
  }
}

export interface DistillResult {
  status: "distilled" | "skipped" | "error";
  reason?: string;
  maxSeq: number;
  streamNumber?: number;
  threadNumber?: number;
  updatedBrief?: boolean;
}

export async function distillAgentThread(params: {
  paseo: PaseoApi;
  store: StreamsStore;
  identity: ProjectIdentity;
  branchName: string;
  workspaceId: string;
  workspaceTitle: string;
  agentId: string;
  agentProvider: string;
  agentCwd: string;
  configuredProvider: string;
  afterSeq: number;
  markArchived?: boolean;
}): Promise<DistillResult> {
  const {
    paseo,
    store,
    identity,
    branchName,
    workspaceId,
    workspaceTitle,
    agentId,
    agentProvider,
    agentCwd,
    configuredProvider,
    afterSeq,
    markArchived = false,
  } = params;

  const storeDir = store.projectStoreDir(identity.storeSlug);
  const existingStream = await store.findStreamByWorkspace(storeDir, workspaceId);
  const currentBrief = existingStream
    ? (await store.readBrief(storeDir, existingStream.number)).content
    : "";
  const existingThreadDoc = existingStream
    ? await store.readThreadContent(storeDir, existingStream.number, agentId)
    : null;
  const persistedSeq =
    existingThreadDoc && existingThreadDoc.entry.originHost === getHostLabel()
      ? (existingThreadDoc.entry.lastDistilledSeq ?? 0)
      : 0;
  const effectiveAfterSeq = Math.max(afterSeq, persistedSeq);
  const expectedThreadUpdatedAt = existingThreadDoc?.entry.updatedAt ?? null;

  const timeline = await paseo.agents.ref(agentId).timeline.refetch({
    direction: "tail",
    limit: 40,
    wholeTurns: true,
  });

  const digest = formatTimelineDigest(timeline.entries, effectiveAfterSeq);
  if (digest.entryCount === 0) {
    return { status: "skipped", reason: "no-new-entries", maxSeq: Math.max(effectiveAfterSeq, digest.maxSeq) };
  }
  if (!isDigestSubstantive(digest)) {
    return { status: "skipped", reason: "trivial", maxSeq: Math.max(effectiveAfterSeq, digest.maxSeq) };
  }

  const distillConfig = await resolveDistillConfig({
    paseo,
    configuredProvider,
    sourceProvider: timeline.agent?.provider || agentProvider,
    sourceModel: timeline.agent?.model ?? null,
    cwd: agentCwd,
  });

  const userPrompt = buildDistillUserPrompt({
    projectName: identity.displayName,
    workspaceTitle,
    streamNumber: existingStream?.number ?? null,
    currentBrief,
    existingThread: existingThreadDoc
      ? {
          title: existingThreadDoc.entry.title,
          summary: existingThreadDoc.entry.summary,
          body: existingThreadDoc.entry.body,
        }
      : null,
    transcript: digest.text,
  });

  const handle = await paseo.agents.create({
    config: {
      provider: distillConfig.provider,
      ...(distillConfig.modeId ? { modeId: distillConfig.modeId } : {}),
      ...(distillConfig.thinkingOptionId
        ? { thinkingOptionId: distillConfig.thinkingOptionId }
        : {}),
      systemPrompt: DISTILL_SYSTEM_PROMPT,
      toolPolicy: {
        preapproved: [],
        unmatched: "deny",
        denyMessage: "Tools are disabled during background distillation. Reply with the edits only.",
      },
    },
    cwd: agentCwd,
    title: "Workstreams distiller",
    background: true,
    autoArchive: true,
    prompt: userPrompt,
  });

  let rawResponse = "";
  try {
    const finish = await handle.waitForFinish(DISTILL_TIMEOUT_MS);
    if (finish.status === "error" || finish.status === "timeout") {
      return {
        status: "error",
        reason: finish.error || `distiller ${finish.status}`,
        maxSeq: effectiveAfterSeq,
      };
    }
    rawResponse = finish.lastMessage ?? "";
    if (!rawResponse.trim()) {
      const distillerTimeline = await handle.timeline.refetch({ direction: "tail", limit: 6 });
      for (let i = distillerTimeline.entries.length - 1; i >= 0; i -= 1) {
        const item = distillerTimeline.entries[i]?.item;
        if (item?.type === "assistant_message" && item.text.trim()) {
          rawResponse = item.text;
          break;
        }
      }
    }
  } finally {
    await handle.archive().catch(() => {
      // autoArchive may already have archived this helper.
    });
  }

  const parsed = parseDistillationEdit(rawResponse);
  if (!parsed) {
    return { status: "error", reason: "invalid-response", maxSeq: effectiveAfterSeq };
  }
  if (parsed === "skip") {
    return { status: "skipped", reason: "model-skip", maxSeq: digest.maxSeq };
  }

  const saved = await store.upsertThreadCheckpoint({
    identity,
    branchName,
    workspaceId,
    workspaceTitle,
    agentId,
    title: parsed.title,
    summary: parsed.summary,
    notes: applyNotesEdit(existingThreadDoc?.entry.body ?? "", parsed),
    ...(markArchived ? { status: "archived" as const } : {}),
    expectedUpdatedAt: expectedThreadUpdatedAt,
    lastDistilledSeq: digest.maxSeq,
  });

  if (saved.skipped) {
    return {
      status: "skipped",
      reason: "superseded-by-newer-checkpoint",
      maxSeq: effectiveAfterSeq,
    };
  }

  let updatedBrief = false;
  if (parsed.brief) {
    const briefRes = await store.updateBrief({
      identity,
      branchName,
      workspaceId,
      workspaceTitle,
      content: parsed.brief,
      expectedContent: currentBrief,
    });
    updatedBrief = !briefRes.skipped;
  }

  return {
    status: "distilled",
    maxSeq: digest.maxSeq,
    streamNumber: saved.stream.number,
    threadNumber: saved.threadNumber,
    updatedBrief,
  };
}
