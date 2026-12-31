import { existsSync } from "node:fs";
import { lstat, mkdir, readFile, readdir, rm, rmdir, symlink, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { runGit } from "./git";

/**
 * Composed workspaces: a per-stream directory that mirrors a multi-repo project root. Every
 * repository found under the project root becomes a detached git worktree at the same relative
 * path; everything else at the top level is symlinked. The project root may or may not be a git
 * repository itself.
 */

const MAX_DETECT_DEPTH = 2;
const CONCURRENCY = 8;
const SKIP_NAMES: Record<string, true> = {
  ".git": true,
  ".wt": true,
  ".journal": true,
  ".DS_Store": true,
  node_modules: true,
};

/** Shared as-is, never searched for repositories. */
const NO_SCAN_NAMES: Record<string, true> = { tmp: true };

export interface ProjectRepo {
  /** Path relative to the project root; "." is the root repository itself. */
  rel: string;
  /** Checkout that owns the object store new worktrees are cut from. */
  base: string;
  /** Set when the entry is itself a linked worktree pinned to a commit (mirrored as-is). */
  pinnedSha: string | null;
}

export interface ProjectLayout {
  projectRoot: string;
  rootIsRepo: boolean;
  repos: ProjectRepo[];
  /** Top-level entries that hold no repository: symlinked into a composed workspace. */
  shared: string[];
}

export interface ComposedRepo {
  rel: string;
  base: string;
  startRef: string;
  startSha: string;
  pinned: boolean;
}

export interface ComposedManifest {
  version: 1;
  id: string;
  projectRoot: string;
  path: string;
  createdAt: string;
  repos: ComposedRepo[];
  links: string[];
}

export interface RepoStatus {
  rel: string;
  branch: string | null;
  dirty: number;
  ahead: number;
  pinned: boolean;
}

/** What re-reading the project root added to an existing composed workspace. */
export interface SyncReport {
  added: string[];
  linked: string[];
  skipped: Array<{ rel: string; reason: string }>;
}

export interface DecomposeReport {
  removed: string[];
  kept: Array<{ rel: string; reason: string }>;
  rescued: Array<{ rel: string; ref: string }>;
  directoryRemoved: boolean;
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await fn(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

async function gitKind(dir: string): Promise<"repo" | "worktree" | null> {
  try {
    const stat = await lstat(join(dir, ".git"));
    if (stat.isDirectory()) return "repo";
    if (stat.isFile()) return "worktree";
  } catch {
    /* not a checkout */
  }
  return null;
}

async function toProjectRepo(projectRoot: string, rel: string, kind: "repo" | "worktree"): Promise<ProjectRepo | null> {
  const dir = join(projectRoot, rel);
  if (kind === "repo") return { rel, base: dir, pinnedSha: null };
  // A linked worktree: cut the mirror from its main checkout, at the commit it sits on.
  const common = await runGit(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"], 5_000);
  const head = await runGit(dir, ["rev-parse", "HEAD"], 5_000);
  if (common.exitCode !== 0 || head.exitCode !== 0) return null;
  return { rel, base: dirname(common.stdout), pinnedSha: head.stdout };
}

export async function detectProjectLayout(projectRoot: string): Promise<ProjectLayout> {
  const root = resolve(projectRoot);
  const rootIsRepo = (await gitKind(root)) === "repo";
  const repos: ProjectRepo[] = [];
  const shared: string[] = [];
  if (rootIsRepo) repos.push({ rel: ".", base: root, pinnedSha: null });

  async function scan(relDir: string, depth: number): Promise<boolean> {
    let found = false;
    const entries = await readdir(join(root, relDir), { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (SKIP_NAMES[entry.name]) continue;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (!entry.isDirectory()) {
        if (depth === 1) shared.push(rel);
        continue;
      }
      const kind = await gitKind(join(root, rel));
      if (kind) {
        const repo = await toProjectRepo(root, rel, kind);
        if (repo) {
          repos.push(repo);
          found = true;
          continue;
        }
      }
      const scannable = depth < MAX_DETECT_DEPTH && !entry.name.startsWith(".") && !NO_SCAN_NAMES[entry.name];
      const nested = scannable ? await scan(rel, depth + 1) : false;
      if (nested) found = true;
      else if (depth === 1) shared.push(rel);
    }
    return found;
  }

  await scan("", 1);
  return { projectRoot: root, rootIsRepo, repos, shared };
}

async function resolveStartRef(repo: ProjectRepo, fetch: boolean): Promise<{ startRef: string; startSha: string }> {
  if (repo.pinnedSha) return { startRef: repo.pinnedSha, startSha: repo.pinnedSha };
  let startRef = "HEAD";
  const originHead = await runGit(repo.base, ["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"], 5_000);
  if (originHead.exitCode === 0 && originHead.stdout) {
    startRef = originHead.stdout;
    if (fetch) {
      const branch = startRef.replace(/^origin\//, "");
      await runGit(repo.base, ["fetch", "--quiet", "origin", branch], 20_000);
    }
  }
  const sha = await runGit(repo.base, ["rev-parse", `${startRef}^{commit}`], 5_000);
  if (sha.exitCode !== 0) throw new Error(`${repo.rel}: cannot resolve ${startRef}: ${sha.stderr}`);
  return { startRef, startSha: sha.stdout };
}

export function manifestPathFor(workspacePath: string): string {
  return join(dirname(workspacePath), `.${basename(workspacePath)}.json`);
}

export async function readManifest(workspacePath: string): Promise<ComposedManifest | null> {
  try {
    return JSON.parse(await readFile(manifestPathFor(workspacePath), "utf8")) as ComposedManifest;
  } catch {
    return null;
  }
}

async function addWorktree(manifest: ComposedManifest, repo: ProjectRepo, fetch: boolean): Promise<void> {
  const { startRef, startSha } = await resolveStartRef(repo, fetch);
  const target = repo.rel === "." ? manifest.path : join(manifest.path, repo.rel);
  await mkdir(dirname(target), { recursive: true });
  const res = await runGit(repo.base, ["worktree", "add", "--detach", target, startSha], 120_000);
  if (res.exitCode !== 0) throw new Error(`${repo.rel}: git worktree add failed: ${res.stderr}`);
  manifest.repos.push({ rel: repo.rel, base: repo.base, startRef, startSha, pinned: repo.pinnedSha !== null });
}

async function writeManifest(manifest: ComposedManifest): Promise<void> {
  manifest.repos.sort((a, b) => a.rel.localeCompare(b.rel));
  await writeFile(manifestPathFor(manifest.path), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

async function pathExists(path: string): Promise<boolean> {
  return lstat(path).then(
    () => true,
    () => false,
  );
}

export async function composeWorkspace(params: {
  layout: ProjectLayout;
  dest: string;
  id: string;
  fetch?: boolean;
}): Promise<ComposedManifest> {
  const { layout, id, fetch = true } = params;
  const dest = resolve(params.dest);
  if (existsSync(dest)) throw new Error(`composed workspace path already exists: ${dest}`);
  if (layout.repos.length === 0) throw new Error(`no git repositories found under ${layout.projectRoot}`);
  await mkdir(dirname(dest), { recursive: true });

  const manifest: ComposedManifest = {
    version: 1,
    id,
    projectRoot: layout.projectRoot,
    path: dest,
    createdAt: new Date().toISOString(),
    repos: [],
    links: [],
  };

  const add = (repo: ProjectRepo) => addWorktree(manifest, repo, fetch);

  try {
    // The root repository owns the directory, so it must exist before anything nests inside it.
    const rootRepo = layout.repos.find((r) => r.rel === ".");
    if (rootRepo) await add(rootRepo);
    else await mkdir(dest);
    await mapLimit(
      layout.repos.filter((r) => r.rel !== "."),
      CONCURRENCY,
      add,
    );
    for (const rel of layout.shared) {
      const target = join(dest, rel);
      if (existsSync(target)) continue; // tracked by the root repository
      await symlink(join(layout.projectRoot, rel), target);
      manifest.links.push(rel);
    }
    await writeManifest(manifest);
    return manifest;
  } catch (error) {
    await decomposeManifest(manifest, { force: true });
    throw error;
  }
}

/**
 * Re-reads the project root and brings a composed workspace up to date with it: a repository
 * cloned there since becomes a worktree, a new top-level entry becomes a link. Nothing already in
 * the workspace is moved or removed. Returns null for a directory that is not a composed workspace.
 */
export async function syncComposedWorkspace(workspacePath: string, opts: { fetch?: boolean } = {}): Promise<SyncReport | null> {
  const manifest = await readManifest(resolve(workspacePath));
  if (!manifest) return null;
  const layout = await detectProjectLayout(manifest.projectRoot);
  const report: SyncReport = { added: [], linked: [], skipped: [] };
  const have = new Set(manifest.repos.map((r) => r.rel));

  // One at a time: two new repositories can share a container directory that is still a link.
  for (const repo of layout.repos) {
    if (have.has(repo.rel) || repo.rel === ".") continue;
    // A folder that held no repository at creation was linked whole; it has to become a real directory first.
    const top = repo.rel.split("/")[0];
    const linkIndex = manifest.links.indexOf(top);
    if (linkIndex >= 0) {
      await unlink(join(manifest.path, top));
      manifest.links.splice(linkIndex, 1);
    }
    if (await pathExists(join(manifest.path, repo.rel))) {
      report.skipped.push({ rel: repo.rel, reason: "a file or folder with that name already exists in this workspace" });
      continue;
    }
    try {
      await addWorktree(manifest, repo, opts.fetch ?? true);
      report.added.push(repo.rel);
    } catch (error) {
      report.skipped.push({ rel: repo.rel, reason: error instanceof Error ? error.message : String(error) });
    }
  }

  for (const rel of layout.shared) {
    const target = join(manifest.path, rel);
    if (await pathExists(target)) continue;
    await symlink(join(layout.projectRoot, rel), target);
    manifest.links.push(rel);
    report.linked.push(rel);
  }

  await writeManifest(manifest);
  return report;
}

export async function composedStatus(manifest: ComposedManifest): Promise<RepoStatus[]> {
  return mapLimit(manifest.repos, CONCURRENCY, async (repo) => {
    const dir = repo.rel === "." ? manifest.path : join(manifest.path, repo.rel);
    const [branch, status, ahead] = await Promise.all([
      runGit(dir, ["symbolic-ref", "-q", "--short", "HEAD"], 5_000),
      runGit(dir, ["status", "--porcelain"], 10_000),
      runGit(dir, ["rev-list", "--count", `${repo.startSha}..HEAD`], 5_000),
    ]);
    return {
      rel: repo.rel,
      branch: branch.exitCode === 0 && branch.stdout ? branch.stdout : null,
      dirty: status.stdout ? status.stdout.split("\n").length : 0,
      ahead: Number(ahead.stdout) || 0,
      pinned: repo.pinned,
    };
  });
}

async function decomposeManifest(manifest: ComposedManifest, opts: { force: boolean }): Promise<DecomposeReport> {
  const report: DecomposeReport = { removed: [], kept: [], rescued: [], directoryRemoved: false };

  for (const rel of manifest.links) {
    await unlink(join(manifest.path, rel)).catch(() => undefined);
  }

  async function remove(repo: ComposedRepo): Promise<void> {
    const dir = repo.rel === "." ? manifest.path : join(manifest.path, repo.rel);
    if (!existsSync(dir)) {
      await runGit(repo.base, ["worktree", "prune"], 10_000);
      return;
    }
    if (!opts.force) {
      const status = await runGit(dir, ["status", "--porcelain"], 10_000);
      if (status.exitCode !== 0 || status.stdout) {
        report.kept.push({ rel: repo.rel, reason: status.stdout ? "uncommitted changes" : status.stderr });
        return;
      }
      // Commits made on a detached HEAD would become unreachable once the worktree is gone.
      const head = await runGit(dir, ["rev-parse", "HEAD"], 5_000);
      const reachable = await runGit(dir, ["for-each-ref", "--contains", "HEAD", "--count=1"], 10_000);
      if (head.exitCode === 0 && head.stdout !== repo.startSha && !reachable.stdout) {
        const ref = `refs/streams/kept/${manifest.id}`;
        await runGit(repo.base, ["update-ref", ref, head.stdout], 5_000);
        report.rescued.push({ rel: repo.rel, ref });
      }
    }
    const res = await runGit(repo.base, ["worktree", "remove", ...(opts.force ? ["--force"] : []), dir], 60_000);
    if (res.exitCode === 0) report.removed.push(repo.rel);
    else report.kept.push({ rel: repo.rel, reason: res.stderr });
  }

  // Nested worktrees first: the root worktree cannot be removed while they sit inside it.
  const nested = manifest.repos.filter((r) => r.rel !== ".");
  await mapLimit(nested, CONCURRENCY, remove);
  const keptNested = report.kept.length > 0;
  const rootRepo = manifest.repos.find((r) => r.rel === ".");
  if (rootRepo) {
    if (keptNested) report.kept.push({ rel: ".", reason: "nested worktrees kept" });
    else {
      // Empty parent directories of removed nested worktrees block `git worktree remove`.
      await pruneEmptyDirs(manifest.path, nested);
      await remove(rootRepo);
    }
  }

  if (report.kept.length === 0) {
    if (!rootRepo) {
      await pruneEmptyDirs(manifest.path, nested);
      await rmdir(manifest.path).catch(() => undefined);
    }
    report.directoryRemoved = !existsSync(manifest.path);
    if (report.directoryRemoved) await rm(manifestPathFor(manifest.path), { force: true });
  }
  return report;
}

async function pruneEmptyDirs(root: string, repos: ComposedRepo[]): Promise<void> {
  const parents = new Set<string>();
  for (const repo of repos) {
    let parent = dirname(repo.rel);
    while (parent !== ".") {
      parents.add(parent);
      parent = dirname(parent);
    }
  }
  for (const rel of Array.from(parents).sort((a, b) => b.length - a.length)) {
    await rmdir(join(root, rel)).catch(() => undefined);
  }
}

export async function decomposeWorkspace(workspacePath: string): Promise<DecomposeReport | null> {
  const manifest = await readManifest(resolve(workspacePath));
  if (!manifest) return null;
  return decomposeManifest(manifest, { force: false });
}

export function formatComposedPrompt(manifest: ComposedManifest, statuses: RepoStatus[]): string {
  const byRel = new Map(statuses.map((s) => [s.rel, s]));
  const lines = [
    "## Multi-Repo Workspace",
    `This workspace (\`${manifest.path}\`) is an isolated checkout of the whole project: every repository below is its own git worktree, private to this stream. Other streams and the shared checkout at \`${manifest.projectRoot}\` are unaffected by anything you do here.`,
    "- Each repository starts on a detached HEAD at its default branch. Before the first commit in a repository, create a branch there (`git -C <repo> switch -c <type>/<topic>`); use the same branch name in every repository this stream changes.",
    "- Git commands act on one repository: run them with `git -C <repo>` (selective commits: `commit.draft(repo=\"<repo>\")`). Open one PR per repository changed.",
    "- NEVER create additional worktrees (`git worktree add`, `wt`) and NEVER edit files under the shared checkout; this workspace already is the isolated copy.",
    "",
    "Repositories:",
  ];
  for (const repo of manifest.repos) {
    const s = byRel.get(repo.rel);
    const where = repo.pinned
      ? `pinned at ${repo.startSha.slice(0, 8)} (read-only reference)`
      : s?.branch
        ? `branch \`${s.branch}\`${s.ahead ? `, ${s.ahead} commit(s) ahead of ${repo.startRef}` : ""}`
        : `detached at ${repo.startRef}`;
    const dirty = s?.dirty ? `, ${s.dirty} uncommitted change(s)` : "";
    lines.push(`- \`${repo.rel === "." ? "./" : `${repo.rel}/`}\` — ${where}${dirty}`);
  }
  return lines.join("\n");
}
