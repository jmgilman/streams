import type { PluginHandlerContext } from "@getpaseo/plugin/server";

// Paseo only supplies @getpaseo/plugin to installed plugins. Importing these
// types from @getpaseo/client or @getpaseo/protocol works in this repo but
// fails to load once published.
export type PaseoApi = PluginHandlerContext["paseo"];

type AgentTimeline = ReturnType<PaseoApi["agents"]["ref"]>["timeline"];
export type AgentTimelineItem = Awaited<ReturnType<AgentTimeline["refetch"]>>["entries"][number]["item"];
