import { existsSync, watch, type FSWatcher } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  type ProjectStreamsOverview,
  type StreamsSettingsValues,
  type WorkspaceStreamSnapshot,
  createScratchFileRpc,
  getStreamDetailRpc,
  getWorkspaceStreamRpc,
  listProjectsStreamsRpc,
  streamsSettings,
  syncWorkspaceStreamRpc,
  watchWorkspaceStreamSub,
} from "./shared/contracts";
import { distillAgentThread } from "./server/distill";
import {
  type ProjectIdentity,
  detectGitLogin,
  resolveProjectIdentity,
  sanitizeBranchSegment,
} from "./server/git";
import { buildStreamSystemPrompt } from "./server/prompt";
import { type LiveAgentIndex, StreamsStore, formatStreamDir } from "./server/store";
import { createStreamTools } from "./server/tools";

const DEFAULT_SETTINGS: StreamsSettingsValues = streamsSettings.schema.parse({});
const SYNC_DEBOUNCE_MS = 15_000;
const DISTILL_DEBOUNCE_MS = 6_000;

interface WorkspaceInfo {
  workspaceId: string;
  projectId: string | null;
  projectRoot: string | null;
  projectName: string;
  cwd: string;
  title: string;
}

function normalizePath(p: string): string {
  return resolve(p).replace(/\/+$/, "");
}

export default function contribute(server: PluginServerContext) {
  const settingsHandle = server.registerSettings(streamsSettings);
  let currentSettings: StreamsSettingsValues = DEFAULT_SETTINGS;
  let store = new StreamsStore(currentSettings.storeRoot, currentSettings.maxSyncFileBytes);

  const revisionByWorkspace = new Map<string, number>();
  const subscribersByWorkspace = new Map<string, Set<(rev: number) => void>>();
  const watchersByWorkspace = new Map<string, FSWatcher[]>();
  const syncTimersByProject = new Map<string, NodeJS.Timeout>();
  const lastSyncWarningByProject = new Map<string, string | null>();
  const identityCache = new Map<string, ProjectIdentity>();
  const distillTimersByAgent = new Map<string, NodeJS.Timeout>();
  const distillInFlightByAgent = new Set<string>();
  const distillRerunByAgent = new Set<string>();
  const lastDistilledSeqByAgent = new Map<string, number>();
  const manualCheckpointThisTurn = new Set<string>();

  const applySettings = (values: StreamsSettingsValues) => {
    currentSettings = values;
    store = new StreamsStore(values.storeRoot, values.maxSyncFileBytes);
    identityCache.clear();
    for (const workspaceId of subscribersByWorkspace.keys()) {
      notifyWorkspace(workspaceId);
    }
  };

  void settingsHandle.read().then((state) => {
    if (state.status === "ready") applySettings(state.values);
  });

  const unsubSettings = settingsHandle.subscribe((state) => {
    if (state.status === "ready") applySettings(state.values);
  });

  function isProjectEnabled(projectRoot: string | null): boolean {
    if (!projectRoot) return false;
    if (currentSettings.scopeMode === "all") return true;
    const target = normalizePath(projectRoot);
    return currentSettings.allowedProjects.some((p) => normalizePath(p) === target);
  }

  async function getBranchName(): Promise<string> {
    const login = await detectGitLogin();
    const prefix = sanitizeBranchSegment(currentSettings.branchPrefix) || "streams";
    return `${prefix}/${login}`;
  }

  async function getIdentity(projectRoot: string, displayName?: string): Promise<ProjectIdentity> {
    const key = normalizePath(projectRoot);
    const cached = identityCache.get(key);
    if (cached && cached.remoteUrl) return cached;
    const resolved = await resolveProjectIdentity(key, displayName);
    if (resolved.remoteUrl) {
      identityCache.set(key, resolved);
    }
    return resolved;
  }

  async function resolveWorkspaceInfo(paseo: PaseoApi, workspaceId: string): Promise<WorkspaceInfo | null> {
    const wsList = await paseo.workspaces.list({ page: { limit: 200 } });
    const ws = wsList.entries.find((e) => e.id === workspaceId);
    if (!ws) return null;

    const projectRoot = ws.projectRootPath || ws.workspaceDirectory || null;
    const projectName = ws.projectDisplayName || (projectRoot ? basename(projectRoot) : "Workspace");
    const title = ws.title || ws.name || "Untitled workspace";
    return {
      workspaceId: ws.id,
      projectId: ws.projectId || null,
      projectRoot,
      projectName,
      cwd: ws.workspaceDirectory || ws.projectRootPath,
      title,
    };
  }

  async function getLiveAgentsIndex(paseo: PaseoApi, workspaceId?: string): Promise<LiveAgentIndex> {
    const byId = new Map<string, { id: string; archivedAt: string | null; title: string | null }>();
    try {
      const page = await paseo.agents.list({
        filter: workspaceId ? { workspaceId, includeArchived: true } : { includeArchived: true },
        page: { limit: 200 },
      });
      for (const entry of page.entries) {
        byId.set(entry.agent.id, {
          id: entry.agent.id,
          archivedAt: entry.agent.archivedAt ?? null,
          title: entry.agent.title ?? null,
        });
      }
    } catch (error) {
      console.error("[streams] failed listing agents:", error);
    }
    return { byId };
  }

  function notifyWorkspace(workspaceId: string): void {
    const nextRev = (revisionByWorkspace.get(workspaceId) ?? 0) + 1;
    revisionByWorkspace.set(workspaceId, nextRev);
    const subs = subscribersByWorkspace.get(workspaceId);
    if (!subs) return;
    for (const emit of subs) {
      emit(nextRev);
    }
  }

  function scheduleProjectSync(
    identity: ProjectIdentity,
    workspaceId: string,
    reason: string,
  ): void {
    if (!currentSettings.autoSync || !identity.remoteUrl) return;
    clearTimeout(syncTimersByProject.get(identity.projectKey));
    const timer = setTimeout(() => {
      syncTimersByProject.delete(identity.projectKey);
      void (async () => {
        try {
          const branchName = await getBranchName();
          const res = await store.syncProject({
            identity,
            branchName,
            commitMessage: `chore(streams): ${reason}`,
            push: true,
          });
          if (res.status === "blocked" || res.status === "error") {
            lastSyncWarningByProject.set(identity.projectKey, res.message);
            console.error(`[streams] sync warning (${identity.displayName}): ${res.message}`);
          } else {
            lastSyncWarningByProject.set(identity.projectKey, null);
          }
          notifyWorkspace(workspaceId);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          lastSyncWarningByProject.set(identity.projectKey, msg);
          console.error("[streams] background sync failed:", error);
        }
      })();
    }, SYNC_DEBOUNCE_MS);
    syncTimersByProject.set(identity.projectKey, timer);
  }

  function closeWatchers(workspaceId: string): void {
    const watchers = watchersByWorkspace.get(workspaceId);
    if (!watchers) return;
    for (const w of watchers) {
      try {
        w.close();
      } catch {
        // Ignore close errors.
      }
    }
    watchersByWorkspace.delete(workspaceId);
  }

  function ensureWorkspaceWatchers(params: {
    workspaceId: string;
    identity: ProjectIdentity;
    workspaceTitle: string;
    physicalScratchDir: string;
    streamDir: string | null;
  }): void {
    closeWatchers(params.workspaceId);
    const watchers: FSWatcher[] = [];

    const onDiskChange = () => {
      void (async () => {
        try {
          const branchName = await getBranchName();
          const promoted = await store.promoteIfStagingNonEmpty({
            identity: params.identity,
            branchName,
            workspaceId: params.workspaceId,
            title: params.workspaceTitle,
          });
          if (promoted && !params.streamDir) {
            const storeDir = store.projectStoreDir(params.identity.storeSlug);
            const nextStreamDir = join(storeDir, formatStreamDir(promoted.number));
            ensureWorkspaceWatchers({
              ...params,
              physicalScratchDir: join(nextStreamDir, "scratch"),
              streamDir: nextStreamDir,
            });
          }
          scheduleProjectSync(params.identity, params.workspaceId, `update scratch (${params.workspaceTitle})`);
        } catch (error) {
          console.error("[streams] watcher promotion failed:", error);
        } finally {
          notifyWorkspace(params.workspaceId);
        }
      })();
    };

    const dirs = params.streamDir
      ? [params.streamDir, params.physicalScratchDir, join(params.streamDir, "threads")]
      : [params.physicalScratchDir];

    for (const dir of dirs) {
      if (!existsSync(dir)) continue;
      try {
        const isScratch = dir === params.physicalScratchDir;
        watchers.push(watch(dir, { persistent: false, recursive: isScratch }, onDiskChange));
      } catch {
        // Directory may not be watchable yet.
      }
    }

    if (watchers.length > 0) {
      watchersByWorkspace.set(params.workspaceId, watchers);
    }
  }

  async function buildWorkspaceSnapshot(
    paseo: PaseoApi,
    workspaceId: string,
  ): Promise<WorkspaceStreamSnapshot> {
    const info = await resolveWorkspaceInfo(paseo, workspaceId);
    if (!info || !info.projectRoot) {
      return {
        enabled: false,
        projectRoot: null,
        projectKey: null,
        projectName: info?.projectName ?? "Workspace",
        storeDir: null,
        gitBranch: null,
        hasRemote: false,
        lastSyncWarning: null,
        materialized: false,
        stream: null,
        brief: "",
        briefPath: null,
        scratchDir: null,
        scratchFiles: [],
        threads: [],
        siblingStreams: [],
      };
    }

    const identity = await getIdentity(info.projectRoot, info.projectName);
    const enabled = isProjectEnabled(info.projectRoot);
    const branchName = await getBranchName();

    if (!enabled) {
      return {
        enabled: false,
        projectRoot: identity.repoRoot,
        projectKey: identity.projectKey,
        projectName: identity.displayName,
        storeDir: null,
        gitBranch: identity.remoteUrl ? branchName : null,
        hasRemote: Boolean(identity.remoteUrl),
        lastSyncWarning: null,
        materialized: false,
        stream: null,
        brief: "",
        briefPath: null,
        scratchDir: null,
        scratchFiles: [],
        threads: [],
        siblingStreams: [],
      };
    }

    const { storeDir, hasRemote } = await store.ensureProject(identity, branchName);
    await store.promoteIfStagingNonEmpty({
      identity,
      branchName,
      workspaceId,
      title: info.title,
    });
    await store.syncStreamTitle(storeDir, workspaceId, info.title);

    const { scratchLinkPath, physicalScratchDir, stream } = await store.ensureScratchPath(
      storeDir,
      workspaceId,
    );
    const liveAgents = await getLiveAgentsIndex(paseo, workspaceId);
    const scratchFiles = await store.listScratchFiles(physicalScratchDir);
    const siblingStreams = await store.listStreamSummaries(storeDir);

    let brief = "";
    let briefPath: string | null = null;
    let threads: WorkspaceStreamSnapshot["threads"] = [];
    let streamDir: string | null = null;

    if (stream) {
      streamDir = join(storeDir, formatStreamDir(stream.number));
      const briefRes = await store.readBrief(storeDir, stream.number);
      brief = briefRes.content;
      briefPath = briefRes.path;
      threads = await store.listThreads(storeDir, stream.number, liveAgents);
    }

    if (subscribersByWorkspace.has(workspaceId)) {
      ensureWorkspaceWatchers({
        workspaceId,
        identity,
        workspaceTitle: info.title,
        physicalScratchDir,
        streamDir,
      });
    }

    return {
      enabled: true,
      projectRoot: identity.repoRoot,
      projectKey: identity.projectKey,
      projectName: identity.displayName,
      storeDir,
      gitBranch: hasRemote ? branchName : null,
      hasRemote,
      lastSyncWarning: lastSyncWarningByProject.get(identity.projectKey) ?? null,
      materialized: Boolean(stream),
      stream,
      brief,
      briefPath,
      scratchDir: scratchLinkPath,
      scratchFiles,
      threads,
      siblingStreams,
    };
  }

  // --- Lifecycle hooks ---

  const removeOpenHook = server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    if (request.background || request.purpose !== "interactive" || !request.workspaceId) {
      return;
    }

    const info = await resolveWorkspaceInfo(paseo, request.workspaceId);
    if (!info || !info.projectRoot || !isProjectEnabled(info.projectRoot)) {
      return;
    }

    const identity = await getIdentity(info.projectRoot, info.projectName);
    const branchName = await getBranchName();
    const { storeDir } = await store.ensureProject(identity, branchName);

    await store.promoteIfStagingNonEmpty({
      identity,
      branchName,
      workspaceId: request.workspaceId,
      title: info.title,
    });
    await store.syncStreamTitle(storeDir, request.workspaceId, info.title);

    const { scratchLinkPath, physicalScratchDir, stream } = await store.ensureScratchPath(
      storeDir,
      request.workspaceId,
    );
    const scratchFiles = await store.listScratchFiles(physicalScratchDir);
    const liveAgents = await getLiveAgentsIndex(paseo, request.workspaceId);
    const threads = stream ? await store.listThreads(storeDir, stream.number, liveAgents) : [];
    const brief = stream ? (await store.readBrief(storeDir, stream.number)).content : "";
    const siblingStreams = await store.listStreamSummaries(storeDir);

    const prompt = buildStreamSystemPrompt({
      projectName: identity.displayName,
      workspaceTitle: info.title,
      stream,
      brief,
      scratchPath: scratchLinkPath,
      scratchFiles,
      threads,
      currentAgentId: request.agentId,
      siblingStreams,
    });

    const tools = createStreamTools({
      store,
      identity,
      branchName,
      workspaceId: request.workspaceId,
      getWorkspaceTitle: async () => (await resolveWorkspaceInfo(paseo, request.workspaceId!))?.title ?? info.title,
      getLiveAgents: () => getLiveAgentsIndex(paseo, request.workspaceId!),
      onManualCheckpoint: (agentId) => {
        manualCheckpointThisTurn.add(agentId);
      },
      onMutated: (wsId, reason) => {
        notifyWorkspace(wsId);
        scheduleProjectSync(identity, wsId, reason);
      },
    });

    return {
      ...request,
      env: {
        ...request.env,
        STREAM_SCRATCH: scratchLinkPath,
        STREAM_PROJECT: identity.projectKey,
        STREAM_WORKSPACE_ID: request.workspaceId,
        ...(stream ? { STREAM_NUMBER: String(stream.number) } : {}),
      },
      appendSystemPrompt: [...(request.appendSystemPrompt ?? []), prompt],
      tools: [...request.tools, ...tools],
    };
  });

  async function runDistillation(params: {
    paseo: PaseoApi;
    agent: {
      id: string;
      workspaceId: string;
      provider: string;
      cwd: string;
      title: string | null;
    };
    info: WorkspaceInfo;
    identity: ProjectIdentity;
    markArchived?: boolean;
  }): Promise<void> {
    const { paseo, agent, info, identity, markArchived = false } = params;
    if (distillInFlightByAgent.has(agent.id)) {
      distillRerunByAgent.add(agent.id);
      return;
    }

    distillInFlightByAgent.add(agent.id);
    try {
      const branchName = await getBranchName();
      const afterSeq = lastDistilledSeqByAgent.get(agent.id) ?? 0;
      const result = await distillAgentThread({
        paseo,
        store,
        identity,
        branchName,
        workspaceId: agent.workspaceId,
        workspaceTitle: info.title,
        agentId: agent.id,
        agentProvider: agent.provider,
        agentCwd: agent.cwd || info.cwd,
        agentTitle: agent.title,
        configuredProvider: currentSettings.distillProvider,
        afterSeq,
        markArchived,
      });

      if (result.maxSeq > afterSeq) {
        lastDistilledSeqByAgent.set(agent.id, result.maxSeq);
      }

      if (result.status === "distilled") {
        console.log(
          `[streams] distilled s${result.streamNumber}.t${result.threadNumber} (${agent.id.slice(0, 8)})${result.updatedBrief ? " + brief" : ""}`,
        );
        notifyWorkspace(agent.workspaceId);
        scheduleProjectSync(
          identity,
          agent.workspaceId,
          `distill s${result.streamNumber}.t${result.threadNumber}`,
        );
      } else if (result.status === "error") {
        console.error(
          `[streams] distillation failed for ${agent.id.slice(0, 8)}: ${result.reason ?? "unknown"}`,
        );
      }
    } catch (error) {
      console.error(`[streams] distillation error for ${agent.id.slice(0, 8)}:`, error);
    } finally {
      distillInFlightByAgent.delete(agent.id);
      if (distillRerunByAgent.delete(agent.id) && currentSettings.autoDistill) {
        void runDistillation({ paseo, agent, info, identity, markArchived });
      }
    }
  }

  function scheduleDistillation(params: {
    paseo: PaseoApi;
    agent: {
      id: string;
      workspaceId: string;
      provider: string;
      cwd: string;
      title: string | null;
    };
    info: WorkspaceInfo;
    identity: ProjectIdentity;
  }): void {
    clearTimeout(distillTimersByAgent.get(params.agent.id));
    const timer = setTimeout(() => {
      distillTimersByAgent.delete(params.agent.id);
      void runDistillation(params);
    }, DISTILL_DEBOUNCE_MS);
    distillTimersByAgent.set(params.agent.id, timer);
  }

  const removeTurnAfterHook = server.addHook("agent.turn.after", async ({ agent, outcome }, { paseo }) => {
    if (agent.background || !agent.workspaceId) return;
    const info = await resolveWorkspaceInfo(paseo, agent.workspaceId);
    if (!info || !info.projectRoot || !isProjectEnabled(info.projectRoot)) return;

    const identity = await getIdentity(info.projectRoot, info.projectName);
    const branchName = await getBranchName();
    const promoted = await store.promoteIfStagingNonEmpty({
      identity,
      branchName,
      workspaceId: agent.workspaceId,
      title: info.title,
    });
    if (promoted) {
      notifyWorkspace(agent.workspaceId);
      scheduleProjectSync(identity, agent.workspaceId, `materialize s${promoted.number}`);
    }

    if (outcome.kind !== "completed" || !currentSettings.autoDistill) return;

    if (manualCheckpointThisTurn.delete(agent.id)) {
      // Agent already wrote an explicit checkpoint this turn; advance watermark without duplicating work.
      try {
        const tail = await paseo.agents.ref(agent.id).timeline.refetch({ direction: "tail", limit: 1 });
        const maxSeq = tail.entries.reduce((max, e) => (e.seqEnd > max ? e.seqEnd : max), 0);
        if (maxSeq > (lastDistilledSeqByAgent.get(agent.id) ?? 0)) {
          lastDistilledSeqByAgent.set(agent.id, maxSeq);
        }
      } catch {
        // Ignore watermark update error.
      }
      return;
    }

    scheduleDistillation({
      paseo,
      agent: {
        id: agent.id,
        workspaceId: agent.workspaceId,
        provider: agent.provider,
        cwd: agent.cwd,
        title: agent.title,
      },
      info,
      identity,
    });
  });

  const removeAgentArchiveHook = server.addHook("agent.archive.after", async ({ agent }, { paseo }) => {
    clearTimeout(distillTimersByAgent.get(agent.id));
    distillTimersByAgent.delete(agent.id);
    if (agent.background || !agent.workspaceId) return;
    const info = await resolveWorkspaceInfo(paseo, agent.workspaceId);
    if (!info || !info.projectRoot || !isProjectEnabled(info.projectRoot)) return;

    const identity = await getIdentity(info.projectRoot, info.projectName);
    if (currentSettings.autoDistill && !manualCheckpointThisTurn.delete(agent.id)) {
      await runDistillation({
        paseo,
        agent: {
          id: agent.id,
          workspaceId: agent.workspaceId,
          provider: agent.provider,
          cwd: agent.cwd,
          title: agent.title,
        },
        info,
        identity,
        markArchived: true,
      });
    }

    const storeDir = store.projectStoreDir(identity.storeSlug);
    const changed = await store.markThreadArchived(storeDir, agent.workspaceId, agent.id);
    if (changed) {
      notifyWorkspace(agent.workspaceId);
      scheduleProjectSync(identity, agent.workspaceId, `archive thread ${agent.id.slice(0, 8)}`);
    }
  });

  const removeWorkspaceArchiveHook = server.addHook("workspace.archive.after", async ({ workspace }, { paseo }) => {
    closeWatchers(workspace.id);
    const projList = await paseo.projects.list();
    const proj = projList.projects.find((p) => p.projectId === workspace.projectId);
    const projectRoot = proj?.projectRootPath ?? workspace.cwd;
    if (!projectRoot || !isProjectEnabled(projectRoot)) return;

    const identity = await getIdentity(projectRoot, proj?.projectDisplayName);
    const archived = await store.archiveWorkspace({ identity, workspaceId: workspace.id });
    if (archived) {
      scheduleProjectSync(identity, workspace.id, `archive stream s${archived.number}`);
    }
  });

  // --- RPCs & Subscriptions ---

  server.handle(getWorkspaceStreamRpc, async ({ workspaceId }, { paseo }) =>
    buildWorkspaceSnapshot(paseo, workspaceId),
  );

  server.handle(getStreamDetailRpc, async ({ projectKey, streamNumber, workspaceId }, { paseo }) => {
    const projList = await paseo.projects.list();
    for (const proj of projList.projects) {
      const identity = await getIdentity(proj.projectRootPath, proj.projectDisplayName);
      if (identity.projectKey !== projectKey) continue;
      const storeDir = store.projectStoreDir(identity.storeSlug);
      const liveAgents = await getLiveAgentsIndex(paseo, workspaceId);
      return store.getStreamDetail({
        storeDir,
        projectRoot: identity.repoRoot,
        projectKey: identity.projectKey,
        projectName: identity.displayName,
        streamNumber,
        liveAgents,
      });
    }
    return null;
  });

  server.handle(listProjectsStreamsRpc, async ({ query, includeArchived = true }, { paseo }) => {
    const projList = await paseo.projects.list();
    const branchName = await getBranchName();
    const needle = (query ?? "").trim().toLowerCase();
    const projects: ProjectStreamsOverview[] = [];

    for (const proj of projList.projects) {
      const enabled = isProjectEnabled(proj.projectRootPath);
      const identity = await getIdentity(proj.projectRootPath, proj.projectDisplayName);
      const storeDir = store.projectStoreDir(identity.storeSlug);
      let streams = enabled || existsSync(storeDir) ? await store.listStreamSummaries(storeDir) : [];
      if (!includeArchived) {
        streams = streams.filter((s) => s.status !== "archived");
      }
      if (needle) {
        streams = streams.filter(
          (s) =>
            String(s.number).includes(needle) ||
            s.title.toLowerCase().includes(needle) ||
            s.briefExcerpt.toLowerCase().includes(needle),
        );
      }
      if (needle && streams.length === 0 && !identity.displayName.toLowerCase().includes(needle)) {
        continue;
      }
      projects.push({
        projectId: proj.projectId,
        projectRoot: identity.repoRoot,
        projectKey: identity.projectKey,
        projectName: identity.displayName,
        enabled,
        gitBranch: identity.remoteUrl ? branchName : null,
        hasRemote: Boolean(identity.remoteUrl),
        streams,
      });
    }

    projects.sort((a, b) => Number(b.enabled) - Number(a.enabled) || b.streams.length - a.streams.length);
    return { projects };
  });

  server.handle(createScratchFileRpc, async ({ workspaceId, filename, initialContent }, { paseo }) => {
    const info = await resolveWorkspaceInfo(paseo, workspaceId);
    if (!info || !info.projectRoot) {
      throw new Error(`Workspace ${workspaceId} has no project directory.`);
    }
    const identity = await getIdentity(info.projectRoot, info.projectName);
    const branchName = await getBranchName();
    const res = await store.createScratchFile({
      identity,
      branchName,
      workspaceId,
      workspaceTitle: info.title,
      filename,
      initialContent,
    });
    notifyWorkspace(workspaceId);
    scheduleProjectSync(identity, workspaceId, `add scratch/${filename}`);
    return { absPath: res.absPath, streamNumber: res.stream.number };
  });

  server.handle(syncWorkspaceStreamRpc, async ({ workspaceId }, { paseo }) => {
    const info = await resolveWorkspaceInfo(paseo, workspaceId);
    if (!info || !info.projectRoot) {
      return { status: "error" as const, message: "Workspace not found." };
    }
    const identity = await getIdentity(info.projectRoot, info.projectName);
    const branchName = await getBranchName();
    const res = await store.syncProject({
      identity,
      branchName,
      commitMessage: `chore(streams): manual sync (${info.title})`,
      push: true,
    });
    lastSyncWarningByProject.set(
      identity.projectKey,
      res.status === "blocked" || res.status === "error" ? res.message : null,
    );
    notifyWorkspace(workspaceId);
    return { status: res.status, message: res.message };
  });

  server.handle(watchWorkspaceStreamSub, async ({ workspaceId }, ctx) => {
    let subs = subscribersByWorkspace.get(workspaceId);
    if (!subs) {
      subs = new Set();
      subscribersByWorkspace.set(workspaceId, subs);
    }
    const emit = (revision: number) => {
      void ctx.push({ revision });
    };
    subs.add(emit);

    // Ensure disk watchers are attached for this workspace.
    try {
      await buildWorkspaceSnapshot(ctx.paseo, workspaceId);
    } catch (error) {
      console.error("[streams] watcher init error:", error);
    }

    return () => {
      const current = subscribersByWorkspace.get(workspaceId);
      if (!current) return;
      current.delete(emit);
      if (current.size === 0) {
        subscribersByWorkspace.delete(workspaceId);
        closeWatchers(workspaceId);
      }
    };
  });

  console.log("[streams] plugin server initialized");

  return () => {
    unsubSettings();
    removeOpenHook();
    removeTurnAfterHook();
    removeAgentArchiveHook();
    removeWorkspaceArchiveHook();
    for (const timer of syncTimersByProject.values()) {
      clearTimeout(timer);
    }
    syncTimersByProject.clear();
    for (const timer of distillTimersByAgent.values()) {
      clearTimeout(timer);
    }
    distillTimersByAgent.clear();
    for (const wsId of Array.from(watchersByWorkspace.keys())) {
      closeWatchers(wsId);
    }
  };
}
