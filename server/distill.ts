import type { PaseoApi } from "@getpaseo/client";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import { z } from "zod";
import { type ProjectIdentity, getHostLabel } from "./git";
import type { StreamsStore } from "./store";

const MAX_DIGEST_CHARS = 16_000;
const MAX_USER_MSG_CHARS = 2_000;
const MAX_ASSISTANT_MSG_CHARS = 6_000;
const MIN_SUBSTANTIVE_ASSISTANT_CHARS = 120;
const DISTILL_TIMEOUT_MS = 90_000;

const FAST_MODEL_PATTERNS: readonly RegExp[] = [
  /gemini.*flash-lite/i,
  /claude-haiku-4-5/i,
  /claude-haiku/i,
  /flash/i,
  /mini/i,
];

const SAFE_MODE_PREFERENCE: readonly string[] = ["ask", "plan", "default"];

export const DistillationOutputSchema = z.object({
  skip: z.boolean().default(false),
  thread: z
    .object({
      title: z.string().min(1),
      summary: z.string().min(1),
      notes: z.string().min(1),
    })
    .optional(),
  brief: z.string().nullable().optional(),
});

export type DistillationOutput = z.output<typeof DistillationOutputSchema>;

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

function extractBalancedJsonObjects(text: string): string[] {
  const results: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === "}") {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && start !== -1) {
          results.push(text.slice(start, i + 1));
          start = -1;
        }
      }
    }
  }

  return results;
}

export function parseDistillationOutput(raw: string): DistillationOutput | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const candidates: string[] = [trimmed];
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*\r?\n?/i, "")
    .replace(/\r?\n?```\s*$/, "")
    .trim();
  if (unfenced && unfenced !== trimmed) {
    candidates.push(unfenced);
  }
  candidates.push(...extractBalancedJsonObjects(trimmed));

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      const validated = DistillationOutputSchema.safeParse(parsed);
      if (validated.success) return validated.data;
    } catch {
      // Try next candidate.
    }
  }

  return null;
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

const DISTILL_SYSTEM_PROMPT = `You are a silent background notes distiller for the Streams Paseo plugin.
Your ONLY job is to distill an agent thread's recent work into concise, portable continuation notes so a fresh agent (possibly on another machine) can pick up immediately.

Rules:
- NEVER call any tools. Do NOT read or modify files.
- Output ONLY a single valid JSON object matching the schema below — no surrounding prose.
- Be concrete and terse: exact file paths, symbols, findings, decisions, bugs, PRs/commits, and next steps. No filler or narration.
- "thread.title" MUST name THIS thread's specific task/topic (e.g. "Streams MVP code review", "Auth token refresh fix"). NEVER copy the parent Stream/Workspace title.
- If existing thread notes are provided, MERGE and REFINE them into a clean cumulative snapshot: preserve concise summaries of prior completed milestones/decisions from earlier in this thread while integrating the new turn's progress (only drop items that were superseded or invalidated).
- Set "skip": true ONLY if the turn was trivial chatter with no durable technical information.
- Set "brief" to an updated stream brief (<= 35 lines markdown: Goal, Status, Decisions, Blockers) ONLY if the stream-level status or decisions materially changed; otherwise set "brief": null.

Output JSON schema:
{
  "skip": false,
  "thread": {
    "title": "Short 3-7 word title for THIS thread's specific task",
    "summary": "Single crisp line (<= 160 chars) summarizing outcome/status",
    "notes": "## Summary\\n...\\n\\n## Key Findings / Changes\\n- ...\\n\\n## Next Steps\\n- ..."
  },
  "brief": null
}`;

function buildDistillUserPrompt(params: {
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
      `## Existing Thread Notes\nTitle: ${params.existingThread.title}\nSummary: ${params.existingThread.summary}\n\n${params.existingThread.body.trim()}`,
    );
  } else {
    sections.push("## Existing Thread Notes\n(none yet — this is the first checkpoint for this thread)");
  }

  sections.push(`## New Thread Activity\n${params.transcript}`);
  sections.push("Return ONLY the JSON object.");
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
  agentTitle: string | null;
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
    agentTitle,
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
        denyMessage: "Tools are disabled during background distillation. Output only the requested JSON object.",
      },
    },
    cwd: agentCwd,
    title: "Streams distiller",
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

  const parsed = parseDistillationOutput(rawResponse);
  if (!parsed) {
    return { status: "error", reason: "invalid-json", maxSeq: effectiveAfterSeq };
  }
  if (parsed.skip || !parsed.thread) {
    return { status: "skipped", reason: "model-skip", maxSeq: digest.maxSeq };
  }

  const saved = await store.upsertThreadCheckpoint({
    identity,
    branchName,
    workspaceId,
    workspaceTitle,
    agentId,
    title: parsed.thread.title.trim() || agentTitle || "Thread",
    summary: parsed.thread.summary.trim(),
    notes: parsed.thread.notes.trim(),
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
  if (parsed.brief && parsed.brief.trim()) {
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
