import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { RepoFileChange, RepoPullRequest, RepoState } from "../shared/contracts";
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
const PR_TTL_MS = 60_000;
const GIT_OPTS = ["-c", "core.quotePath=false"];
/** Untracked leftovers that are never part of a stream's work. */
const IGNORED_UNTRACKED: Record<string, true> = { ".wt/": true, ".DS_Store": true };
/** Marks a repository compared against whatever its branch tracks. */
const UPSTREAM = "@{upstream}";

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
      if (!IGNORED_UNTRACKED[line.slice(2)]) status.uncommitted.set(line.slice(2), "?");
    }
    else if (line.startsWith("1 ")) status.uncommitted.set(line.split(" ").slice(8).join(" "), "M");
    else if (line.startsWith("2 ")) status.uncommitted.set(line.split(" ").slice(9).join(" ").split("\t")[0], "M");
    else if (line.startsWith("u ")) status.uncommitted.set(line.split(" ").slice(10).join(" "), "U");
  }
  return status;
}

/** Commit the repository's work is measured from: where it diverged from its base ref. */
async function resolveBase(target: RepoTarget): Promise<string> {
  for (const ref of target.baseRef === UPSTREAM ? [UPSTREAM, "origin/HEAD"] : [target.baseRef]) {
    const mergeBase = await runGit(target.dir, ["merge-base", "HEAD", ref], 5_000);
    if (mergeBase.exitCode === 0 && mergeBase.stdout) return mergeBase.stdout;
  }
  return target.baseSha ?? "HEAD";
}

async function repoState(target: RepoTarget): Promise<RepoState> {
  const state: RepoState = {
    rel: target.rel,
    dir: target.dir,
    branch: null,
    head: "",
    pinned: target.pinned,
    baseRef: /^[0-9a-f]{40}$/.test(target.baseRef) ? target.baseRef.slice(0, 8) : target.baseRef,
    upstream: null,
    unpushed: null,
    ahead: 0,
    uncommitted: 0,
    additions: 0,
    deletions: 0,
    files: [],
    error: null,
  };
  const res = await runGit(target.dir, [...GIT_OPTS, "status", "--porcelain=v2", "--branch"], 15_000);
  if (res.exitCode !== 0) return { ...state, error: res.stderr || "git status failed" };
  const status = parsePorcelainV2(res.stdout);
  state.head = status.head;
  state.branch = status.branch;
  state.upstream = status.upstream;
  if (target.baseRef === UPSTREAM) state.baseRef = status.upstream ?? "origin/HEAD";
  state.unpushed = status.unpushed;
  state.uncommitted = status.uncommitted.size;
  // The common case: nothing touched since the workspace was created.
  if (status.uncommitted.size === 0 && target.baseSha === status.head) return state;

  const base = await resolveBase(target);
  if (status.uncommitted.size === 0 && base === status.head) return state;
  const [diff, ahead] = await Promise.all([
    runGit(target.dir, [...GIT_OPTS, "diff", "--no-renames", "--raw", "--numstat", base], 30_000),
    runGit(target.dir, ["rev-list", "--count", `${base}..HEAD`], 5_000),
  ]);
  state.ahead = Number(ahead.stdout) || 0;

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
  for (const [path] of untracked.slice(0, MAX_UNTRACKED_FILES)) {
    const additions = path.endsWith("/") ? null : await countLines(join(target.dir, path));
    files.set(path, { path, status: "?", additions, deletions: additions === null ? null : 0, uncommitted: true });
    state.additions += additions ?? 0;
  }
  state.files = Array.from(files.values()).sort((a, b) => a.path.localeCompare(b.path));
  return state;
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
): Promise<{ diff: string; truncated: boolean }> {
  if (path !== undefined && (isAbsolute(path) || path.split("/").includes(".."))) {
    throw new Error(`invalid path: ${path}`);
  }
  const base = await resolveBase(target);
  const scope = path ? ["--", path] : [];
  const tracked = await runGit(
    target.dir,
    [...GIT_OPTS, "diff", "--no-renames", "--no-color", "--no-ext-diff", base, ...scope],
    60_000,
  );
  const parts = tracked.stdout ? [tracked.stdout] : [];
  let size = tracked.stdout.length;
  // A failed command that still produced output overflowed the buffer.
  let truncated = tracked.exitCode !== 0 && tracked.stdout.length > 0;

  const untracked = await runGit(target.dir, [...GIT_OPTS, "ls-files", "--others", "--exclude-standard", ...scope], 15_000);
  const untrackedFiles = untracked.stdout ? untracked.stdout.split("\n") : [];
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
      if (!status.branch || !status.upstream) return;
      // The default branch is where pull requests land, never the head of one.
      const defaultBranch = await runGit(target.dir, ["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"], 5_000);
      if (defaultBranch.stdout === status.upstream) return;
      const pr = await repoPullRequest(target.dir, status.branch);
      if (pr) prs[target.rel] = pr;
    },
  );
  return prs;
}
