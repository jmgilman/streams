import { randomBytes } from "node:crypto";
import { existsSync, realpathSync, watch, type FSWatcher } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  type ProjectStreamsOverview,
  type StreamsSettingsValues,
  type WorkspaceStreamSnapshot,
  createScratchFileRpc,
  getStreamDetailRpc,
  getRepoDiffRpc,
  getWorkspacePullRequestsRpc,
  getWorkspaceReposRpc,
  getWorkspaceStreamRpc,
  initStreamBriefRpc,
  formatStreamOutcome,
  listProjectsStreamsRpc,
  refreshWorkspaceReposRpc,
  setStreamResolutionRpc,
  streamsSettings,
  syncWorkspaceStreamRpc,
  watchWorkspaceStreamSub,
} from "./shared/contracts";
import {
  composeWorkspace,
  composedStatus,
  decomposeWorkspace,
  detectProjectLayout,
  formatComposedPrompt,
  readManifest,
  syncComposedWorkspace,
} from "./server/compose";
import { distillAgentThread } from "./server/distill";
import { repoDiff, resolveRepoTargets, workspacePullRequests, workspaceRepoStates } from "./server/repos";
import {
  type ProjectIdentity,
  detectGitLogin,
  expandHome,
  resolveProjectIdentity,
  sanitizeBranchSegment,
} from "./server/git";
import { buildStreamSystemPrompt, type ParentThreadContext } from "./server/prompt";
import { type LiveAgentIndex, StreamsStore, formatStreamDir } from "./server/store";
import { createStreamTools } from "./server/tools";

const DEFAULT_SETTINGS: StreamsSettingsValues = streamsSettings.schema.parse({});
const SYNC_DEBOUNCE_MS = 15_000;
const DISTILL_DEBOUNCE_MS = 6_000;
const WATCHER_DEBOUNCE_MS = 350;

interface WorkspaceInfo {
  workspaceId: string;
  projectId: string | null;
  projectRoot: string | null;
  projectName: string;
  cwd: string;
  title: string;
}

function normalizePath(p: string): string {
  const resolved = resolve(expandHome(p));
  try {
    return realpathSync(resolved).replace(/\/+$/, "");
  } catch {
    return resolved.replace(/\/+$/, "");
  }
}

export default function contribute(server: PluginServerContext) {
  const settingsHandle = server.registerSettings(streamsSettings);
  let currentSettings: StreamsSettingsValues = DEFAULT_SETTINGS;
  const store = new StreamsStore(currentSettings.storeRoot, currentSettings.maxSyncFileBytes);

  const revisionByWorkspace = new Map<string, number>();
  const subscribersByWorkspace = new Map<string, Set<(rev: number) => void>>();
  const watchersByWorkspace = new Map<string, FSWatcher[]>();
  const watcherKeyByWorkspace = new Map<string, string>();
  const watcherDebounceByWorkspace = new Map<string, NodeJS.Timeout>();
  const watcherPendingSyncByWorkspace = new Map<string, boolean>();
  const syncTimersByProject = new Map<string, NodeJS.Timeout>();
  const lastSyncWarningByProject = new Map<string, string | null>();
  const identityCache = new Map<string, ProjectIdentity>();
  const distillTimersByAgent = new Map<string, NodeJS.Timeout>();
  const distillPromiseByAgent = new Map<string, Promise<void>>();
  const distillRerunArchivedByAgent = new Map<string, boolean>();
  const lastDistilledSeqByAgent = new Map<string, number>();
  const manualCheckpointThisTurn = new Set<string>();

  const applySettings = (values: StreamsSettingsValues) => {
    currentSettings = values;
    store.updateConfig(values.storeRoot, values.maxSyncFileBytes);
    identityCache.clear();
    for (const workspaceId of subscribersByWorkspace.keys()) {
      notifyWorkspace(workspaceId);
    }
  };

  const settingsReady = settingsHandle
    .read()
    .then((state) => {
      if (state.status === "ready") applySettings(state.values);
    })
    .catch((error) => {
      console.error("[streams] initial settings load failed:", error);
    });

  const unsubSettings = settingsHandle.subscribe((state) => {
    if (state.status === "ready") applySettings(state.values);
  });

  function isProjectEnabled(projectRoot: string | null, extraRoot?: string | null): boolean {
    if (!projectRoot && !extraRoot) return false;
    const targets = new Set<string>();
    if (projectRoot) targets.add(normalizePath(projectRoot));
    if (extraRoot) targets.add(normalizePath(extraRoot));
    if (currentSettings.scopeMode === "all") {
      return !currentSettings.excludedProjects.some((p) => targets.has(normalizePath(p)));
    }
    return currentSettings.allowedProjects.some((p) => targets.has(normalizePath(p)));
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
    let ws = await paseo.workspaces
      .ref(workspaceId)
      .refresh()
      .catch(() => null);

    if (!ws) {
      let cursor: string | undefined;
      for (let i = 0; i < 10; i += 1) {
        const wsList = await paseo.workspaces.list({
          page: { limit: 200, ...(cursor ? { cursor } : {}) },
        });
        ws = wsList.entries.find((e) => e.id === workspaceId) ?? null;
        if (ws || !wsList.pageInfo.hasMore || !wsList.pageInfo.nextCursor) break;
        cursor = wsList.pageInfo.nextCursor;
      }
    }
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
    const byId: LiveAgentIndex["byId"] = new Map();
    try {
      let cursor: string | undefined;
      for (let i = 0; i < 5; i += 1) {
        const page = await paseo.agents.list({
          filter: workspaceId ? { workspaceId, includeArchived: true } : { includeArchived: false },
          page: { limit: 200, ...(cursor ? { cursor } : {}) },
        });
        for (const entry of page.entries) {
          const rawParent = entry.agent.labels["paseo.parent-agent-id"]?.trim() ?? "";
          byId.set(entry.agent.id, {
            id: entry.agent.id,
            archivedAt: entry.agent.archivedAt ?? null,
            title: entry.agent.title ?? null,
            parentAgentId: rawParent || null,
          });
        }
        if (!page.pageInfo.hasMore || !page.pageInfo.nextCursor) break;
        cursor = page.pageInfo.nextCursor;
      }
    } catch (error) {
      console.error("[streams] failed listing agents:", error);
    }
    return { byId };
  }

  async function resolveRootParentAgentId(
    paseo: PaseoApi,
    agentId: string,
    directParentId: string | null,
    liveAgents: LiveAgentIndex,
  ): Promise<string | null> {
    const trimmedDirect = directParentId?.trim() || null;
    const firstParent = trimmedDirect ?? liveAgents.byId.get(agentId)?.parentAgentId ?? null;
    if (!firstParent) return null;

    let current = firstParent;
    const seen = new Set<string>([agentId, current]);
    for (let depth = 0; depth < 16; depth += 1) {
      let entry = liveAgents.byId.get(current);
      if (!entry) {
        const fetched = await paseo.agents
          .ref(current)
          .refresh()
          .catch(() => null);
        if (fetched) {
          const agentRecord = fetched.agent;
          const fetchedParent = agentRecord.labels["paseo.parent-agent-id"]?.trim() || null;
          entry = {
            id: agentRecord.id,
            archivedAt: agentRecord.archivedAt ?? null,
            title: agentRecord.title ?? null,
            parentAgentId: fetchedParent,
          };
          liveAgents.byId.set(agentRecord.id, entry);
        }
      }
      const next = entry?.parentAgentId ?? null;
      if (!next || seen.has(next)) break;
      seen.add(next);
      current = next;
    }
    return current;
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
          const toNotify = new Set<string>([workspaceId]);
          for (const item of res.renumbered ?? []) {
            toNotify.add(item.workspaceId);
          }
          for (const wsId of toNotify) {
            notifyWorkspace(wsId);
          }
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
    clearTimeout(watcherDebounceByWorkspace.get(workspaceId));
    watcherDebounceByWorkspace.delete(workspaceId);
    watcherPendingSyncByWorkspace.delete(workspaceId);
    watcherKeyByWorkspace.delete(workspaceId);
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
    const watchKey = `${params.streamDir ?? ""}|${params.physicalScratchDir}`;
    if (watcherKeyByWorkspace.get(params.workspaceId) === watchKey) {
      return;
    }

    closeWatchers(params.workspaceId);
    const watchers: FSWatcher[] = [];

    const triggerDebouncedChange = (shouldSync: boolean) => {
      if (shouldSync) {
        watcherPendingSyncByWorkspace.set(params.workspaceId, true);
      }
      clearTimeout(watcherDebounceByWorkspace.get(params.workspaceId));
      const timer = setTimeout(() => {
        watcherDebounceByWorkspace.delete(params.workspaceId);
        const pendingSync = watcherPendingSyncByWorkspace.get(params.workspaceId) ?? false;
        watcherPendingSyncByWorkspace.delete(params.workspaceId);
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
            if (pendingSync) {
              scheduleProjectSync(
                params.identity,
                params.workspaceId,
                `update scratch (${params.workspaceTitle})`,
              );
            }
          } catch (error) {
            console.error("[streams] watcher promotion failed:", error);
          } finally {
            notifyWorkspace(params.workspaceId);
          }
        })();
      }, WATCHER_DEBOUNCE_MS);
      watcherDebounceByWorkspace.set(params.workspaceId, timer);
    };

    const dirs = params.streamDir
      ? [params.streamDir, params.physicalScratchDir, join(params.streamDir, "threads")]
      : [params.physicalScratchDir];

    for (const dir of dirs) {
      if (!existsSync(dir)) continue;
      try {
        const isScratch = dir === params.physicalScratchDir;
        const isStreamRoot = dir === params.streamDir;
        watchers.push(
          watch(dir, { persistent: false, recursive: isScratch }, (_eventType, filename) => {
            // Only sync on direct user/agent edits to scratch or brief.md (avoid feedback loops from stream.json/threads).
            const isBrief = isStreamRoot && String(filename ?? "") === "brief.md";
            triggerDebouncedChange(isScratch || isBrief);
          }),
        );
      } catch {
        // Directory may not be watchable yet.
      }
    }

    if (watchers.length > 0) {
      watchersByWorkspace.set(params.workspaceId, watchers);
      watcherKeyByWorkspace.set(params.workspaceId, watchKey);
    }
  }

  async function buildWorkspaceSnapshot(
    paseo: PaseoApi,
    workspaceId: string,
  ): Promise<WorkspaceStreamSnapshot> {
    await settingsReady;
    const info = await resolveWorkspaceInfo(paseo, workspaceId);
    if (!info || !info.projectRoot) {
      closeWatchers(workspaceId);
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
    const enabled = isProjectEnabled(info.projectRoot, identity.repoRoot);
    const branchName = await getBranchName();

    if (!enabled) {
      closeWatchers(workspaceId);
      return {
        enabled: false,
        projectRoot: info.projectRoot,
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
    if (hasRemote) {
      void store
        .pullProjectIfStale({ identity, branchName })
        .then((res) => {
          if (res.updated) {
            const toNotify = new Set<string>([workspaceId]);
            for (const item of res.renumbered ?? []) {
              toNotify.add(item.workspaceId);
            }
            for (const wsId of toNotify) {
              notifyWorkspace(wsId);
            }
          }
        })
        .catch(() => undefined);
    }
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

  const removeWorkspaceCreateHook = server.addHook("workspace.create.before", async ({ request }, { paseo }) => {
    await settingsReady;
    if (currentSettings.composeProjects.length === 0) return;
    const source = request.source;
    const sourcePath = source.kind === "directory" ? source.path : source.cwd;
    const projList = await paseo.projects.list();
    const proj = projList.projects.find((p) =>
      source.projectId
        ? p.projectId === source.projectId
        : sourcePath !== undefined && normalizePath(p.projectRootPath) === normalizePath(sourcePath),
    );
    if (!proj) return;
    const root = normalizePath(proj.projectRootPath);
    if (!currentSettings.composeProjects.some((p) => normalizePath(expandHome(p)) === root)) return;

    const layout = await detectProjectLayout(root);
    if (source.kind === "directory") {
      // An explicit directory other than the project root is the caller's choice.
      if (normalizePath(source.path) !== root) return;
      // A git root can ask for isolation through a worktree workspace; a plain folder cannot.
      if (layout.rootIsRepo) return;
    }

    const projectSlug = sanitizeBranchSegment(proj.projectDisplayName || basename(root)) || "project";
    const wanted = source.kind === "worktree" ? source.worktreeSlug || source.branchName : undefined;
    const base = join(expandHome(currentSettings.workspaceRoot), projectSlug);
    let id = (wanted && sanitizeBranchSegment(wanted)) || randomBytes(3).toString("hex");
    while (existsSync(join(base, id))) id = `${id}-${randomBytes(2).toString("hex")}`;

    const manifest = await composeWorkspace({ layout, dest: join(base, id), id });
    console.log(`[streams] composed ${manifest.repos.length} repos into ${manifest.path}`);
    return {
      ...request,
      source: { kind: "directory" as const, path: manifest.path, projectId: proj.projectId },
      metadata: { ...request.metadata, "streams.composed": true },
    };
  });

  const removeOpenHook = server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    if (request.background || request.purpose !== "interactive" || !request.workspaceId) {
      return;
    }
    await settingsReady;

    const info = await resolveWorkspaceInfo(paseo, request.workspaceId);
    if (!info || !info.projectRoot) {
      return;
    }

    const manifest = info.cwd ? await readManifest(info.cwd) : null;
    const composedPrompt = manifest ? formatComposedPrompt(manifest, await composedStatus(manifest)) : null;

    const identity = await getIdentity(info.projectRoot, info.projectName);
    if (!isProjectEnabled(info.projectRoot, identity.repoRoot)) {
      if (!composedPrompt) return;
      return { ...request, appendSystemPrompt: [...(request.appendSystemPrompt ?? []), composedPrompt] };
    }

    const branchName = await getBranchName();
    const { storeDir, hasRemote } = await store.ensureProject(identity, branchName);
    if (hasRemote) {
      await store.pullProjectIfStale({ identity, branchName }).catch(() => undefined);
    }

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

    const directParentId = request.labels["paseo.parent-agent-id"]?.trim() || null;
    const rootParentAgentId = await resolveRootParentAgentId(
      paseo,
      request.agentId,
      directParentId,
      liveAgents,
    );
    let parentThread: ParentThreadContext | null = null;
    if (rootParentAgentId) {
      const matched = threads.find((t) => t.agentId === rootParentAgentId) ?? null;
      const content =
        stream && matched
          ? await store.readThreadContent(storeDir, stream.number, matched.number)
          : null;
      parentThread = {
        agentId: rootParentAgentId,
        title: matched?.title ?? liveAgents.byId.get(rootParentAgentId)?.title ?? null,
        threadNumber: matched?.number ?? null,
        summary: matched?.summary ?? null,
        notes: content?.entry.body ?? null,
      };
    }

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
      parentThread,
    });

    const tools = createStreamTools({
      store,
      identity,
      getBranchName,
      workspaceId: request.workspaceId,
      getWorkspaceTitle: async () => (await resolveWorkspaceInfo(paseo, request.workspaceId!))?.title ?? info.title,
      getLiveAgents: (targetWorkspaceId) =>
        getLiveAgentsIndex(paseo, targetWorkspaceId ?? request.workspaceId!),
      onManualCheckpoint: (agentId) => {
        manualCheckpointThisTurn.add(agentId);
        clearTimeout(distillTimersByAgent.get(agentId));
        distillTimersByAgent.delete(agentId);
      },
      onMutated: (wsId, reason) => {
        notifyWorkspace(wsId);
        scheduleProjectSync(identity, wsId, reason);
      },
      readOnly: rootParentAgentId !== null,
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
      appendSystemPrompt: [
        ...(request.appendSystemPrompt ?? []),
        prompt,
        ...(composedPrompt ? [composedPrompt] : []),
      ],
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
    const inFlight = distillPromiseByAgent.get(agent.id);
    if (inFlight) {
      const prevArchived = distillRerunArchivedByAgent.get(agent.id) ?? false;
      distillRerunArchivedByAgent.set(agent.id, prevArchived || markArchived);
      await inFlight;
      return;
    }

    const runPromise = (async () => {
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
        distillPromiseByAgent.delete(agent.id);
      }

      if (distillRerunArchivedByAgent.has(agent.id)) {
        const rerunArchived = distillRerunArchivedByAgent.get(agent.id) ?? false;
        distillRerunArchivedByAgent.delete(agent.id);
        if (currentSettings.autoDistill) {
          await runDistillation({ paseo, agent, info, identity, markArchived: markArchived || rerunArchived });
        }
      }
    })();

    distillPromiseByAgent.set(agent.id, runPromise);
    await runPromise;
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
    const hadManualCheckpoint = manualCheckpointThisTurn.delete(agent.id);
    if (agent.background || !agent.workspaceId) return;
    await settingsReady;
    const info = await resolveWorkspaceInfo(paseo, agent.workspaceId);
    if (!info || !info.projectRoot) return;

    const identity = await getIdentity(info.projectRoot, info.projectName);
    if (!isProjectEnabled(info.projectRoot, identity.repoRoot)) return;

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

    if (agent.parentAgentId) return;

    if (hadManualCheckpoint) {
      // Agent already wrote an explicit checkpoint this turn; cancel any pending distill and advance watermark
      // regardless of turn outcome so the manually checkpointed work is not re-distilled later.
      clearTimeout(distillTimersByAgent.get(agent.id));
      distillTimersByAgent.delete(agent.id);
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

    if (outcome.kind !== "completed" || !currentSettings.autoDistill) return;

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
    const hadManualCheckpoint = manualCheckpointThisTurn.delete(agent.id);
    if (agent.background || agent.parentAgentId || !agent.workspaceId) return;
    await settingsReady;
    const info = await resolveWorkspaceInfo(paseo, agent.workspaceId);
    if (!info || !info.projectRoot) return;

    const identity = await getIdentity(info.projectRoot, info.projectName);
    if (!isProjectEnabled(info.projectRoot, identity.repoRoot)) return;

    if (currentSettings.autoDistill && !hadManualCheckpoint) {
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
    lastDistilledSeqByAgent.delete(agent.id);
    distillRerunArchivedByAgent.delete(agent.id);
    if (changed) {
      notifyWorkspace(agent.workspaceId);
      scheduleProjectSync(identity, agent.workspaceId, `archive thread ${agent.id.slice(0, 8)}`);
    }
  });

  const removeWorkspaceArchiveHook = server.addHook("workspace.archive.after", async ({ workspace }, { paseo }) => {
    closeWatchers(workspace.id);
    revisionByWorkspace.delete(workspace.id);
    await settingsReady;
    const decomposed = await decomposeWorkspace(workspace.cwd).catch((error) => {
      console.error("[streams] decompose failed:", error);
      return null;
    });
    if (decomposed) {
      const kept = decomposed.kept.map((k) => `${k.rel} (${k.reason})`).join(", ");
      console.log(
        `[streams] decomposed ${workspace.cwd}: removed ${decomposed.removed.length} worktrees` +
          (kept ? `; kept ${kept}` : "") +
          (decomposed.rescued.length ? `; rescued ${decomposed.rescued.map((r) => r.rel).join(", ")}` : ""),
      );
    }
    const projList = await paseo.projects.list();
    const proj = projList.projects.find((p) => p.projectId === workspace.projectId);
    const projectRoot = proj?.projectRootPath ?? workspace.cwd;
    if (!projectRoot) return;

    const identity = await getIdentity(projectRoot, proj?.projectDisplayName);
    if (!isProjectEnabled(projectRoot, identity.repoRoot)) return;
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
    await settingsReady;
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
    await settingsReady;
    const projList = await paseo.projects.list();
    const branchName = await getBranchName();
    const needle = (query ?? "").trim().toLowerCase();
    const projects: ProjectStreamsOverview[] = [];

    for (const proj of projList.projects) {
      const identity = await getIdentity(proj.projectRootPath, proj.projectDisplayName);
      const enabled = isProjectEnabled(proj.projectRootPath, identity.repoRoot);
      const storeDir = store.projectStoreDir(identity.storeSlug);
      let streams = enabled || existsSync(storeDir) ? await store.listStreamSummaries(storeDir) : [];
      if (!includeArchived) {
        streams = streams.filter((s) => s.status !== "archived");
      }
      if (needle) {
        const strippedHash = needle.replace(/^#/, "");
        const strippedZeros = strippedHash.replace(/^0+(?=\d)/, "");
        streams = streams.filter((s) => {
          const numStr = String(s.number);
          const paddedNum = numStr.padStart(3, "0");
          const outcome = formatStreamOutcome(s.status, s.resolution, s.supersededBy).toLowerCase();
          return (
            (strippedZeros.length > 0 && numStr.includes(strippedZeros)) ||
            (strippedHash.length > 0 && paddedNum.includes(strippedHash)) ||
            s.title.toLowerCase().includes(needle) ||
            s.briefExcerpt.toLowerCase().includes(needle) ||
            outcome.includes(needle)
          );
        });
      }
      if (needle && streams.length === 0 && !identity.displayName.toLowerCase().includes(needle)) {
        continue;
      }
      projects.push({
        projectId: proj.projectId,
        projectRoot: proj.projectRootPath,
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
    await settingsReady;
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

  server.handle(initStreamBriefRpc, async ({ workspaceId }, { paseo }) => {
    await settingsReady;
    const info = await resolveWorkspaceInfo(paseo, workspaceId);
    if (!info || !info.projectRoot) {
      throw new Error(`Workspace ${workspaceId} has no project directory.`);
    }
    const identity = await getIdentity(info.projectRoot, info.projectName);
    const branchName = await getBranchName();
    const stream = await store.materializeStream({
      identity,
      branchName,
      workspaceId,
      title: info.title,
    });
    const storeDir = store.projectStoreDir(identity.storeSlug);
    const brief = await store.readBrief(storeDir, stream.number);
    notifyWorkspace(workspaceId);
    scheduleProjectSync(identity, workspaceId, `init brief s${stream.number}`);
    return { briefPath: brief.path, streamNumber: stream.number };
  });

  server.handle(setStreamResolutionRpc, async (input, { paseo }) => {
    await settingsReady;
    const projList = await paseo.projects.list();
    for (const proj of projList.projects) {
      const identity = await getIdentity(proj.projectRootPath, proj.projectDisplayName);
      if (identity.projectKey !== input.projectKey) continue;
      const storeDir = store.projectStoreDir(identity.storeSlug);
      const updated = await store.setStreamResolution({
        storeDir,
        streamNumber: input.streamNumber,
        resolution: input.resolution,
        supersededBy: input.supersededBy,
        note: input.note,
      });
      if (!updated) {
        throw new Error(`Stream #${input.streamNumber} not found in ${identity.displayName}.`);
      }
      const label = formatStreamOutcome(updated.status, updated.resolution, updated.supersededBy);
      notifyWorkspace(updated.workspaceId);
      scheduleProjectSync(identity, updated.workspaceId, `resolution s${updated.number} (${label})`);
      return { stream: updated };
    }
    throw new Error(`Project ${input.projectKey} not found.`);
  });

  server.handle(syncWorkspaceStreamRpc, async ({ workspaceId }, { paseo }) => {
    await settingsReady;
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
    const toNotify = new Set<string>([workspaceId]);
    for (const item of res.renumbered ?? []) {
      toNotify.add(item.workspaceId);
    }
    for (const wsId of toNotify) {
      notifyWorkspace(wsId);
    }
    return { status: res.status, message: res.message };
  });

  async function repoTargetsFor(paseo: PaseoApi, workspaceId: string) {
    const info = await resolveWorkspaceInfo(paseo, workspaceId);
    return info?.cwd ? resolveRepoTargets(info.cwd) : null;
  }

  server.handle(getWorkspaceReposRpc, async ({ workspaceId }, { paseo }) => {
    const targets = await repoTargetsFor(paseo, workspaceId);
    if (!targets) return { root: null, composed: false, repos: [] };
    return { root: targets.root, composed: targets.composed, repos: await workspaceRepoStates(targets) };
  });

  server.handle(refreshWorkspaceReposRpc, async ({ workspaceId }, { paseo }) => {
    const info = await resolveWorkspaceInfo(paseo, workspaceId);
    // Any other multi-repo directory is scanned on every read, so there is nothing to bring up to date.
    const report = info?.cwd ? await syncComposedWorkspace(info.cwd) : null;
    if (report && report.added.length + report.linked.length > 0) {
      console.log(`[streams] refreshed ${info!.cwd}: added ${report.added.join(", ") || "no repos"}; linked ${report.linked.join(", ") || "nothing"}`);
    }
    return { added: report?.added ?? [], skipped: report?.skipped ?? [] };
  });

  server.handle(getWorkspacePullRequestsRpc, async ({ workspaceId }, { paseo }) => {
    const targets = await repoTargetsFor(paseo, workspaceId);
    return { pullRequests: targets ? await workspacePullRequests(targets) : {} };
  });

  server.handle(getRepoDiffRpc, async ({ workspaceId, repo, path, scope }, { paseo }) => {
    const targets = await repoTargetsFor(paseo, workspaceId);
    const target = targets?.repos.find((t) => t.rel === repo);
    if (!target) throw new Error(`no repository "${repo}" in this workspace`);
    return { dir: target.dir, ...(await repoDiff(target, path, scope)) };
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
    removeWorkspaceCreateHook();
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
