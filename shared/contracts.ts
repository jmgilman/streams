import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const streamsSettings = defineSettings({
  id: "streams",
  scope: "host",
  version: 1,
  schema: z.object({
    storeRoot: z.string().default("~/.streams"),
    scopeMode: z.enum(["allowlist", "all"]).default("allowlist"),
    allowedProjects: z.array(z.string()).default([]),
    branchPrefix: z.string().default("streams"),
    autoSync: z.boolean().default(true),
    autoDistill: z.boolean().default(true),
    distillProvider: z.string().default(""),
    maxSyncFileBytes: z.number().int().positive().default(2 * 1024 * 1024),
    /** Project roots whose new workspaces become isolated multi-repo checkouts. */
    composeProjects: z.array(z.string()).default([]),
    workspaceRoot: z.string().default("~/.streams/ws"),
  }),
});

export type StreamsSettingsValues = z.output<typeof streamsSettings.schema>;

export const ThreadReachabilitySchema = z.enum(["live", "archived", "notes-only"]);
export type ThreadReachability = z.output<typeof ThreadReachabilitySchema>;

export const StreamStatusSchema = z.enum(["active", "archived"]);
export type StreamStatus = z.output<typeof StreamStatusSchema>;

export const StreamResolutionSchema = z.enum(["completed", "abandoned", "superseded"]);
export type StreamResolution = z.output<typeof StreamResolutionSchema>;

export function formatStreamOutcome(
  status: StreamStatus,
  resolution?: StreamResolution | null,
  supersededBy?: number | null,
): string {
  if (resolution === "superseded") {
    return supersededBy ? `superseded by #${supersededBy}` : "superseded";
  }
  if (resolution === "completed") return "completed";
  if (resolution === "abandoned") return "abandoned";
  return status;
}

export const StreamMetaSchema = z.object({
  number: z.number().int().positive(),
  workspaceId: z.string(),
  title: z.string(),
  status: StreamStatusSchema,
  resolution: StreamResolutionSchema.nullable().optional(),
  supersededBy: z.number().int().positive().nullable().optional(),
  resolutionNote: z.string().nullable().optional(),
  originHost: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  archivedAt: z.string().nullable().optional(),
});
export type StreamMeta = z.output<typeof StreamMetaSchema>;

export const ThreadEntrySchema = z.object({
  number: z.number().int().positive(),
  agentId: z.string(),
  title: z.string(),
  summary: z.string(),
  originHost: z.string(),
  status: StreamStatusSchema,
  reachability: ThreadReachabilitySchema,
  createdAt: z.string(),
  updatedAt: z.string(),
  filePath: z.string(),
});
export type ThreadEntry = z.output<typeof ThreadEntrySchema>;

export const ScratchFileSchema = z.object({
  name: z.string(),
  relPath: z.string(),
  absPath: z.string(),
  size: z.number().int().nonnegative(),
  modifiedAt: z.string(),
  localOnly: z.boolean(),
});
export type ScratchFile = z.output<typeof ScratchFileSchema>;

export const StreamSummarySchema = z.object({
  number: z.number().int().positive(),
  workspaceId: z.string(),
  title: z.string(),
  status: StreamStatusSchema,
  resolution: StreamResolutionSchema.nullable().optional(),
  supersededBy: z.number().int().positive().nullable().optional(),
  updatedAt: z.string(),
  briefExcerpt: z.string(),
  threadCount: z.number().int().nonnegative(),
  scratchCount: z.number().int().nonnegative(),
});
export type StreamSummary = z.output<typeof StreamSummarySchema>;

export const WorkspaceStreamSnapshotSchema = z.object({
  enabled: z.boolean(),
  projectRoot: z.string().nullable(),
  projectKey: z.string().nullable(),
  projectName: z.string(),
  storeDir: z.string().nullable(),
  gitBranch: z.string().nullable(),
  hasRemote: z.boolean(),
  lastSyncWarning: z.string().nullable(),
  materialized: z.boolean(),
  stream: StreamMetaSchema.nullable(),
  brief: z.string(),
  briefPath: z.string().nullable(),
  scratchDir: z.string().nullable(),
  scratchFiles: z.array(ScratchFileSchema),
  threads: z.array(ThreadEntrySchema),
  siblingStreams: z.array(StreamSummarySchema),
});
export type WorkspaceStreamSnapshot = z.output<typeof WorkspaceStreamSnapshotSchema>;

export const StreamDetailSchema = z.object({
  projectRoot: z.string(),
  projectKey: z.string(),
  projectName: z.string(),
  stream: StreamMetaSchema,
  brief: z.string(),
  briefPath: z.string(),
  scratchDir: z.string(),
  scratchFiles: z.array(ScratchFileSchema),
  threads: z.array(ThreadEntrySchema),
  siblingStreams: z.array(StreamSummarySchema).optional(),
});
export type StreamDetail = z.output<typeof StreamDetailSchema>;

export const ProjectStreamsOverviewSchema = z.object({
  projectId: z.string().nullable(),
  projectRoot: z.string(),
  projectKey: z.string(),
  projectName: z.string(),
  enabled: z.boolean(),
  gitBranch: z.string().nullable(),
  hasRemote: z.boolean(),
  streams: z.array(StreamSummarySchema),
});
export type ProjectStreamsOverview = z.output<typeof ProjectStreamsOverviewSchema>;

export const getWorkspaceStreamRpc = defineRpc({
  name: "streams.get-workspace",
  input: z.object({ workspaceId: z.string() }),
  output: WorkspaceStreamSnapshotSchema,
});

export const getStreamDetailRpc = defineRpc({
  name: "streams.get-detail",
  input: z.object({
    projectKey: z.string(),
    streamNumber: z.number().int().positive(),
    workspaceId: z.string().optional(),
  }),
  output: StreamDetailSchema.nullable(),
});

export const listProjectsStreamsRpc = defineRpc({
  name: "streams.list-projects",
  input: z.object({
    query: z.string().optional(),
    includeArchived: z.boolean().optional(),
  }),
  output: z.object({
    projects: z.array(ProjectStreamsOverviewSchema),
  }),
});

export const createScratchFileRpc = defineRpc({
  name: "streams.create-scratch",
  input: z.object({
    workspaceId: z.string(),
    filename: z.string().min(1),
    initialContent: z.string().optional(),
  }),
  output: z.object({
    absPath: z.string(),
    streamNumber: z.number().int().positive(),
  }),
});

export const initStreamBriefRpc = defineRpc({
  name: "streams.init-brief",
  input: z.object({
    workspaceId: z.string(),
  }),
  output: z.object({
    briefPath: z.string(),
    streamNumber: z.number().int().positive(),
  }),
});

export const syncWorkspaceStreamRpc = defineRpc({
  name: "streams.sync-workspace",
  input: z.object({ workspaceId: z.string() }),
  output: z.object({
    status: z.enum(["synced", "local-only", "clean", "blocked", "error"]),
    message: z.string(),
  }),
});

export const setStreamResolutionRpc = defineRpc({
  name: "streams.set-resolution",
  input: z.object({
    projectKey: z.string().min(1),
    streamNumber: z.number().int().positive(),
    resolution: StreamResolutionSchema.nullable(),
    supersededBy: z.number().int().positive().nullable().optional(),
    note: z.string().nullable().optional(),
  }),
  output: z.object({
    stream: StreamMetaSchema,
  }),
});

export const watchWorkspaceStreamSub = defineSubscription({
  name: "streams.watch-workspace",
  input: z.object({ workspaceId: z.string() }),
  event: z.object({
    revision: z.number().int().nonnegative(),
  }),
});
