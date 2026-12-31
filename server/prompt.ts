import {
  formatStreamOutcome,
  type ScratchFile,
  type StreamMeta,
  type StreamSummary,
  type ThreadEntry,
} from "../shared/contracts";

const MAX_BRIEF_LINES = 60;
const MAX_PARENT_THREAD_LINES = 120;
const MAX_SIBLING_STREAMS = 8;

export interface ParentThreadContext {
  agentId: string;
  title: string | null;
  threadNumber: number | null;
  summary: string | null;
  notes: string | null;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

export function buildStreamSystemPrompt(params: {
  projectName: string;
  workspaceTitle: string;
  stream: StreamMeta | null;
  brief: string;
  scratchPath: string;
  scratchFiles: ScratchFile[];
  threads: ThreadEntry[];
  currentAgentId: string;
  siblingStreams: StreamSummary[];
  parentThread?: ParentThreadContext | null;
}): string {
  const {
    projectName,
    workspaceTitle,
    stream,
    brief,
    scratchPath,
    scratchFiles,
    threads,
    currentAgentId,
    siblingStreams,
    parentThread = null,
  } = params;
  const isSubagent = parentThread !== null;

  const lines: string[] = [];
  const streamOutcomeTag =
    stream?.resolution
      ? ` [${formatStreamOutcome(stream.status, stream.resolution, stream.supersededBy)}]`
      : "";
  const header = stream
    ? `# Streams Context — Stream #${stream.number}: ${stream.title}${streamOutcomeTag} (${projectName})`
    : `# Streams Context — ${workspaceTitle} (${projectName}, pending first artifact)`;
  lines.push(header);
  lines.push("");

  lines.push(`- **Shared scratch space (\`$STREAM_SCRATCH\`):** \`${scratchPath}\``);
  lines.push(
    "  - Put small, portable working artifacts here (NOT in the repo working tree) when they fit at least one of:",
  );
  lines.push("    - Files that need to be available across other machines");
  lines.push("    - Files that should be discoverable/usable by other people exploring the streams branch");
  lines.push(
    "    - Files the user will likely reference again later that do not belong in the repo (e.g. working `DESIGN.md`, spike plans, helper/repro scripts)",
  );
  lines.push("    - Files that agents in other threads will need or find useful to reference");
  lines.push(
    "  - **Do NOT put** cloned repositories, `node_modules`, build artifacts, large binaries/dumps, or throwaway single-turn scratch here — use `/tmp` or `local://` for those. Stream files are **never** a substitute for permanent repository docs (README, ADRs, architecture/user docs).",
  );
  if (!isSubagent) {
    lines.push(
      "  - Writing a file into `$STREAM_SCRATCH` or calling `stream_checkpoint` / `stream_brief_update` automatically materializes this stream.",
    );
  }

  const trimmedBrief = brief.trim();
  if (trimmedBrief) {
    lines.push("");
    lines.push("## Stream Brief");
    const briefLines = trimmedBrief.split(/\r?\n/);
    if (briefLines.length > MAX_BRIEF_LINES) {
      lines.push(...briefLines.slice(0, MAX_BRIEF_LINES));
      lines.push(`... (${briefLines.length - MAX_BRIEF_LINES} more lines truncated; keep brief.md concise)`);
    } else {
      lines.push(...briefLines);
    }
  }

  if (parentThread) {
    lines.push("");
    lines.push("## Parent Thread Context");
    if (parentThread.threadNumber !== null) {
      const numLabel = `t${String(parentThread.threadNumber).padStart(2, "0")}`;
      const titleLabel = parentThread.title ? ` (${parentThread.title})` : "";
      lines.push(
        `You are a subagent working under thread **${numLabel}**${titleLabel} [agentId=${parentThread.agentId}]. Do not create a separate thread; report outcomes back to your parent thread.`,
      );
      if (parentThread.summary) {
        lines.push(`- **Summary:** ${parentThread.summary}`);
      }
      const trimmedNotes = (parentThread.notes ?? "").trim();
      if (trimmedNotes) {
        lines.push("");
        const noteLines = trimmedNotes.split(/\r?\n/);
        if (noteLines.length > MAX_PARENT_THREAD_LINES) {
          lines.push(...noteLines.slice(0, MAX_PARENT_THREAD_LINES));
          lines.push(
            `... (${noteLines.length - MAX_PARENT_THREAD_LINES} more lines truncated; call \`stream_read_thread("${numLabel}")\` for full notes)`,
          );
        } else {
          lines.push(...noteLines);
        }
      }
    } else {
      const titleLabel = parentThread.title ? ` (${parentThread.title})` : "";
      lines.push(
        `You are a subagent working under parent tab${titleLabel} [agentId=${parentThread.agentId}]. That thread has not recorded a checkpoint yet; report outcomes back to your parent thread.`,
      );
    }
  }

  lines.push("");
  lines.push("## Scratch Files");
  if (scratchFiles.length === 0) {
    lines.push("- (empty)");
  } else {
    for (const file of scratchFiles.slice(0, 25)) {
      const localTag = file.localOnly ? " [local-only]" : "";
      lines.push(`- \`${file.relPath}\` (${formatBytes(file.size)}${localTag})`);
    }
    if (scratchFiles.length > 25) {
      lines.push(`- ... (${scratchFiles.length - 25} more files in $STREAM_SCRATCH)`);
    }
  }

  lines.push("");
  lines.push("## Threads in This Stream");
  if (threads.length === 0) {
    lines.push(
      isSubagent
        ? "- (no thread checkpoints recorded yet)"
        : "- (no checkpoints recorded yet — call `stream_checkpoint` when you reach a meaningful milestone or handoff)",
    );
  } else {
    for (const t of threads) {
      const isSelf = t.agentId === currentAgentId;
      const isParent = parentThread !== null && t.agentId === parentThread.agentId;
      const numLabel = `t${String(t.number).padStart(2, "0")}`;
      let stateTag: string;
      if (isSelf) {
        stateTag = "this tab";
      } else if (isParent) {
        stateTag = `parent thread: agentId=${t.agentId}`;
      } else if (t.reachability === "live") {
        stateTag = `live: agentId=${t.agentId}`;
      } else if (t.reachability === "archived") {
        stateTag = "archived";
      } else {
        stateTag = "notes-only";
      }
      const summary = t.summary ? ` — ${t.summary}` : "";
      lines.push(`- **${numLabel}** (${t.title}) [${stateTag}]${summary}`);
    }
    lines.push(
      "- Live sibling threads can be messaged via Paseo `send_agent_prompt`. Use `stream_read_thread` to read any thread's full continuation notes.",
    );
  }

  const otherStreams = siblingStreams
    .filter(
      (s) =>
        (!stream || s.number !== stream.number) &&
        s.resolution !== "abandoned" &&
        s.resolution !== "superseded",
    )
    .slice(0, MAX_SIBLING_STREAMS);
  if (otherStreams.length > 0) {
    lines.push("");
    lines.push("## Other Streams in This Project");
    for (const s of otherStreams) {
      const excerpt = s.briefExcerpt ? ` — ${s.briefExcerpt}` : "";
      const badge = formatStreamOutcome(s.status, s.resolution, s.supersededBy);
      lines.push(`- **#${s.number}** [${badge}] ${s.title}${excerpt}`);
    }
  }

  lines.push("");
  lines.push(
    isSubagent
      ? "Tools (read-only for subagents): `stream_read_thread` (read any thread's notes), `stream_inspect` (inspect another stream `#N`), `stream_search` (search active & archived streams in this project)."
      : "Tools: `stream_checkpoint` (record/update this thread's continuation notes), `stream_brief_update` (update this stream's current brief), `stream_set_resolution` (mark a stream completed/abandoned/superseded), `stream_read_thread` (read any thread's notes), `stream_inspect` (inspect another stream `#N`), `stream_search` (search active & archived streams in this project).",
  );

  return lines.join("\n");
}
