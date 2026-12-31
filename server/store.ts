import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import type {
  ScratchFile,
  StreamDetail,
  StreamMeta,
  StreamResolution,
  StreamSummary,
  ThreadEntry,
  ThreadReachability,
} from "../shared/contracts";
import {
  type ProjectIdentity,
  type PullResult,
  type SyncResult,
  ensureOrphanStore,
  expandHome,
  getHostLabel,
  isLocalOnlyScratchPath,
  pullOrphanStore,
  syncOrphanStore,
} from "./git";

export interface LiveAgentIndex {
  byId: Map<
    string,
    { id: string; archivedAt: string | null; title: string | null; parentAgentId?: string | null }
  >;
}

export interface SearchHit {
  streamNumber: number;
  streamTitle: string;
  streamStatus: "active" | "archived";
  streamResolution: StreamResolution | null;
  supersededBy: number | null;
  updatedAt: string;
  kind: "brief" | "thread" | "scratch";
  name: string;
  filePath: string;
  snippet: string;
}

interface ParsedThreadFile {
  number: number;
  agentId: string;
  title: string;
  summary: string;
  originHost: string;
  status: "active" | "archived";
  createdAt: string;
  updatedAt: string;
  lastDistilledSeq?: number;
  body: string;
}

export function formatStreamDir(num: number): string {
  return String(num).padStart(3, "0");
}

export function formatThreadFile(num: number): string {
  return `${String(num).padStart(2, "0")}.md`;
}

function parseStreamNumber(dirName: string): number | null {
  if (!/^\d{3,}$/.test(dirName)) return null;
  const n = Number.parseInt(dirName, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parseThreadNumber(fileName: string): number | null {
  const m = /^(\d{2,})\.md$/.exec(fileName);
  if (!m) return null;
  const n = Number.parseInt(m[1], 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function serializeThreadFile(data: ParsedThreadFile): string {
  const fmLines = [
    "---",
    `number: ${data.number}`,
    `agentId: ${JSON.stringify(data.agentId)}`,
    `title: ${JSON.stringify(data.title)}`,
    `summary: ${JSON.stringify(data.summary)}`,
    `originHost: ${JSON.stringify(data.originHost)}`,
    `status: ${JSON.stringify(data.status)}`,
    `createdAt: ${JSON.stringify(data.createdAt)}`,
    `updatedAt: ${JSON.stringify(data.updatedAt)}`,
  ];
  if (typeof data.lastDistilledSeq === "number" && data.lastDistilledSeq > 0) {
    fmLines.push(`lastDistilledSeq: ${data.lastDistilledSeq}`);
  }
  fmLines.push("---");
  const fm = fmLines.join("\n");
  const cleanBody = data.body.trim();
  return cleanBody ? `${fm}\n\n${cleanBody}\n` : `${fm}\n`;
}

export function parseThreadMarkdown(raw: string, fallbackNumber: number): ParsedThreadFile {
  const meta: Record<string, string> = {};
  let body = raw;
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (match) {
    body = match[2].trim();
    for (const line of match[1].split(/\r?\n/)) {
      const idx = line.indexOf(":");
      if (idx === -1) continue;
      const key = line.slice(0, idx).trim();
      const rawVal = line.slice(idx + 1).trim();
      try {
        meta[key] = String(JSON.parse(rawVal));
      } catch {
        meta[key] = rawVal;
      }
    }
  }
  const parsedNum = Number.parseInt(meta.number ?? "", 10);
  const parsedSeq = Number.parseInt(meta.lastDistilledSeq ?? "", 10);
  return {
    number: Number.isFinite(parsedNum) && parsedNum > 0 ? parsedNum : fallbackNumber,
    agentId: meta.agentId ?? "",
    title: meta.title || `Thread ${fallbackNumber}`,
    summary: meta.summary ?? "",
    originHost: meta.originHost || "unknown",
    status: meta.status === "archived" ? "archived" : "active",
    createdAt: meta.createdAt || new Date(0).toISOString(),
    updatedAt: meta.updatedAt || new Date(0).toISOString(),
    ...(Number.isFinite(parsedSeq) && parsedSeq > 0 ? { lastDistilledSeq: parsedSeq } : {}),
    body,
  };
}

function briefExcerpt(brief: string): string {
  const lines = brief
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));
  const joined = lines.slice(0, 2).join(" ");
  return joined.length > 160 ? `${joined.slice(0, 157)}...` : joined;
}

function sanitizeFilename(input: string): string {
  const cleaned = input.trim().replace(/^\/+/, "").replaceAll("\\", "/");
  const segments = cleaned.split("/");
  if (!cleaned || segments.some((s) => s === "" || s === "." || s === "..")) {
    throw new Error(`Invalid scratch filename: ${input}`);
  }
  return cleaned;
}

async function replaceSymlink(linkPath: string, targetPath: string): Promise<void> {
  await mkdir(resolve(linkPath, ".."), { recursive: true });
  const tmpLink = `${linkPath}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
  try {
    await symlink(targetPath, tmpLink);
    await rename(tmpLink, linkPath);
  } catch (error) {
    await unlink(tmpLink).catch(() => {});
    throw error;
  }
}

async function moveDirContents(srcDir: string, destDir: string): Promise<void> {
  if (!existsSync(srcDir)) return;
  await mkdir(destDir, { recursive: true });
  const entries = await readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    await rename(join(srcDir, entry.name), join(destDir, entry.name));
  }
}

export class StreamsStore {
  private _rootDir: string;
  private _maxSyncFileBytes: number;
  private readonly projectLocks = new Map<string, Promise<unknown>>();
  private readonly lastPullAtByStore = new Map<string, number>();
  private readonly pullInFlightByStore = new Map<string, Promise<PullResult>>();

  constructor(storeRoot: string, maxSyncFileBytes = 2 * 1024 * 1024) {
    this._rootDir = expandHome(storeRoot);
    this._maxSyncFileBytes = maxSyncFileBytes;
  }

  get rootDir(): string {
    return this._rootDir;
  }

  get maxSyncFileBytes(): number {
    return this._maxSyncFileBytes;
  }

  updateConfig(storeRoot: string, maxSyncFileBytes: number): void {
    this._rootDir = expandHome(storeRoot);
    this._maxSyncFileBytes = maxSyncFileBytes;
  }

  projectStoreDir(storeSlug: string): string {
    return join(this.rootDir, "projects", storeSlug);
  }

  stagingScratchDir(workspaceId: string): string {
    return join(this.rootDir, ".staging", workspaceId, "scratch");
  }

  activeScratchLink(workspaceId: string): string {
    return join(this.rootDir, "active", workspaceId, "scratch");
  }

  private withProjectLock<T>(projectKey: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.projectLocks.get(projectKey) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    const cleanup = next.finally(() => {
      if (this.projectLocks.get(projectKey) === cleanup) {
        this.projectLocks.delete(projectKey);
      }
    });
    this.projectLocks.set(projectKey, cleanup);
    return next;
  }

  async ensureProject(
    identity: ProjectIdentity,
    branchName: string,
  ): Promise<{ storeDir: string; hasGit: boolean; hasRemote: boolean }> {
    const storeDir = this.projectStoreDir(identity.storeSlug);
    const res = await this.withProjectLock(storeDir, () =>
      ensureOrphanStore({ storeDir, identity, branchName }),
    );
    return { storeDir, ...res };
  }

  async ensureScratchPath(storeDir: string, workspaceId: string): Promise<{
    scratchLinkPath: string;
    physicalScratchDir: string;
    stream: StreamMeta | null;
  }> {
    return this.withProjectLock(storeDir, async () => {
      const existing = await this.findStreamByWorkspace(storeDir, workspaceId);
      const linkPath = this.activeScratchLink(workspaceId);
      if (existing) {
        const physical = join(storeDir, formatStreamDir(existing.number), "scratch");
        await mkdir(physical, { recursive: true });
        await replaceSymlink(linkPath, physical);
        return { scratchLinkPath: linkPath, physicalScratchDir: physical, stream: existing };
      }

      const staging = this.stagingScratchDir(workspaceId);
      await mkdir(staging, { recursive: true });
      await replaceSymlink(linkPath, staging);
      return { scratchLinkPath: linkPath, physicalScratchDir: staging, stream: null };
    });
  }

  async listStreams(storeDir: string): Promise<StreamMeta[]> {
    if (!existsSync(storeDir)) return [];
    const entries = await readdir(storeDir, { withFileTypes: true });
    const streams: StreamMeta[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const num = parseStreamNumber(entry.name);
      if (num === null) continue;
      const metaPath = join(storeDir, entry.name, "stream.json");
      if (!existsSync(metaPath)) continue;
      try {
        const parsed = JSON.parse(await readFile(metaPath, "utf8")) as StreamMeta;
        streams.push({ ...parsed, number: num });
      } catch {
        // Skip malformed stream metadata.
      }
    }
    return streams.sort((a, b) => b.number - a.number);
  }

  async findStreamByWorkspace(storeDir: string, workspaceId: string): Promise<StreamMeta | null> {
    const streams = await this.listStreams(storeDir);
    return streams.find((s) => s.workspaceId === workspaceId) ?? null;
  }

  async findStreamByNumber(storeDir: string, num: number): Promise<StreamMeta | null> {
    const metaPath = join(storeDir, formatStreamDir(num), "stream.json");
    if (!existsSync(metaPath)) return null;
    try {
      const parsed = JSON.parse(await readFile(metaPath, "utf8")) as StreamMeta;
      return { ...parsed, number: num };
    } catch {
      return null;
    }
  }

  private async materializeStreamUnlocked(params: {
    storeDir: string;
    identity: ProjectIdentity;
    branchName: string;
    workspaceId: string;
    title: string;
  }): Promise<StreamMeta> {
    const { storeDir, identity, branchName, workspaceId, title } = params;
    await ensureOrphanStore({ storeDir, identity, branchName });
    const existing = await this.findStreamByWorkspace(storeDir, workspaceId);
    if (existing) {
      if (title && title !== existing.title) {
        existing.title = title;
        existing.updatedAt = new Date().toISOString();
        await writeFile(
          join(storeDir, formatStreamDir(existing.number), "stream.json"),
          `${JSON.stringify(existing, null, 2)}\n`,
          "utf8",
        );
      }
      return existing;
    }

    const all = await this.listStreams(storeDir);
    const nextNum = all.reduce((max, s) => Math.max(max, s.number), 0) + 1;
    const streamDir = join(storeDir, formatStreamDir(nextNum));
    const scratchDir = join(streamDir, "scratch");
    const threadsDir = join(streamDir, "threads");
    await mkdir(scratchDir, { recursive: true });
    await mkdir(threadsDir, { recursive: true });

    const staging = this.stagingScratchDir(workspaceId);
    if (existsSync(staging)) {
      await moveDirContents(staging, scratchDir);
      await rm(join(this.rootDir, ".staging", workspaceId), { recursive: true, force: true });
    }
    await replaceSymlink(this.activeScratchLink(workspaceId), scratchDir);

    const now = new Date().toISOString();
    const meta: StreamMeta = {
      number: nextNum,
      workspaceId,
      title: title || `Stream ${nextNum}`,
      status: "active",
      originHost: getHostLabel(),
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
    };
    await writeFile(join(streamDir, "stream.json"), `${JSON.stringify(meta, null, 2)}\n`, "utf8");
    const briefPath = join(streamDir, "brief.md");
    if (!existsSync(briefPath)) {
      await writeFile(briefPath, `# ${meta.title}\n`, "utf8");
    }
    return meta;
  }

  async materializeStream(params: {
    identity: ProjectIdentity;
    branchName: string;
    workspaceId: string;
    title: string;
  }): Promise<StreamMeta> {
    const storeDir = this.projectStoreDir(params.identity.storeSlug);
    return this.withProjectLock(storeDir, () =>
      this.materializeStreamUnlocked({ ...params, storeDir }),
    );
  }

  async promoteIfStagingNonEmpty(params: {
    identity: ProjectIdentity;
    branchName: string;
    workspaceId: string;
    title: string;
  }): Promise<StreamMeta | null> {
    const storeDir = this.projectStoreDir(params.identity.storeSlug);
    return this.withProjectLock(storeDir, async () => {
      const existing = await this.findStreamByWorkspace(storeDir, params.workspaceId);
      if (existing) return null;

      const staging = this.stagingScratchDir(params.workspaceId);
      if (!existsSync(staging)) return null;
      const files = await this.listScratchFiles(staging);
      if (files.length === 0) return null;
      return this.materializeStreamUnlocked({ ...params, storeDir });
    });
  }

  async syncStreamTitle(storeDir: string, workspaceId: string, title: string): Promise<void> {
    if (!title) return;
    await this.withProjectLock(storeDir, async () => {
      const existing = await this.findStreamByWorkspace(storeDir, workspaceId);
      if (!existing || existing.title === title) return;
      existing.title = title;
      existing.updatedAt = new Date().toISOString();
      await writeFile(
        join(storeDir, formatStreamDir(existing.number), "stream.json"),
        `${JSON.stringify(existing, null, 2)}\n`,
        "utf8",
      );
    });
  }

  async archiveWorkspace(params: {
    identity: ProjectIdentity;
    workspaceId: string;
  }): Promise<StreamMeta | null> {
    const storeDir = this.projectStoreDir(params.identity.storeSlug);
    return this.withProjectLock(storeDir, async () => {
      const existing = await this.findStreamByWorkspace(storeDir, params.workspaceId);

      const linkPath = this.activeScratchLink(params.workspaceId);
      try {
        await lstat(linkPath);
        await unlink(linkPath);
        await rm(join(this.rootDir, "active", params.workspaceId), { recursive: true, force: true });
      } catch {
        // Ignore if absent.
      }

      if (!existing) {
        await rm(join(this.rootDir, ".staging", params.workspaceId), { recursive: true, force: true });
        return null;
      }

      const now = new Date().toISOString();
      existing.status = "archived";
      existing.archivedAt = now;
      existing.updatedAt = now;
      await writeFile(
        join(storeDir, formatStreamDir(existing.number), "stream.json"),
        `${JSON.stringify(existing, null, 2)}\n`,
        "utf8",
      );
      return existing;
    });
  }

  async setStreamResolution(params: {
    storeDir: string;
    streamNumber: number;
    resolution: StreamResolution | null;
    supersededBy?: number | null;
    note?: string | null;
  }): Promise<StreamMeta | null> {
    if (params.resolution === "superseded" && params.supersededBy === params.streamNumber) {
      throw new Error(`Stream #${params.streamNumber} cannot supersede itself.`);
    }
    return this.withProjectLock(params.storeDir, async () => {
      const existing = await this.findStreamByNumber(params.storeDir, params.streamNumber);
      if (!existing) return null;

      existing.resolution = params.resolution;
      existing.supersededBy =
        params.resolution === "superseded" ? (params.supersededBy ?? null) : null;
      if (params.note !== undefined) {
        const trimmed = params.note?.trim() ?? "";
        existing.resolutionNote = trimmed || null;
      } else if (params.resolution === null) {
        existing.resolutionNote = null;
      }
      existing.updatedAt = new Date().toISOString();

      await writeFile(
        join(params.storeDir, formatStreamDir(existing.number), "stream.json"),
        `${JSON.stringify(existing, null, 2)}\n`,
        "utf8",
      );
      return existing;
    });
  }

  async readBrief(storeDir: string, streamNumber: number): Promise<{ content: string; path: string }> {
    const path = join(storeDir, formatStreamDir(streamNumber), "brief.md");
    if (!existsSync(path)) return { content: "", path };
    return { content: await readFile(path, "utf8"), path };
  }

  async updateBrief(params: {
    identity: ProjectIdentity;
    branchName: string;
    workspaceId: string;
    workspaceTitle: string;
    content: string;
    expectedContent?: string;
  }): Promise<{ stream: StreamMeta; path: string; lineCount: number; skipped?: boolean }> {
    const storeDir = this.projectStoreDir(params.identity.storeSlug);
    return this.withProjectLock(storeDir, async () => {
      const stream = await this.materializeStreamUnlocked({
        storeDir,
        identity: params.identity,
        branchName: params.branchName,
        workspaceId: params.workspaceId,
        title: params.workspaceTitle,
      });
      const path = join(storeDir, formatStreamDir(stream.number), "brief.md");
      if (params.expectedContent !== undefined) {
        const current = existsSync(path) ? await readFile(path, "utf8") : "";
        if (current.trim() !== params.expectedContent.trim()) {
          const lineCount = current.trim() ? current.trim().split(/\r?\n/).length : 0;
          return { stream, path, lineCount, skipped: true };
        }
      }

      const normalized = `${params.content.trim()}\n`;
      await writeFile(path, normalized, "utf8");

      stream.updatedAt = new Date().toISOString();
      await writeFile(
        join(storeDir, formatStreamDir(stream.number), "stream.json"),
        `${JSON.stringify(stream, null, 2)}\n`,
        "utf8",
      );

      const lineCount = normalized.trim().split(/\r?\n/).length;
      return { stream, path, lineCount };
    });
  }

  async listThreads(
    storeDir: string,
    streamNumber: number,
    liveAgents: LiveAgentIndex,
  ): Promise<ThreadEntry[]> {
    const threadsDir = join(storeDir, formatStreamDir(streamNumber), "threads");
    if (!existsSync(threadsDir)) return [];
    const entries = await readdir(threadsDir, { withFileTypes: true });
    const host = getHostLabel();
    const result: ThreadEntry[] = [];

    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const num = parseThreadNumber(entry.name);
      if (num === null) continue;
      const filePath = join(threadsDir, entry.name);
      const raw = await readFile(filePath, "utf8");
      const parsed = parseThreadMarkdown(raw, num);

      const liveRecord = parsed.agentId ? liveAgents.byId.get(parsed.agentId) : undefined;
      let reachability: ThreadReachability;
      if (liveRecord && !liveRecord.archivedAt) {
        reachability = "live";
      } else if (liveRecord?.archivedAt || parsed.originHost === host) {
        reachability = "archived";
      } else {
        reachability = "notes-only";
      }

      const defaultTitle = `Thread ${parsed.number}`;
      const hasExplicitTitle = Boolean(parsed.title && parsed.title !== defaultTitle);
      result.push({
        number: parsed.number,
        agentId: parsed.agentId,
        title: hasExplicitTitle ? parsed.title : liveRecord?.title || parsed.title,
        summary: parsed.summary,
        originHost: parsed.originHost,
        status: liveRecord?.archivedAt ? "archived" : parsed.status,
        reachability,
        createdAt: parsed.createdAt,
        updatedAt: parsed.updatedAt,
        filePath,
      });
    }

    return result.sort((a, b) => a.number - b.number);
  }

  async upsertThreadCheckpoint(params: {
    identity: ProjectIdentity;
    branchName: string;
    workspaceId: string;
    workspaceTitle: string;
    agentId: string;
    title: string;
    summary: string;
    notes: string;
    status?: "active" | "archived";
    expectedUpdatedAt?: string | null;
    lastDistilledSeq?: number;
  }): Promise<{ stream: StreamMeta; threadNumber: number; filePath: string; skipped?: boolean }> {
    const storeDir = this.projectStoreDir(params.identity.storeSlug);
    return this.withProjectLock(storeDir, async () => {
      const stream = await this.materializeStreamUnlocked({
        storeDir,
        identity: params.identity,
        branchName: params.branchName,
        workspaceId: params.workspaceId,
        title: params.workspaceTitle,
      });
      const threadsDir = join(storeDir, formatStreamDir(stream.number), "threads");
      await mkdir(threadsDir, { recursive: true });

      const existingFiles = await readdir(threadsDir, { withFileTypes: true });
      let matched: { num: number; filePath: string; parsed: ParsedThreadFile } | null = null;
      let maxNum = 0;

      for (const entry of existingFiles) {
        if (!entry.isFile()) continue;
        const num = parseThreadNumber(entry.name);
        if (num === null) continue;
        if (num > maxNum) maxNum = num;
        const filePath = join(threadsDir, entry.name);
        const parsed = parseThreadMarkdown(await readFile(filePath, "utf8"), num);
        if (parsed.agentId === params.agentId) {
          matched = { num, filePath, parsed };
        }
      }

      if (params.expectedUpdatedAt !== undefined) {
        const currentUpdatedAt = matched?.parsed.updatedAt ?? null;
        if (currentUpdatedAt !== params.expectedUpdatedAt) {
          return {
            stream,
            threadNumber: matched?.num ?? maxNum + 1,
            filePath: matched?.filePath ?? join(threadsDir, formatThreadFile(maxNum + 1)),
            skipped: true,
          };
        }
      }

      const nowMs = Date.now();
      const prevMs = matched ? Date.parse(matched.parsed.updatedAt) : NaN;
      const now = new Date(
        Number.isFinite(prevMs) && nowMs <= prevMs ? prevMs + 1 : nowMs,
      ).toISOString();
      const threadNumber = matched ? matched.num : maxNum + 1;
      const filePath = matched ? matched.filePath : join(threadsDir, formatThreadFile(threadNumber));
      const nextSeq = Math.max(
        params.lastDistilledSeq ?? 0,
        matched?.parsed.lastDistilledSeq ?? 0,
      );
      const doc: ParsedThreadFile = {
        number: threadNumber,
        agentId: params.agentId,
        title: params.title.trim() || matched?.parsed.title || `Thread ${threadNumber}`,
        summary: params.summary.trim() || matched?.parsed.summary || "",
        originHost: matched?.parsed.originHost || getHostLabel(),
        status: params.status ?? matched?.parsed.status ?? "active",
        createdAt: matched?.parsed.createdAt || now,
        updatedAt: now,
        ...(nextSeq > 0 ? { lastDistilledSeq: nextSeq } : {}),
        body: params.notes,
      };

      await writeFile(filePath, serializeThreadFile(doc), "utf8");

      stream.updatedAt = now;
      await writeFile(
        join(storeDir, formatStreamDir(stream.number), "stream.json"),
        `${JSON.stringify(stream, null, 2)}\n`,
        "utf8",
      );

      return { stream, threadNumber, filePath };
    });
  }

  async markThreadArchived(storeDir: string, workspaceId: string, agentId: string): Promise<boolean> {
    return this.withProjectLock(storeDir, async () => {
      const stream = await this.findStreamByWorkspace(storeDir, workspaceId);
      if (!stream) return false;
      const threadsDir = join(storeDir, formatStreamDir(stream.number), "threads");
      if (!existsSync(threadsDir)) return false;

      const entries = await readdir(threadsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const num = parseThreadNumber(entry.name);
        if (num === null) continue;
        const filePath = join(threadsDir, entry.name);
        const parsed = parseThreadMarkdown(await readFile(filePath, "utf8"), num);
        if (parsed.agentId === agentId && parsed.status !== "archived") {
          parsed.status = "archived";
          parsed.updatedAt = new Date().toISOString();
          await writeFile(filePath, serializeThreadFile(parsed), "utf8");
          return true;
        }
      }
      return false;
    });
  }

  async readThreadContent(
    storeDir: string,
    streamNumber: number,
    threadSelector: string | number,
  ): Promise<{ entry: ParsedThreadFile; filePath: string; raw: string } | null> {
    const rawSelector = String(threadSelector).trim().toLowerCase();
    if (!rawSelector) return null;

    const threadsDir = join(storeDir, formatStreamDir(streamNumber), "threads");
    if (!existsSync(threadsDir)) return null;
    const entries = await readdir(threadsDir, { withFileTypes: true });

    const candidates: Array<{ entry: ParsedThreadFile; filePath: string; raw: string }> = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const num = parseThreadNumber(entry.name);
      if (num === null) continue;
      const filePath = join(threadsDir, entry.name);
      try {
        const raw = await readFile(filePath, "utf8");
        candidates.push({ entry: parseThreadMarkdown(raw, num), filePath, raw });
      } catch {
        // Skip vanished/unreadable thread file.
      }
    }
    candidates.sort((a, b) => a.entry.number - b.entry.number);

    const numMatch = /^t?(\d+)$/i.exec(rawSelector);
    const selectorNum = numMatch ? Number.parseInt(numMatch[1], 10) : null;
    if (selectorNum !== null) {
      const exactNum = candidates.find((c) => c.entry.number === selectorNum);
      if (exactNum) return exactNum;
    }

    const exactAgent = candidates.find((c) => c.entry.agentId.toLowerCase() === rawSelector);
    if (exactAgent) return exactAgent;

    return candidates.find((c) => c.entry.title.toLowerCase().includes(rawSelector)) ?? null;
  }

  async listScratchFiles(scratchDir: string, baseDir = scratchDir): Promise<ScratchFile[]> {
    if (!existsSync(scratchDir)) return [];
    let entries;
    try {
      entries = await readdir(scratchDir, { withFileTypes: true });
    } catch {
      return [];
    }
    const files: ScratchFile[] = [];
    for (const entry of entries) {
      if (entry.name.startsWith(".DS_Store")) continue;
      const absPath = join(scratchDir, entry.name);
      if (entry.isDirectory()) {
        if (
          entry.name === "node_modules" ||
          entry.name === ".git" ||
          entry.name === "__pycache__" ||
          entry.name === ".venv" ||
          entry.name === "target"
        ) {
          continue;
        }
        files.push(...(await this.listScratchFiles(absPath, baseDir)));
      } else if (entry.isFile()) {
        let info;
        try {
          info = await stat(absPath);
        } catch {
          continue;
        }
        const relPath = relative(baseDir, absPath).replaceAll("\\", "/");
        files.push({
          name: basename(absPath),
          relPath,
          absPath,
          size: info.size,
          modifiedAt: info.mtime.toISOString(),
          localOnly: isLocalOnlyScratchPath(relPath, info.size, this.maxSyncFileBytes),
        });
      }
    }
    return files.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
  }

  async createScratchFile(params: {
    identity: ProjectIdentity;
    branchName: string;
    workspaceId: string;
    workspaceTitle: string;
    filename: string;
    initialContent?: string;
  }): Promise<{ absPath: string; stream: StreamMeta }> {
    const cleanRel = sanitizeFilename(params.filename);
    const storeDir = this.projectStoreDir(params.identity.storeSlug);
    return this.withProjectLock(storeDir, async () => {
      const stream = await this.materializeStreamUnlocked({
        storeDir,
        identity: params.identity,
        branchName: params.branchName,
        workspaceId: params.workspaceId,
        title: params.workspaceTitle,
      });
      const scratchDir = join(storeDir, formatStreamDir(stream.number), "scratch");
      const absPath = join(scratchDir, cleanRel);
      await mkdir(resolve(absPath, ".."), { recursive: true });
      if (!existsSync(absPath)) {
        const content =
          params.initialContent ??
          (cleanRel.endsWith(".md") ? `# ${basename(cleanRel, ".md")}\n\n` : "");
        await writeFile(absPath, content, "utf8");
      }
      return { absPath, stream };
    });
  }

  async listStreamSummaries(storeDir: string): Promise<StreamSummary[]> {
    const streams = await this.listStreams(storeDir);
    const summaries: StreamSummary[] = [];
    for (const s of streams) {
      const dir = join(storeDir, formatStreamDir(s.number));
      const { content } = await this.readBrief(storeDir, s.number);
      const scratchFiles = await this.listScratchFiles(join(dir, "scratch"));
      const threadsDir = join(dir, "threads");
      let threadCount = 0;
      if (existsSync(threadsDir)) {
        const entries = await readdir(threadsDir, { withFileTypes: true });
        threadCount = entries.filter((e) => e.isFile() && parseThreadNumber(e.name) !== null).length;
      }
      summaries.push({
        number: s.number,
        workspaceId: s.workspaceId,
        title: s.title,
        status: s.status,
        resolution: s.resolution ?? null,
        supersededBy: s.supersededBy ?? null,
        updatedAt: s.updatedAt,
        briefExcerpt: briefExcerpt(content),
        threadCount,
        scratchCount: scratchFiles.length,
      });
    }
    return summaries;
  }

  async getStreamDetail(params: {
    storeDir: string;
    projectRoot: string;
    projectKey: string;
    projectName: string;
    streamNumber: number;
    liveAgents: LiveAgentIndex;
  }): Promise<StreamDetail | null> {
    const stream = await this.findStreamByNumber(params.storeDir, params.streamNumber);
    if (!stream) return null;
    const { content: brief, path: briefPath } = await this.readBrief(params.storeDir, stream.number);
    const scratchDir = join(params.storeDir, formatStreamDir(stream.number), "scratch");
    const scratchFiles = await this.listScratchFiles(scratchDir);
    const threads = await this.listThreads(params.storeDir, stream.number, params.liveAgents);
    const siblingStreams = (await this.listStreamSummaries(params.storeDir)).filter(
      (s) => s.number !== stream.number,
    );
    return {
      projectRoot: params.projectRoot,
      projectKey: params.projectKey,
      projectName: params.projectName,
      stream,
      brief,
      briefPath,
      scratchDir,
      scratchFiles,
      threads,
      siblingStreams,
    };
  }

  async searchStreams(
    storeDir: string,
    query: string,
    options?: { includeArchived?: boolean; limit?: number },
  ): Promise<SearchHit[]> {
    const includeArchived = options?.includeArchived ?? true;
    const limit = options?.limit ?? 20;
    const terms = query
      .toLowerCase()
      .split(/\s+/)
      .map((t) => t.trim())
      .filter(Boolean);
    if (terms.length === 0) return [];

    const streams = await this.listStreams(storeDir);
    const hits: Array<SearchHit & { score: number }> = [];

    for (const s of streams) {
      if (!includeArchived && s.status === "archived") continue;
      const dir = join(storeDir, formatStreamDir(s.number));
      const resolution = s.resolution ?? null;
      const supersededBy = s.supersededBy ?? null;
      const isStale = resolution === "abandoned" || resolution === "superseded";
      const statusBoost = isStale ? -4 : s.status === "active" ? 2 : 0;

      const { content: brief, path: briefPath } = await this.readBrief(storeDir, s.number);
      const briefScore = matchScore(`${s.title}\n${brief}`, terms);
      if (briefScore > 0) {
        hits.push({
          streamNumber: s.number,
          streamTitle: s.title,
          streamStatus: s.status,
          streamResolution: resolution,
          supersededBy,
          updatedAt: s.updatedAt,
          kind: "brief",
          name: "brief.md",
          filePath: briefPath,
          snippet: extractSnippet(brief || s.title, terms),
          score: briefScore + statusBoost + 2,
        });
      }

      const threadsDir = join(dir, "threads");
      if (existsSync(threadsDir)) {
        const entries = await readdir(threadsDir, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isFile()) continue;
          const num = parseThreadNumber(entry.name);
          if (num === null) continue;
          const filePath = join(threadsDir, entry.name);
          const raw = await readFile(filePath, "utf8");
          const parsed = parseThreadMarkdown(raw, num);
          const score = matchScore(`${parsed.title}\n${parsed.summary}\n${parsed.body}`, terms);
          if (score > 0) {
            hits.push({
              streamNumber: s.number,
              streamTitle: s.title,
              streamStatus: s.status,
              streamResolution: resolution,
              supersededBy,
              updatedAt: parsed.updatedAt,
              kind: "thread",
              name: `t${String(parsed.number).padStart(2, "0")} ${parsed.title}`,
              filePath,
              snippet: extractSnippet(parsed.body || parsed.summary || parsed.title, terms),
              score: score + statusBoost + 1,
            });
          }
        }
      }

      const scratchFiles = await this.listScratchFiles(join(dir, "scratch"));
      for (const file of scratchFiles) {
        let text = file.relPath;
        if (file.size <= 128 * 1024) {
          try {
            const buf = await readFile(file.absPath);
            if (!buf.includes(0)) text = `${file.relPath}\n${buf.toString("utf8")}`;
          } catch {
            // Keep filename only.
          }
        }
        const score = matchScore(text, terms);
        if (score > 0) {
          hits.push({
            streamNumber: s.number,
            streamTitle: s.title,
            streamStatus: s.status,
            streamResolution: resolution,
            supersededBy,
            updatedAt: file.modifiedAt,
            kind: "scratch",
            name: file.relPath,
            filePath: file.absPath,
            snippet: extractSnippet(text, terms),
            score: score + statusBoost,
          });
        }
      }
    }

    return hits
      .sort((a, b) => b.score - a.score || b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, limit)
      .map(({ score: _score, ...hit }) => hit);
  }

  async syncProject(params: {
    identity: ProjectIdentity;
    branchName: string;
    commitMessage: string;
    push?: boolean;
  }): Promise<SyncResult> {
    const storeDir = this.projectStoreDir(params.identity.storeSlug);
    return this.withProjectLock(storeDir, async () => {
      await ensureOrphanStore({ storeDir, identity: params.identity, branchName: params.branchName });
      const res = await syncOrphanStore({
        storeDir,
        branchName: params.branchName,
        commitMessage: params.commitMessage,
        maxFileBytes: this.maxSyncFileBytes,
        push: params.push,
      });

      if (res.renumbered && res.renumbered.length > 0) {
        for (const item of res.renumbered) {
          const nextScratch = join(storeDir, formatStreamDir(item.to), "scratch");
          const linkPath = this.activeScratchLink(item.workspaceId);
          if (existsSync(resolve(linkPath, ".."))) {
            await replaceSymlink(linkPath, nextScratch);
          }
        }
      }
      if (params.push !== false && res.status === "synced") {
        this.lastPullAtByStore.set(storeDir, Date.now());
      }
      return res;
    });
  }

  async pullProjectIfStale(params: {
    identity: ProjectIdentity;
    branchName: string;
    minIntervalMs?: number;
  }): Promise<PullResult> {
    if (!params.identity.remoteUrl) {
      return { updated: false };
    }
    const storeDir = this.projectStoreDir(params.identity.storeSlug);
    const minIntervalMs = params.minIntervalMs ?? 60_000;
    const lastPullAt = this.lastPullAtByStore.get(storeDir) ?? 0;
    if (minIntervalMs > 0 && Date.now() - lastPullAt < minIntervalMs) {
      return { updated: false };
    }

    const existing = this.pullInFlightByStore.get(storeDir);
    if (existing) return existing;

    const job = this.withProjectLock(storeDir, async () => {
      const rechecked = this.lastPullAtByStore.get(storeDir) ?? 0;
      if (minIntervalMs > 0 && Date.now() - rechecked < minIntervalMs) {
        return { updated: false };
      }
      await ensureOrphanStore({
        storeDir,
        identity: params.identity,
        branchName: params.branchName,
      });
      const res = await pullOrphanStore({
        storeDir,
        branchName: params.branchName,
      });
      this.lastPullAtByStore.set(storeDir, Date.now());

      if (res.renumbered && res.renumbered.length > 0) {
        for (const item of res.renumbered) {
          const nextScratch = join(storeDir, formatStreamDir(item.to), "scratch");
          const linkPath = this.activeScratchLink(item.workspaceId);
          if (existsSync(resolve(linkPath, ".."))) {
            await replaceSymlink(linkPath, nextScratch);
          }
        }
      }
      return res;
    }).finally(() => {
      if (this.pullInFlightByStore.get(storeDir) === job) {
        this.pullInFlightByStore.delete(storeDir);
      }
    });

    this.pullInFlightByStore.set(storeDir, job);
    return job;
  }
}

function matchScore(haystack: string, terms: string[]): number {
  const lower = haystack.toLowerCase();
  let matched = 0;
  for (const term of terms) {
    if (lower.includes(term)) matched += 1;
  }
  return matched === terms.length ? matched * 2 : matched > 0 ? matched : 0;
}

function extractSnippet(text: string, terms: string[]): string {
  const lower = text.toLowerCase();
  let bestIdx = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) bestIdx = idx;
  }
  if (bestIdx === -1) return text.replace(/\s+/g, " ").trim().slice(0, 160);
  const start = Math.max(0, bestIdx - 60);
  const end = Math.min(text.length, bestIdx + 120);
  const raw = text.slice(start, end).replace(/\s+/g, " ").trim();
  return `${start > 0 ? "..." : ""}${raw}${end < text.length ? "..." : ""}`;
}
