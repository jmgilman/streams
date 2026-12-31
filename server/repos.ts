import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { DiffScope, RepoFileChange, RepoPullRequest, RepoState } from "../shared/contracts";
import { detectProjectLayout, readManifest } from "./compose";
import { runGit } from "./git";

/**
 * Per-repository state of a multi-repo workspace: the branch each repository is on, what changed
 * since the commit it started from, and the diff itself. Works for a composed workspace (repos
 * and start commits come from its manifest) and for any other directory holding several repos.
 */

const execFileAsync = promisify(execFile);
const CONCURRENCY = 8;
const MAX_DIFF_BYTES = 2 * 1024 * 1024;
const MAX_UNTRACKED_FILES = 100;
const MAX_COUNTED_FILE_BYTES = 1024 * 1024;
const MAX_FINGERPRINT_FILES = 500;
const PR_TTL_MS = 60_000;
const GIT_OPTS = ["-c", "core.quotePath=false"];
/** Marks a repository compared against whatever its branch tracks. */
const UPSTREAM = "@{upstream}";

/** Untracked leftovers that are never part of a stream's work. */
function isIgnoredUntracked(path: string): boolean {
  return path.startsWith(".wt/") || path === ".DS_Store" || path.endsWith("/.DS_Store");
}

export interface RepoTarget {
  rel: string;
  dir: string;
  /** Ref the work is compared against; a commit sha for pinned repositories. */
  baseRef: string;
  /** Commit the repository started from, when a manifest recorded it. */
  baseSha: string | null;
  pinned: boolean;
}

export interface WorkspaceRepoTargets {
  root: string;
  composed: boolean;
  repos: RepoTarget[];
}

export async function resolveRepoTargets(cwd: string): Promise<WorkspaceRepoTargets> {
  const root = resolve(cwd);
  const manifest = await readManifest(root);
  if (manifest) {
    return {
      root,
      composed: true,
      repos: manifest.repos.map((r) => ({
        rel: r.rel,
        dir: r.rel === "." ? root : join(root, r.rel),
        // A repository without a remote default branch recorded "HEAD", which moves with the work.
        baseRef: r.startRef === "HEAD" ? r.startSha : r.startRef,
        baseSha: r.startSha,
        pinned: r.pinned,
      })),
    };
  }
  const layout = await detectProjectLayout(root);
  if (!layout.repos.some((r) => r.rel !== ".")) return { root, composed: false, repos: [] };
  return {
    root,
    composed: false,
    repos: layout.repos.map((r) => ({
      rel: r.rel,
      dir: r.rel === "." ? root : join(root, r.rel),
      // Outside a composed workspace the question is "what is not on the remote yet".
      baseRef: r.pinnedSha ?? UPSTREAM,
      baseSha: r.pinnedSha,
      pinned: r.pinnedSha !== null,
    })),
  };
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

interface PorcelainStatus {
  head: string;
  branch: string | null;
  upstream: string | null;
  unpushed: number | null;
  /** Paths with staged, unstaged or untracked changes. */
  uncommitted: Map<string, string>;
}

export function parsePorcelainV2(out: string): PorcelainStatus {
  const status: PorcelainStatus = { head: "", branch: null, upstream: null, unpushed: null, uncommitted: new Map() };
  for (const line of out.split("\n")) {
    if (line.startsWith("# branch.oid ")) status.head = line.slice(13);
    else if (line.startsWith("# branch.head ")) status.branch = line.slice(14) === "(detached)" ? null : line.slice(14);
    else if (line.startsWith("# branch.upstream ")) status.upstream = line.slice(18);
    else if (line.startsWith("# branch.ab ")) status.unpushed = Number(line.slice(12).split(" ")[0]) || 0;
    else if (line.startsWith("? ")) {
      if (!isIgnoredUntracked(line.slice(2))) status.uncommitted.set(line.slice(2), "?");
    } else if (line.startsWith("1 ")) status.uncommitted.set(line.split(" ").slice(8).join(" "), "M");
    else if (line.startsWith("2 ")) {
      // A rename is listed as a delete plus an add, so both of its paths are uncommitted.
      for (const path of line.split(" ").slice(9).join(" ").split("\t")) status.uncommitted.set(path, "M");
    } else if (line.startsWith("u ")) status.uncommitted.set(line.split(" ").slice(10).join(" "), "U");
  }
  return status;
}

/** The same-named branch on origin, for a branch pushed without tracking set up. */
async function sameNamedRemoteBranch(dir: string, branch: string): Promise<string | null> {
  const ref = `origin/${branch}`;
  const res = await runGit(dir, ["rev-parse", "-q", "--verify", `refs/remotes/${ref}`], 5_000);
  return res.exitCode === 0 ? ref : null;
}

/** What the checked-out branch is pushed to, as far as the local clone knows. */
async function upstreamRef(dir: string): Promise<string | null> {
  const tracked = await runGit(dir, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", UPSTREAM], 5_000);
  if (tracked.exitCode === 0 && tracked.stdout) return tracked.stdout;
  const branch = await runGit(dir, ["symbolic-ref", "-q", "--short", "HEAD"], 5_000);
  return branch.exitCode === 0 && branch.stdout ? sameNamedRemoteBranch(dir, branch.stdout) : null;
}

/**
 * Commit the repository's work is measured from: where it diverged from its base ref, and the
 * ref that was used. `upstream` saves the lookup when the caller already knows it.
 */
async function resolveBase(target: RepoTarget, upstream?: string | null): Promise<{ sha: string; ref: string }> {
  let refs = [target.baseRef];
  if (target.baseRef === UPSTREAM) {
    const pushed = upstream === undefined ? await upstreamRef(target.dir) : upstream;
    refs = pushed ? [pushed, "origin/HEAD"] : ["origin/HEAD"];
  }
  for (const ref of refs) {
    const mergeBase = await runGit(target.dir, ["merge-base", "HEAD", ref], 5_000);
    if (mergeBase.exitCode === 0 && mergeBase.stdout) return { sha: mergeBase.stdout, ref };
  }
  // Nothing to compare with: only uncommitted work can be shown.
  return target.baseSha ? { sha: target.baseSha, ref: target.baseSha } : { sha: "HEAD", ref: "HEAD" };
}

function refLabel(ref: string): string {
  return /^[0-9a-f]{40}$/.test(ref) ? ref.slice(0, 8) : ref;
}

async function repoState(target: RepoTarget): Promise<RepoState> {
  const state: RepoState = {
    rel: target.rel,
    dir: target.dir,
    branch: null,
    head: "",
    pinned: target.pinned,
    baseRef: refLabel(target.baseRef),
    upstream: null,
    unpushed: null,
    ahead: 0,
    uncommitted: 0,
    additions: 0,
    deletions: 0,
    files: [],
    fingerprint: "",
    error: null,
  };
  // Every untracked file is listed, as the diff lists them, instead of one row per new folder.
  const res = await runGit(
    target.dir,
    [...GIT_OPTS, "status", "--porcelain=v2", "--branch", "--untracked-files=all"],
    15_000,
  );
  if (res.exitCode !== 0) return { ...state, error: res.stderr || "git status failed" };
  const status = parsePorcelainV2(res.stdout);
  state.head = status.head;
  state.fingerprint = status.head;
  state.branch = status.branch;
  state.upstream = status.upstream;
  if (target.baseRef === UPSTREAM) state.baseRef = status.upstream ?? "origin/HEAD";
  state.unpushed = status.unpushed;
  state.uncommitted = status.uncommitted.size;
  // The common case: nothing touched since the workspace was created.
  if (status.uncommitted.size === 0 && target.baseSha === status.head) return state;

  if (status.branch && !status.upstream) {
    state.upstream = await sameNamedRemoteBranch(target.dir, status.branch);
    if (state.upstream) {
      const unpushed = await runGit(target.dir, ["rev-list", "--count", `${state.upstream}..HEAD`], 5_000);
      state.unpushed = Number(unpushed.stdout) || 0;
    }
  }
  const { sha: base, ref } = await resolveBase(target, state.upstream);
  state.baseRef = refLabel(ref);
  if (status.uncommitted.size === 0 && base === status.head) return state;
  const [diff, ahead, fingerprint] = await Promise.all([
    runGit(target.dir, [...GIT_OPTS, "diff", "--no-renames", "--raw", "--numstat", base], 30_000),
    runGit(target.dir, ["rev-list", "--count", `${base}..HEAD`], 5_000),
    worktreeFingerprint(target.dir, `${status.head}\0${base}`, status.uncommitted),
  ]);
  if (diff.exitCode !== 0) return { ...state, error: diff.stderr || "git diff failed" };
  state.ahead = Number(ahead.stdout) || 0;
  state.fingerprint = fingerprint;

  const files = new Map<string, RepoFileChange>();
  for (const line of diff.stdout.split("\n")) {
    if (!line) continue;
    const tab = line.indexOf("\t");
    if (line.startsWith(":")) {
      const path = line.slice(tab + 1);
      files.set(path, {
        path,
        status: line.slice(0, tab).split(" ")[4]?.[0] ?? "M",
        additions: null,
        deletions: null,
        uncommitted: status.uncommitted.has(path),
      });
      continue;
    }
    const [added, deleted, path] = line.split("\t");
    const file = files.get(path);
    if (!file || added === "-") continue; // "-" marks a binary file
    file.additions = Number(added);
    file.deletions = Number(deleted);
    state.additions += file.additions;
    state.deletions += file.deletions;
  }
  const untracked = Array.from(status.uncommitted).filter(([, kind]) => kind === "?");
  for (const [index, [path]] of untracked.entries()) {
    // Lines are counted for as many new files as the diff will show.
    const additions =
      index >= MAX_UNTRACKED_FILES || path.endsWith("/") ? null : await countLines(join(target.dir, path));
    files.set(path, { path, status: "?", additions, deletions: additions === null ? null : 0, uncommitted: true });
    state.additions += additions ?? 0;
  }
  state.files = Array.from(files.values()).sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));
  return state;
}

/**
 * Changes whenever an uncommitted file is rewritten, even when its line counts stay the same,
 * so an open diff knows to re-read.
 */
async function worktreeFingerprint(dir: string, seed: string, uncommitted: Map<string, string>): Promise<string> {
  const paths = Array.from(uncommitted.keys()).slice(0, MAX_FINGERPRINT_FILES);
  const stamps = await Promise.all(
    paths.map(async (path) => {
      try {
        const info = await stat(join(dir, path));
        return `${path}\0${info.size}:${info.mtimeMs}`;
      } catch {
        return `${path}\0gone`;
      }
    }),
  );
  return createHash("sha1").update(seed).update(stamps.join("\0")).digest("hex").slice(0, 16);
}

/** Lines an untracked text file would add; null for binary, large or unreadable files. */
async function countLines(file: string): Promise<number | null> {
  try {
    if ((await stat(file)).size > MAX_COUNTED_FILE_BYTES) return null;
    const text = await readFile(file, "utf8");
    if (text.includes("\0")) return null;
    if (text.length === 0) return 0;
    let lines = text.endsWith("\n") ? 0 : 1;
    for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) lines += 1;
    return lines;
  } catch {
    return null;
  }
}

export async function workspaceRepoStates(targets: WorkspaceRepoTargets): Promise<RepoState[]> {
  return mapLimit(targets.repos, CONCURRENCY, repoState);
}

export async function repoDiff(
  target: RepoTarget,
  path?: string,
  scope: DiffScope = "all",
): Promise<{ diff: string; truncated: boolean }> {
  if (path !== undefined && (isAbsolute(path) || path.split("/").includes(".."))) {
    throw new Error(`invalid path: ${path}`);
  }
  // Uncommitted work is everything after HEAD; the other scopes start where the work began.
  const base = scope === "uncommitted" ? "HEAD" : (await resolveBase(target)).sha;
  const range = scope === "committed" ? [base, "HEAD"] : [base];
  const only = path ? ["--", path] : [];
  const tracked = await runGit(
    target.dir,
    [...GIT_OPTS, "diff", "--no-renames", "--no-color", "--no-ext-diff", ...range, ...only],
    60_000,
  );
  if (tracked.exitCode !== 0 && !tracked.stdout) throw new Error(tracked.stderr || "git diff failed");
  const parts = tracked.stdout ? [tracked.stdout] : [];
  let size = tracked.stdout.length;
  // A failed command that still produced output overflowed the buffer.
  let truncated = tracked.exitCode !== 0;

  const untracked =
    scope === "committed"
      ? null
      : await runGit(target.dir, [...GIT_OPTS, "ls-files", "--others", "--exclude-standard", ...only], 15_000);
  const untrackedFiles = untracked?.stdout ? untracked.stdout.split("\n").filter((f) => !isIgnoredUntracked(f)) : [];
  if (untrackedFiles.length > MAX_UNTRACKED_FILES) truncated = true;
  for (const file of untrackedFiles.slice(0, MAX_UNTRACKED_FILES)) {
    if (size > MAX_DIFF_BYTES) break;
    // Exits 1 when the files differ, which is always.
    const added = await runGit(
      target.dir,
      [...GIT_OPTS, "diff", "--no-index", "--no-color", "--no-ext-diff", "--", "/dev/null", file],
      15_000,
    );
    if (!added.stdout) continue;
    parts.push(added.stdout);
    size += added.stdout.length;
  }

  let diff = parts.join("\n");
  if (diff.length > MAX_DIFF_BYTES) {
    diff = diff.slice(0, diff.lastIndexOf("\n", MAX_DIFF_BYTES));
    truncated = true;
  }
  return { diff, truncated };
}

const prCache = new Map<string, { at: number; value: RepoPullRequest | null }>();

async function repoPullRequest(dir: string, branch: string): Promise<RepoPullRequest | null> {
  const key = `${dir}\0${branch}`;
  const cached = prCache.get(key);
  if (cached && Date.now() - cached.at < PR_TTL_MS) return cached.value;
  let value: RepoPullRequest | null = null;
  try {
    // Resolves the checked-out branch through its push remote, so a fork's same-named branch
    // is never mistaken for this one.
    const { stdout } = await execFileAsync("gh", ["pr", "view", "--json", "number,title,url,state,isDraft"], {
      cwd: dir,
      timeout: 15_000,
      env: { ...process.env, GH_PROMPT_DISABLED: "1" },
    });
    const pr = JSON.parse(stdout) as { number: number; title: string; url: string; state: string; isDraft: boolean };
    value = {
      number: pr.number,
      title: pr.title,
      url: pr.url,
      state: pr.isDraft && pr.state === "OPEN" ? "draft" : (pr.state.toLowerCase() as RepoPullRequest["state"]),
    };
  } catch {
    /* no pull request for this branch, or no gh, no remote, offline */
  }
  prCache.set(key, { at: Date.now(), value });
  return value;
}

/** Pull requests for the repositories that sit on a pushed branch, keyed by repository path. */
export async function workspacePullRequests(targets: WorkspaceRepoTargets): Promise<Record<string, RepoPullRequest>> {
  const prs: Record<string, RepoPullRequest> = {};
  await mapLimit(
    targets.repos.filter((t) => !t.pinned),
    4,
    async (target) => {
      const res = await runGit(target.dir, ["status", "--porcelain=v2", "--branch", "--untracked-files=no"], 10_000);
      const status = parsePorcelainV2(res.stdout);
      if (!status.branch) return;
      const upstream = status.upstream ?? (await sameNamedRemoteBranch(target.dir, status.branch));
      if (!upstream) return;
      // The default branch is where pull requests land, never the head of one.
      const defaultBranch = await runGit(target.dir, ["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"], 5_000);
      if (defaultBranch.stdout === upstream) return;
      const pr = await repoPullRequest(target.dir, status.branch);
      if (pr) prs[target.rel] = pr;
    },
  );
  return prs;
}
