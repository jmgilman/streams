import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import { StreamResolutionSchema, formatStreamOutcome } from "../shared/contracts";
import type { ProjectIdentity } from "./git";
import type { LiveAgentIndex, StreamsStore } from "./store";

export interface StreamToolDeps {
  store: StreamsStore;
  identity: ProjectIdentity;
  getBranchName: () => Promise<string>;
  workspaceId: string;
  getWorkspaceTitle: () => Promise<string>;
  getLiveAgents: (targetWorkspaceId?: string) => Promise<LiveAgentIndex>;
  onMutated: (workspaceId: string, reason: string) => void;
  onManualCheckpoint?: (agentId: string) => void;
  readOnly?: boolean;
}

export function createStreamTools(deps: StreamToolDeps): AgentToolDefinition[] {
  const {
    store,
    identity,
    getBranchName,
    workspaceId,
    getWorkspaceTitle,
    getLiveAgents,
    onMutated,
    onManualCheckpoint,
    readOnly = false,
  } = deps;

  const checkpointTool = defineAgentTool({
    name: "stream_checkpoint",
    title: "Update Thread Checkpoint",
    description:
      "Save THIS tab's handoff notes (single-writer per tab) for a fresh agent, possibly on another machine, who cannot see this conversation. Saving REPLACES the previous notes, so start from them (read them with stream_read_thread if you no longer have them) and carry forward every item that still matters. Remove an item only when it is finished with no lasting consequence, no longer true, or replaced. Cover: decisions and limits the user set, with reasons; current state, and what was or was not verified; lessons learned and approaches that failed; open work, including anything that needs the user's approval.",
    input: z.object({
      title: z.string().min(1).optional().describe("Short descriptive title for this thread."),
      summary: z.string().min(1).describe("One-line summary of this thread's current state or outcome."),
      notes: z.string().min(1).describe("The full updated notes in markdown. Anything left out is lost."),
    }),
    async execute(input, ctx) {
      const [workspaceTitle, branchName] = await Promise.all([getWorkspaceTitle(), getBranchName()]);
      const title = input.title || ctx.agent.title || "Thread";
      const res = await store.upsertThreadCheckpoint({
        identity,
        branchName,
        workspaceId,
        workspaceTitle,
        agentId: ctx.agent.id,
        title,
        summary: input.summary,
        notes: input.notes,
      });
      onManualCheckpoint?.(ctx.agent.id);
      onMutated(workspaceId, `checkpoint s${res.stream.number}.t${res.threadNumber}`);
      return {
        text: `Updated Stream #${res.stream.number} thread t${String(res.threadNumber).padStart(2, "0")} (${res.filePath}).`,
        structuredContent: {
          streamNumber: res.stream.number,
          threadNumber: res.threadNumber,
          filePath: res.filePath,
        },
      };
    },
  });

  const briefUpdateTool = defineAgentTool({
    name: "stream_brief_update",
    title: "Update Stream Brief",
    description:
      "Replace the current stream's brief.md with the latest concise truth (goal, current status, key decisions, active blockers). Keep under 60 lines; rewrite rather than appending stale history.",
    input: z.object({
      content: z.string().min(1).describe("Full markdown content for brief.md (<= 60 lines)."),
    }),
    async execute(input) {
      const [workspaceTitle, branchName] = await Promise.all([getWorkspaceTitle(), getBranchName()]);
      const res = await store.updateBrief({
        identity,
        branchName,
        workspaceId,
        workspaceTitle,
        content: input.content,
      });
      onMutated(workspaceId, `brief s${res.stream.number}`);
      const warning = res.lineCount > 60 ? ` Note: ${res.lineCount} lines exceeds the 60-line target; keep brief.md tight.` : "";
      return {
        text: `Updated Stream #${res.stream.number} brief.md (${res.lineCount} lines).${warning}`,
        structuredContent: {
          streamNumber: res.stream.number,
          path: res.path,
          lineCount: res.lineCount,
        },
      };
    },
  });

  const setResolutionTool = defineAgentTool({
    name: "stream_set_resolution",
    title: "Set Stream Outcome",
    description:
      "Tag a stream's outcome (completed, abandoned, superseded, or null to clear) without altering its Paseo workspace status. Use when finishing, pivoting, or abandoning work so future agents do not treat obsolete streams as current truth.",
    input: z.object({
      resolution: StreamResolutionSchema.nullable().describe(
        "Outcome tag: 'completed', 'abandoned', 'superseded', or null to clear.",
      ),
      streamNumber: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Optional stream number; defaults to the current stream."),
      supersededBy: z
        .number()
        .int()
        .positive()
        .nullable()
        .optional()
        .describe("Stream number that replaces this stream (used when resolution is 'superseded')."),
      note: z
        .string()
        .nullable()
        .optional()
        .describe("Optional short one-line reason for the outcome."),
    }),
    async execute(input) {
      const storeDir = store.projectStoreDir(identity.storeSlug);
      let targetStreamNumber = input.streamNumber;
      if (!targetStreamNumber) {
        const [workspaceTitle, branchName] = await Promise.all([
          getWorkspaceTitle(),
          getBranchName(),
        ]);
        const materialized = await store.materializeStream({
          identity,
          branchName,
          workspaceId,
          title: workspaceTitle,
        });
        targetStreamNumber = materialized.number;
      }

      let updated;
      try {
        updated = await store.setStreamResolution({
          storeDir,
          streamNumber: targetStreamNumber,
          resolution: input.resolution,
          supersededBy: input.supersededBy,
          note: input.note,
        });
      } catch (err) {
        return {
          text: err instanceof Error ? err.message : String(err),
          isError: true,
        };
      }
      if (!updated) {
        return {
          text: `Stream #${targetStreamNumber} not found in ${identity.displayName}.`,
          isError: true,
        };
      }

      const label = formatStreamOutcome(updated.status, updated.resolution, updated.supersededBy);
      onMutated(updated.workspaceId, `resolution s${updated.number} (${label})`);
      return {
        text: `Stream #${updated.number} (${updated.title}) marked as ${label}.`,
        structuredContent: { stream: updated },
      };
    },
  });

  const readThreadTool = defineAgentTool({
    name: "stream_read_thread",
    title: "Read Thread Notes",
    description:
      "Read the full refined continuation notes for a thread by number (e.g. '1' or 't01') or title substring, in the current stream or another stream (#N).",
    input: z.object({
      thread: z.union([z.string(), z.number()]).describe("Thread number (e.g. 2 or 't02') or title fragment."),
      streamNumber: z.number().int().positive().optional().describe("Optional stream number; defaults to the current stream."),
    }),
    async execute(input) {
      const storeDir = store.projectStoreDir(identity.storeSlug);
      let targetStreamNumber = input.streamNumber;
      if (!targetStreamNumber) {
        const cur = await store.findStreamByWorkspace(storeDir, workspaceId);
        if (!cur) {
          return { text: "Current stream has no recorded threads yet." };
        }
        targetStreamNumber = cur.number;
      }

      const found = await store.readThreadContent(storeDir, targetStreamNumber, input.thread);
      if (!found) {
        return {
          text: `No thread matching "${input.thread}" found in Stream #${targetStreamNumber}.`,
          isError: true,
        };
      }
      return {
        text: `# Stream #${targetStreamNumber} · t${String(found.entry.number).padStart(2, "0")}: ${found.entry.title}\nFile: ${found.filePath}\nSummary: ${found.entry.summary}\n\n${found.entry.body}`,
        structuredContent: {
          streamNumber: targetStreamNumber,
          thread: found.entry,
          filePath: found.filePath,
        },
      };
    },
  });

  const inspectStreamTool = defineAgentTool({
    name: "stream_inspect",
    title: "Inspect Another Stream",
    description:
      "Inspect a stream by number (#N): returns its brief.md, thread list (with reachability), and scratch file paths.",
    input: z.object({
      streamNumber: z.number().int().positive().describe("Stream number to inspect (e.g. 16)."),
    }),
    async execute(input) {
      const storeDir = store.projectStoreDir(identity.storeSlug);
      const targetStream = (await store.listStreams(storeDir)).find(
        (s) => s.number === input.streamNumber,
      );
      if (!targetStream) {
        return { text: `Stream #${input.streamNumber} not found in ${identity.displayName}.`, isError: true };
      }
      const liveAgents = await getLiveAgents(targetStream.workspaceId);
      const detail = await store.getStreamDetail({
        storeDir,
        projectRoot: identity.repoRoot,
        projectKey: identity.projectKey,
        projectName: identity.displayName,
        streamNumber: input.streamNumber,
        liveAgents,
      });
      if (!detail) {
        return { text: `Stream #${input.streamNumber} not found in ${identity.displayName}.`, isError: true };
      }

      const outcomeLabel = formatStreamOutcome(
        detail.stream.status,
        detail.stream.resolution,
        detail.stream.supersededBy,
      );
      const statusBadge =
        detail.stream.resolution && detail.stream.status === "archived"
          ? `${detail.stream.status} · ${outcomeLabel}`
          : outcomeLabel;
      const lines: string[] = [
        `# Stream #${detail.stream.number}: ${detail.stream.title} [${statusBadge}]`,
        `Updated: ${detail.stream.updatedAt}`,
        `Scratch dir: ${detail.scratchDir}`,
      ];
      if (detail.stream.resolutionNote) {
        lines.push(`Outcome note: ${detail.stream.resolutionNote}`);
      }
      lines.push(
        "",
        "## Brief",
        detail.brief.trim() || "(empty)",
        "",
        "## Threads",
      );
      if (detail.threads.length === 0) {
        lines.push("- (none)");
      } else {
        for (const t of detail.threads) {
          const tag = t.reachability === "live" ? `live: agentId=${t.agentId}` : t.reachability;
          lines.push(`- t${String(t.number).padStart(2, "0")} ${t.title} [${tag}]${t.summary ? ` — ${t.summary}` : ""}`);
        }
      }
      lines.push("", "## Scratch Files");
      if (detail.scratchFiles.length === 0) {
        lines.push("- (none)");
      } else {
        for (const f of detail.scratchFiles) {
          lines.push(`- ${f.relPath} (${f.absPath})`);
        }
      }

      return { text: lines.join("\n"), structuredContent: detail };
    },
  });

  const searchStreamsTool = defineAgentTool({
    name: "stream_search",
    title: "Search Project Streams",
    description:
      "Search across active and archived streams (briefs, thread notes, and scratch files) in this project.",
    input: z.object({
      query: z.string().min(1).describe("Keywords to search for."),
      includeArchived: z.boolean().optional().describe("Include archived streams (default true)."),
      limit: z.number().int().min(1).max(50).optional().describe("Maximum hits to return (default 15)."),
    }),
    async execute(input) {
      const storeDir = store.projectStoreDir(identity.storeSlug);
      const hits = await store.searchStreams(storeDir, input.query, {
        includeArchived: input.includeArchived ?? true,
        limit: input.limit ?? 15,
      });
      if (hits.length === 0) {
        return { text: `No stream matches for "${input.query}" in ${identity.displayName}.` };
      }
      const lines = hits.map((h) => {
        const outcome = formatStreamOutcome(h.streamStatus, h.streamResolution, h.supersededBy);
        const badge =
          h.streamResolution && h.streamStatus === "archived"
            ? `${h.streamStatus} · ${outcome}`
            : outcome;
        return `- **Stream #${h.streamNumber}** [${badge}] (${h.streamTitle}) · ${h.kind}: \`${h.name}\` (${h.updatedAt.slice(0, 10)})\n  ${h.snippet}`;
      });
      return {
        text: lines.join("\n"),
        structuredContent: { hits },
      };
    },
  });

  if (readOnly) {
    return [readThreadTool, inspectStreamTool, searchStreamsTool];
  }
  return [
    checkpointTool,
    briefUpdateTool,
    setResolutionTool,
    readThreadTool,
    inspectStreamTool,
    searchStreamsTool,
  ];
}
