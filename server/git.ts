import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { homedir, hostname, userInfo } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface ProjectIdentity {
  projectKey: string;
  storeSlug: string;
  displayName: string;
  repoRoot: string;
  remoteUrl: string | null;
}

export interface ProjectConfigFile {
  version: 1;
  projectKey: string;
  displayName: string;
  remoteUrl: string | null;
  repos: Array<{ path: string; remote: string; defaultBranch?: string }>;
}

export interface SyncResult {
  status: "synced" | "local-only" | "clean" | "blocked" | "error";
  message: string;
  blockedFiles?: string[];
  renumbered?: Array<{ from: number; to: number; workspaceId: string }>;
}

export interface PullResult {
  updated: boolean;
  skippedDirty?: boolean;
  error?: string;
  renumbered?: Array<{ from: number; to: number; workspaceId: string }>;
}

const DEFAULT_IGNORED_SEGMENTS: Record<string, true> = {
  node_modules: true,
  ".DS_Store": true,
  __pycache__: true,
  ".venv": true,
  target: true,
};

const DEFAULT_IGNORED_EXTENSIONS: readonly string[] = [
  ".pprof",
  ".heap",
  ".zip",
  ".tar",
  ".gz",
  ".tgz",
  ".7z",
  ".dmg",
  ".iso",
  ".sqlite",
  ".sqlite3",
  ".db",
  ".pcap",
  ".pcapng",
];

const SECRET_PATTERNS: ReadonlyArray<{ name: string; regex: RegExp }> = [
  { name: "private-key", regex: /-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----/ },
  { name: "github-token", regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { name: "github-pat", regex: /\bgithub_pat_[A-Za-z0-9_]{22,}\b/ },
  { name: "aws-access-key", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "openai-anthropic-key", regex: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{24,}\b/ },
  { name: "stripe-live-key", regex: /\bsk_live_[A-Za-z0-9]{20,}\b/ },
  { name: "slack-token", regex: /\bxox[baprs]-[A-Za-z0-9-]{15,}\b/ },
];

let cachedLogin: string | null = null;

export function expandHome(inputPath: string): string {
  if (inputPath === "~") return homedir();
  if (inputPath.startsWith("~/")) return join(homedir(), inputPath.slice(2));
  return resolve(inputPath);
}

export function getHostLabel(): string {
  return hostname().replace(/\.local$/, "");
}

export async function runGit(
  cwd: string,
  args: string[],
  timeoutMs = 20_000,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  try {
    const { stdout, stderr } = await execFileAsync("git", args, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return { stdout: stdout.trim(), stderr: stderr.trim(), exitCode: 0 };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; code?: number | string };
    return {
      stdout: (err.stdout ?? "").trim(),
      stderr: (err.stderr ?? "").trim(),
      exitCode: typeof err.code === "number" ? err.code : 1,
    };
  }
}

export async function detectGitLogin(): Promise<string> {
  if (cachedLogin) return cachedLogin;
  try {
    const { stdout } = await execFileAsync("gh", ["api", "user", "-q", ".login"], {
      timeout: 5_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    const login = sanitizeBranchSegment(stdout.trim());
    if (login) {
      cachedLogin = login;
      return login;
    }
  } catch {
    // Fall back to git user.name / OS user below.
  }

  const gitName = await runGit(homedir(), ["config", "--global", "user.name"], 3_000);
  const fallback = sanitizeBranchSegment(gitName.stdout || userInfo().username || "user");
  cachedLogin = fallback || "user";
  return cachedLogin;
}

export function sanitizeBranchSegment(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function normalizeRemoteUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, "").replace(/\.git$/i, "");
  const scp = /^[^@]+@([^:]+):(.+)$/.exec(trimmed);
  if (scp) {
    return `${scp[1].toLowerCase()}/${scp[2].replace(/^\/+/, "").toLowerCase()}`;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "file:") {
      const hash = createHash("sha256").update(parsed.pathname).digest("hex").slice(0, 8);
      return `file/${basename(parsed.pathname).toLowerCase()}-${hash}`;
    }
    return `${parsed.host.toLowerCase()}/${parsed.pathname.replace(/^\/+/, "").toLowerCase()}`;
  } catch {
    const hash = createHash("sha256").update(trimmed).digest("hex").slice(0, 8);
    return `remote/${sanitizeBranchSegment(basename(trimmed)) || "repo"}-${hash}`;
  }
}

export function projectKeyToSlug(projectKey: string): string {
  return projectKey
    .replace(/^remote:/, "")
    .replace(/[^a-zA-Z0-9._-]+/g, "--")
    .replace(/^--|--$/g, "");
}

export async function resolveProjectIdentity(
  projectRoot: string,
  displayNameOverride?: string,
): Promise<ProjectIdentity> {
  const absRoot = resolve(projectRoot);
  const topRes = await runGit(absRoot, ["rev-parse", "--show-toplevel"], 5_000);
  const repoRoot = topRes.exitCode === 0 && topRes.stdout ? topRes.stdout : absRoot;
  const displayName = displayNameOverride || basename(repoRoot) || "project";

  if (topRes.exitCode === 0) {
    const remoteRes = await runGit(repoRoot, ["remote", "get-url", "origin"], 5_000);
    if (remoteRes.exitCode === 0 && remoteRes.stdout) {
      const projectKey = normalizeRemoteUrl(remoteRes.stdout);
      return {
        projectKey,
        storeSlug: projectKeyToSlug(projectKey),
        displayName,
        repoRoot,
        remoteUrl: remoteRes.stdout,
      };
    }
  }

  const hash = createHash("sha256").update(repoRoot).digest("hex").slice(0, 8);
  const localKey = `local/${sanitizeBranchSegment(displayName) || "project"}-${hash}`;
  return {
    projectKey: localKey,
    storeSlug: projectKeyToSlug(localKey),
    displayName,
    repoRoot,
    remoteUrl: null,
  };
}

export function isLocalOnlyScratchPath(relPath: string, sizeBytes: number, maxFileBytes: number): boolean {
  if (sizeBytes > maxFileBytes) return true;
  const parts = relPath.split("/");
  for (const part of parts) {
    if (DEFAULT_IGNORED_SEGMENTS[part]) return true;
  }
  const lower = relPath.toLowerCase();
  for (const ext of DEFAULT_IGNORED_EXTENSIONS) {
    if (lower.endsWith(ext)) return true;
  }
  return false;
}

async function ensureProjectConfig(
  storeDir: string,
  identity: ProjectIdentity,
): Promise<void> {
  const configPath = join(storeDir, "project.json");
  if (!existsSync(configPath)) {
    const config: ProjectConfigFile = {
      version: 1,
      projectKey: identity.projectKey,
      displayName: identity.displayName,
      remoteUrl: identity.remoteUrl,
      repos: [],
    };
    await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  }
}

export async function ensureOrphanStore(params: {
  storeDir: string;
  identity: ProjectIdentity;
  branchName: string;
}): Promise<{ hasGit: boolean; hasRemote: boolean }> {
  const { storeDir, identity, branchName } = params;
  const gitDir = join(storeDir, ".git");

  if (!identity.remoteUrl) {
    await mkdir(storeDir, { recursive: true });
    await ensureProjectConfig(storeDir, identity);
    return { hasGit: existsSync(gitDir), hasRemote: false };
  }

  if (!existsSync(gitDir)) {
    const parent = resolve(storeDir, "..");
    await mkdir(parent, { recursive: true });

    if (!existsSync(storeDir)) {
      const remoteCheck = await runGit(
        parent,
        ["ls-remote", "--heads", identity.remoteUrl, `refs/heads/${branchName}`],
        15_000,
      );
      if (remoteCheck.exitCode === 0 && remoteCheck.stdout.length > 0) {
        const cloneRes = await runGit(
          parent,
          ["clone", "--single-branch", "--branch", branchName, identity.remoteUrl, storeDir],
          30_000,
        );
        if (cloneRes.exitCode === 0) {
          await ensureProjectConfig(storeDir, identity);
          return { hasGit: true, hasRemote: true };
        }
        throw new Error(`git clone of ${branchName} failed: ${cloneRes.stderr || cloneRes.stdout}`);
      }
      if (remoteCheck.exitCode !== 0) {
        console.warn(
          `[streams] remote unreachable while initializing ${identity.displayName} (${remoteCheck.stderr || "offline"}); initializing local orphan store`,
        );
      }
    }

    await mkdir(storeDir, { recursive: true });
    const initRes = await runGit(storeDir, ["init"]);
    if (initRes.exitCode !== 0) {
      throw new Error(`git init failed in ${storeDir}: ${initRes.stderr}`);
    }
    await runGit(storeDir, ["checkout", "--orphan", branchName]);
    await runGit(storeDir, ["remote", "add", "origin", identity.remoteUrl]);
    await ensureProjectConfig(storeDir, identity);
    await ensureManagedGitignore(storeDir);
    await runGit(storeDir, ["add", "project.json", ".gitignore"]);
    await ensureGitIdentity(storeDir);
    await runGit(storeDir, ["commit", "-m", "chore(streams): initialize streams branch"]);
    return { hasGit: true, hasRemote: true };
  }

  const originRes = await runGit(storeDir, ["remote", "get-url", "origin"]);
  if (originRes.exitCode !== 0) {
    await runGit(storeDir, ["remote", "add", "origin", identity.remoteUrl]);
  } else if (originRes.stdout !== identity.remoteUrl) {
    await runGit(storeDir, ["remote", "set-url", "origin", identity.remoteUrl]);
  }

  const headRef = await runGit(storeDir, ["symbolic-ref", "--short", "HEAD"]);
  if (headRef.exitCode === 0 && headRef.stdout && headRef.stdout !== branchName) {
    const renameRes = await runGit(storeDir, ["branch", "-M", headRef.stdout, branchName]);
    if (renameRes.exitCode !== 0) {
      console.warn(`[streams] failed to switch store branch to ${branchName}: ${renameRes.stderr}`);
    }
  }

  await ensureProjectConfig(storeDir, identity);
  return { hasGit: true, hasRemote: true };
}

async function ensureGitIdentity(storeDir: string): Promise<void> {
  const email = await runGit(storeDir, ["config", "user.email"]);
  if (email.exitCode !== 0 || !email.stdout) {
    await runGit(storeDir, ["config", "user.email", "streams@local"]);
  }
  const name = await runGit(storeDir, ["config", "user.name"]);
  if (name.exitCode !== 0 || !name.stdout) {
    await runGit(storeDir, ["config", "user.name", "Streams"]);
  }
}

async function collectFiles(rootDir: string, baseDir = rootDir): Promise<string[]> {
  if (!existsSync(rootDir)) return [];
  const entries = await readdir(rootDir, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries) {
    if (entry.name === ".git") continue;
    const full = join(rootDir, entry.name);
    if (entry.isDirectory()) {
      if (DEFAULT_IGNORED_SEGMENTS[entry.name]) continue;
      results.push(...(await collectFiles(full, baseDir)));
    } else if (entry.isFile()) {
      results.push(relative(baseDir, full).replaceAll("\\", "/"));
    }
  }
  return results;
}

async function ensureManagedGitignore(storeDir: string): Promise<void> {
  const lines = [
    "# Managed by Streams",
    ".DS_Store",
    "**/node_modules/",
    "**/__pycache__/",
    "**/.venv/",
    "**/target/",
  ];
  const content = `${lines.join("\n")}\n`;
  const ignorePath = join(storeDir, ".gitignore");
  const existing = existsSync(ignorePath) ? await readFile(ignorePath, "utf8") : null;
  if (existing !== content) {
    await writeFile(ignorePath, content, "utf8");
  }
}

async function ensureLocalExclude(storeDir: string, localOnlyIgnores: string[]): Promise<void> {
  const infoDir = join(storeDir, ".git", "info");
  await mkdir(infoDir, { recursive: true });
  const excludePath = join(infoDir, "exclude");
  const lines = [
    "# Managed by Streams (host-local scratch excludes)",
    ...Array.from(new Set(localOnlyIgnores)).sort(),
  ];
  const content = `${lines.join("\n")}\n`;
  const existing = existsSync(excludePath) ? await readFile(excludePath, "utf8") : null;
  if (existing !== content) {
    await writeFile(excludePath, content, "utf8");
  }
}

export async function scanFilesForSecrets(
  storeDir: string,
  relPaths: string[],
  maxScanBytes = 2 * 1024 * 1024,
): Promise<string[]> {
  const flagged: string[] = [];
  for (const relPath of relPaths) {
    const abs = join(storeDir, relPath);
    try {
      const info = await stat(abs);
      if (info.size === 0 || info.size > maxScanBytes) continue;
      const buf = await readFile(abs);
      if (buf.includes(0)) continue;
      const text = buf.toString("utf8");
      if (SECRET_PATTERNS.some((p) => p.regex.test(text))) {
        flagged.push(relPath);
      }
    } catch {
      // Ignore vanished files.
    }
  }
  return flagged;
}

function parseStreamFolderNumber(name: string): number | null {
  if (!/^\d{3,}$/.test(name)) return null;
  const n = Number.parseInt(name, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}


async function resolveRemoteNumberCollisions(
  storeDir: string,
  branchName: string,
): Promise<Array<{ from: number; to: number; workspaceId: string }>> {
  const lsTree = await runGit(storeDir, ["ls-tree", "--name-only", `origin/${branchName}`]);
  if (lsTree.exitCode !== 0 || !lsTree.stdout) return [];

  const remoteStreams = new Map<number, string>();
  let maxNum = 0;
  for (const entry of lsTree.stdout.split("\n")) {
    const num = parseStreamFolderNumber(entry.trim());
    if (num === null) continue;
    if (num > maxNum) maxNum = num;
    const showRes = await runGit(storeDir, ["show", `origin/${branchName}:${entry.trim()}/stream.json`]);
    if (showRes.exitCode === 0 && showRes.stdout) {
      try {
        const parsed = JSON.parse(showRes.stdout) as { workspaceId?: string };
        if (parsed.workspaceId) remoteStreams.set(num, parsed.workspaceId);
      } catch {
        // Ignore malformed remote metadata.
      }
    }
  }

  const localEntries = await readdir(storeDir, { withFileTypes: true });
  const localStreams: Array<{ num: number; dirName: string; workspaceId: string }> = [];
  for (const entry of localEntries) {
    if (!entry.isDirectory()) continue;
    const num = parseStreamFolderNumber(entry.name);
    if (num === null) continue;
    if (num > maxNum) maxNum = num;
    const metaPath = join(storeDir, entry.name, "stream.json");
    if (!existsSync(metaPath)) continue;
    try {
      const parsed = JSON.parse(await readFile(metaPath, "utf8")) as { workspaceId?: string };
      if (parsed.workspaceId) {
        localStreams.push({ num, dirName: entry.name, workspaceId: parsed.workspaceId });
      }
    } catch {
      // Ignore malformed local metadata.
    }
  }

  const renumbered: Array<{ from: number; to: number; workspaceId: string }> = [];
  for (const local of localStreams) {
    const remoteWs = remoteStreams.get(local.num);
    if (!remoteWs || remoteWs === local.workspaceId) continue;

    maxNum += 1;
    const nextNum = maxNum;
    const nextDir = String(nextNum).padStart(3, "0");
    await rename(join(storeDir, local.dirName), join(storeDir, nextDir));
    const metaPath = join(storeDir, nextDir, "stream.json");
    const meta = JSON.parse(await readFile(metaPath, "utf8")) as Record<string, unknown>;
    meta.number = nextNum;
    meta.updatedAt = new Date().toISOString();
    await writeFile(metaPath, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
    renumbered.push({ from: local.num, to: nextNum, workspaceId: local.workspaceId });
  }

  return renumbered;
}

export async function syncOrphanStore(params: {
  storeDir: string;
  branchName: string;
  commitMessage: string;
  maxFileBytes: number;
  push?: boolean;
}): Promise<SyncResult> {
  const { storeDir, branchName, commitMessage, maxFileBytes, push = true } = params;
  if (!existsSync(join(storeDir, ".git"))) {
    return { status: "local-only", message: "Local-only store (no git remote configured)." };
  }

  const allFiles = await collectFiles(storeDir);
  const localOnlyIgnores: string[] = [];
  const candidateFiles: string[] = [];
  for (const relPath of allFiles) {
    if (relPath === ".gitignore") continue;
    let size: number;
    try {
      const info = await stat(join(storeDir, relPath));
      size = info.size;
    } catch {
      // File may have vanished between collectFiles and stat.
      continue;
    }
    if (relPath.includes("/scratch/") && isLocalOnlyScratchPath(relPath, size, maxFileBytes)) {
      localOnlyIgnores.push(relPath);
    } else {
      candidateFiles.push(relPath);
    }
  }
  await ensureManagedGitignore(storeDir);
  await ensureLocalExclude(storeDir, localOnlyIgnores);
  if (localOnlyIgnores.length > 0) {
    await runGit(storeDir, ["rm", "--cached", "--ignore-unmatch", "--", ...localOnlyIgnores]);
  }

  const secretFiles = await scanFilesForSecrets(storeDir, candidateFiles, maxFileBytes);
  if (secretFiles.length > 0) {
    return {
      status: "blocked",
      message: `Sync blocked: potential secret detected in ${secretFiles.join(", ")}`,
      blockedFiles: secretFiles,
    };
  }

  await ensureGitIdentity(storeDir);

  const statusBefore = await runGit(storeDir, ["status", "--porcelain"]);
  let committed = false;
  if (statusBefore.stdout.length > 0) {
    await runGit(storeDir, ["add", "-A"]);
    const commitRes = await runGit(storeDir, ["commit", "-m", commitMessage]);
    if (commitRes.exitCode !== 0 && !commitRes.stdout.includes("nothing to commit")) {
      return { status: "error", message: `git commit failed: ${commitRes.stderr || commitRes.stdout}` };
    }
    committed = commitRes.exitCode === 0;
  }

  const originRes = await runGit(storeDir, ["remote", "get-url", "origin"]);
  if (originRes.exitCode !== 0 || !originRes.stdout) {
    return {
      status: "local-only",
      message: committed ? "Committed locally (no remote)." : "Clean (local-only).",
    };
  }

  if (!push) {
    return { status: committed ? "synced" : "clean", message: committed ? "Committed locally." : "Clean." };
  }

  let renumbered: Array<{ from: number; to: number; workspaceId: string }> = [];
  const fetchRes = await runGit(storeDir, ["fetch", "origin", branchName], 30_000);
  if (fetchRes.exitCode === 0) {
    const mergeBase = await runGit(storeDir, ["merge-base", "HEAD", `origin/${branchName}`]);
    renumbered = await resolveRemoteNumberCollisions(storeDir, branchName);
    if (renumbered.length > 0) {
      // Collapse unpushed local commits so replayed history never touches the collided stream path.
      if (mergeBase.exitCode === 0 && mergeBase.stdout) {
        await runGit(storeDir, ["reset", "--soft", mergeBase.stdout]);
      }
      await runGit(storeDir, ["add", "-A"]);
      const resolveCommit = await runGit(storeDir, [
        "commit",
        "-m",
        `${commitMessage} (renumbered ${renumbered.map((r) => `${r.from}->${r.to}`).join(", ")})`,
      ]);
      if (resolveCommit.exitCode !== 0 && !resolveCommit.stdout.includes("nothing to commit")) {
        return {
          status: "error",
          message: `git commit after collision renumber failed: ${resolveCommit.stderr || resolveCommit.stdout}`,
        };
      }
    }
    if (mergeBase.exitCode === 0 && mergeBase.stdout) {
      const rebaseRes = await runGit(storeDir, ["rebase", `origin/${branchName}`]);
      if (rebaseRes.exitCode !== 0) {
        await runGit(storeDir, ["rebase", "--abort"]);
        return {
          status: "error",
          message: `git rebase failed against origin/${branchName}: ${rebaseRes.stderr || rebaseRes.stdout}`,
        };
      }
    } else {
      // Both hosts initialized the orphan branch independently; merge disjoint stream folders while preferring canonical remote root files.
      const mergeRes = await runGit(storeDir, [
        "merge",
        "--allow-unrelated-histories",
        "--no-edit",
        "-X",
        "theirs",
        `origin/${branchName}`,
      ]);
      if (mergeRes.exitCode !== 0) {
        await runGit(storeDir, ["merge", "--abort"]);
        return {
          status: "error",
          message: `git merge failed against origin/${branchName}: ${mergeRes.stderr || mergeRes.stdout}`,
        };
      }
    }
  }

  const pushRes = await runGit(storeDir, ["push", "-u", "origin", `HEAD:${branchName}`], 30_000);
  if (pushRes.exitCode !== 0) {
    return {
      status: "error",
      message: `git push failed: ${pushRes.stderr || pushRes.stdout}`,
      renumbered,
    };
  }

  return {
    status: "synced",
    message: renumbered.length > 0
      ? `Synced (renumbered ${renumbered.map((r) => `${r.from}->${r.to}`).join(", ")}).`
      : "Synced with remote.",
    renumbered,
  };
}

/**
 * Pulls remote changes from `origin/<branchName>` into an existing orphan store clone when clean.
 * Skips silently if there is no remote, the working tree has uncommitted edits, or the remote
 * cannot be reached.
 */
export async function pullOrphanStore(params: {
  storeDir: string;
  branchName: string;
}): Promise<PullResult> {
  const { storeDir, branchName } = params;
  if (!existsSync(join(storeDir, ".git"))) {
    return { updated: false };
  }

  const originRes = await runGit(storeDir, ["remote", "get-url", "origin"]);
  if (originRes.exitCode !== 0 || !originRes.stdout) {
    return { updated: false };
  }

  const statusRes = await runGit(storeDir, ["status", "--porcelain"]);
  if (statusRes.exitCode !== 0 || statusRes.stdout.trim().length > 0) {
    return { updated: false, skippedDirty: true };
  }

  const fetchRes = await runGit(storeDir, ["fetch", "origin", branchName], 15_000);
  if (fetchRes.exitCode !== 0) {
    return { updated: false };
  }

  const remoteRef = `origin/${branchName}`;
  const remoteShaRes = await runGit(storeDir, ["rev-parse", "--verify", remoteRef]);
  if (remoteShaRes.exitCode !== 0 || !remoteShaRes.stdout) {
    return { updated: false };
  }

  const headShaRes = await runGit(storeDir, ["rev-parse", "--verify", "HEAD"]);
  if (headShaRes.exitCode !== 0 || !headShaRes.stdout) {
    const checkoutRes = await runGit(storeDir, ["checkout", "-B", branchName, remoteRef]);
    if (checkoutRes.exitCode !== 0) {
      return { updated: false, error: checkoutRes.stderr || checkoutRes.stdout };
    }
    return { updated: true };
  }

  if (headShaRes.stdout === remoteShaRes.stdout) {
    return { updated: false };
  }

  // Already ahead of remote (unpushed local commits only).
  const remoteIsAncestor = await runGit(storeDir, ["merge-base", "--is-ancestor", remoteRef, "HEAD"]);
  if (remoteIsAncestor.exitCode === 0) {
    return { updated: false };
  }

  // Clean fast-forward path.
  const headIsAncestor = await runGit(storeDir, ["merge-base", "--is-ancestor", "HEAD", remoteRef]);
  if (headIsAncestor.exitCode === 0) {
    const ffRes = await runGit(storeDir, ["merge", "--ff-only", remoteRef]);
    if (ffRes.exitCode !== 0) {
      return { updated: false, error: ffRes.stderr || ffRes.stdout };
    }
    return { updated: true };
  }

  // Diverged clean histories: resolve stream number collisions then rebase/merge.
  const mergeBase = await runGit(storeDir, ["merge-base", "HEAD", remoteRef]);
  const renumbered = await resolveRemoteNumberCollisions(storeDir, branchName);
  if (renumbered.length > 0) {
    if (mergeBase.exitCode === 0 && mergeBase.stdout) {
      await runGit(storeDir, ["reset", "--soft", mergeBase.stdout]);
    }
    await runGit(storeDir, ["add", "-A"]);
    const resolveCommit = await runGit(storeDir, [
      "commit",
      "-m",
      `streams: renumber on pull (${renumbered.map((r) => `${r.from}->${r.to}`).join(", ")})`,
    ]);
    if (resolveCommit.exitCode !== 0 && !resolveCommit.stdout.includes("nothing to commit")) {
      return { updated: false, error: resolveCommit.stderr || resolveCommit.stdout };
    }
  }

  if (mergeBase.exitCode === 0 && mergeBase.stdout) {
    const rebaseRes = await runGit(storeDir, ["rebase", remoteRef]);
    if (rebaseRes.exitCode !== 0) {
      await runGit(storeDir, ["rebase", "--abort"]);
      return { updated: false, error: rebaseRes.stderr || rebaseRes.stdout };
    }
  } else {
    const mergeRes = await runGit(storeDir, [
      "merge",
      "--allow-unrelated-histories",
      "--no-edit",
      "-X",
      "theirs",
      remoteRef,
    ]);
    if (mergeRes.exitCode !== 0) {
      await runGit(storeDir, ["merge", "--abort"]);
      return { updated: false, error: mergeRes.stderr || mergeRes.stdout };
    }
  }

  return { updated: true, renumbered };
}
