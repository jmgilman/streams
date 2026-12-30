import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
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
      "Record or update THIS tab's refined continuation notes (single-writer per tab). Include decisions, key findings, file/PR refs, and what a fresh agent on another machine needs to pick up from here.",
    input: z.object({
      title: z.string().min(1).optional().describe("Short descriptive title for this thread."),
      summary: z.string().min(1).describe("One-line summary of this thread's current state or outcome."),
      notes: z.string().min(1).describe("Refined markdown continuation notes for this thread."),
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

      const lines: string[] = [
        `# Stream #${detail.stream.number}: ${detail.stream.title} [${detail.stream.status}]`,
        `Updated: ${detail.stream.updatedAt}`,
        `Scratch dir: ${detail.scratchDir}`,
        "",
        "## Brief",
        detail.brief.trim() || "(empty)",
        "",
        "## Threads",
      ];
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
      const lines = hits.map(
        (h) =>
          `- **Stream #${h.streamNumber}** [${h.streamStatus}] (${h.streamTitle}) · ${h.kind}: \`${h.name}\` (${h.updatedAt.slice(0, 10)})\n  ${h.snippet}`,
      );
      return {
        text: lines.join("\n"),
        structuredContent: { hits },
      };
    },
  });

  if (readOnly) {
    return [readThreadTool, inspectStreamTool, searchStreamsTool];
  }
  return [checkpointTool, briefUpdateTool, readThreadTool, inspectStreamTool, searchStreamsTool];
}
