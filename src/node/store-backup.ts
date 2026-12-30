/**
 * Store backup: the engine's store (`<data home>/<database id>/`) kept as a git repository of its
 * own, committed on a regular schedule (every 60 s by default) and pushed to a private remote (a
 * GitHub repository, any git server). The store holds what the vault does not: the journal (undo),
 * the transaction logs (history, time travel, restores), the blobs they point to, the change feed
 * and the named tokens' hashes. With the vault's own git sync (git-sync.ts), a restore finds both at
 * the same moment.
 *
 * What is tracked is a fixed list (`.gitignore` written by the engine ignores everything else), so
 * a file the engine adds later, or a program drops in the store, is never pushed by surprise:
 *
 *   tracked      journal/, blobs/, transaction_log/ (and delta_log/ of older engines), changes/,
 *                database_moves.jsonl, tokens.json (SHA-256 hashes only, never a token)
 *   not tracked  settings.json (the owner token, settings), webhooks.json (the webhooks' secrets),
 *                engine.lock, store.json, migration.json (this machine's state), semantic/ and
 *                logs/ (rebuilt or rewritten by the engine), anything else
 *
 * Timing (`every`, the setting `storeBackupIntervalSeconds`, at least 10 s):
 *   - at each tick, nothing changed (`git status --porcelain` empty): nothing happens;
 *   - something changed: the backup waits until the engine is idle, no operation running and none
 *     for `quietMs` (3 s), then holds the engine's write lock (`withLogLock`, which every write of
 *     the journal, transaction logs and blobs takes, hand edits included) only for `git add -A` and
 *     `git commit`. An operation writes several files (a journal line, log versions, blobs): a
 *     commit between two operations is a consistent snapshot. Operations that arrive meanwhile wait;
 *   - the engine still busy when half the interval has passed: the next tick tries again. After
 *     `MAX_BUSY_TICKS` (5) busy ticks in a row, the next tick takes the lock anyway, at the first
 *     gap between two operations;
 *   - the push runs once the lock is released; a failed push is retried with backoff (the period,
 *     doubled at each failure, at most 30 min);
 *   - at start: a commit and push at once (after a forced stop, what the last run left
 *     uncommitted, once the git locks it left are removed); on stop: a last commit and push,
 *     whatever the backoff, within `stopTimeoutMs` (15 s): past it, git is killed;
 *   - under the lock, no automatic `git gc` (`-c gc.auto=0`); `git gc --auto` runs after the push;
 *   - the engine says which store files it wrote (`changes`): a tick with none runs no git at all,
 *     and the `git add` under the lock stages only their folders (the one before it, outside the
 *     lock, stages the rest); the repository keeps git's untracked cache (`core.untrackedCache`,
 *     `feature.manyFiles`), so `git status` and `git add` do not read every folder again;
 *   - a file over 95 MB (GitHub refuses files over 100 MB) stops the push, with a hint in the status;
 *     once the store no longer holds it, one commit takes the place of those that did.
 *
 * A failed git step is always an error in the status, until that step works again. After a power
 * loss git's newest files can be empty or missing (it syncs them only when `core.fsync` says so, as
 * it does here: {@link prepareStoreRepo}), and nothing can be committed or pushed any more. The
 * backup then starts its repository again: the damaged one is set aside (`.git-damaged-<time>`), a
 * new one commits the store as it is, and the push joins it to the history the remote has. The
 * store's own files are never touched.
 *
 * Git never prompts and has a time limit (`runGit` in git-sync.ts): a git killed is a failure.
 * `datanotes store backup` makes the first commit and push with {@link StoreBackup.once}: no stop
 * deadline, a long limit for the local steps (a large store's first commit takes minutes).
 *
 * Git runs as the user running the engine (its identity, credential helper and SSH keys), as in
 * git-sync.ts. The store's repository takes the `core.sshCommand` of the vault's repository when
 * it has none (Windows: OpenSSH and its agent, not Git's bundled ssh). Files are stored byte for byte (`.gitattributes`: `* -text`).
 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { eachLimit } from "../core/database-move";
import type { App } from "../core/host";
import { guidanceOf, guide, GuidedError, type Guidance } from "../core/hints";
import { onStoreChange, storeKey } from "../core/store";
import { messageOf } from "../core/message";
import { redactUrlCredentials, stripLeadingUserinfo } from "../core/url-credentials";
import { forgetSshCommand, isNetworkGit, NETWORK_TIMEOUT_MS, runGit, type GitRunner } from "./git-sync";
import { retrying } from "./store-setup";

/** What the backup keeps: folders end with `/`. */
export const BACKUP_TRACKED = ["journal/", "blobs/", "transaction_log/", "changes/", "database_moves.jsonl", "tokens.json"] as const;

/** The store's `.gitignore`: everything ignored but the tracked list (and temporary files in it). */
export const STORE_GITIGNORE = [
  "# Written by the Datanotes engine (store backup): only the files that rebuild history and undo",
  "# are tracked. Secrets (settings.json, webhooks.json) and this machine's state stay out.",
  "/*",
  "!/.gitignore",
  "!/.gitattributes",
  ...BACKUP_TRACKED.map((t) => `!/${t}`),
  "*.tmp",
  "*.migrating",
  "",
].join("\n");

/** Files kept byte for byte: no line-ending conversion on any machine. */
export const STORE_GITATTRIBUTES = "* -text\n";

/** The commit trailer naming the database: a restore checks it against the vault's id. */
export const DATABASE_ID_TRAILER = "Database-Id";

/** The database a commit's message names (lower case), null when it names none. */
export function databaseIdOf(message: string): string | null {
  // [ \t]*: an empty trailer never takes the next line's first word as the id
  return new RegExp(`^${DATABASE_ID_TRAILER}:[ \\t]*(\\S+)`, "m").exec(message)?.[1]!.toLowerCase() ?? null;
}

const BRANCH = "main";

/** Lock files of the store's repository that a killed git leaves behind (relative to `.git/`). */
const STALE_LOCKS = ["index.lock", "HEAD.lock", `refs/heads/${BRANCH}.lock`, `refs/remotes/origin/${BRANCH}.lock`];

/**
 * Options of the git commands run under the engine's write lock: no automatic housekeeping (a
 * `git gc` of a large store takes minutes, and every operation would wait for it). It runs after
 * the push instead ({@link StoreBackup.housekeeping}).
 */
const NO_AUTO_GC = ["-c", "gc.auto=0", "-c", "maintenance.auto=false"];

/** A repository set aside because it was damaged, in the store: `.git-damaged-2026-10-10T08-12-00-000Z`. */
const DAMAGED_RE = /^\.git-damaged-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/;

/** The repositories set aside in the store, by when (ms), newest first. */
function setAside(store: string): number[] {
  return fs
    .readdirSync(store)
    .map((name) => DAMAGED_RE.exec(name))
    .filter((m) => m !== null)
    .map(([, day, h, min, s, ms]) => Date.parse(`${day}T${h}:${min}:${s}.${ms}Z`))
    .sort((a, b) => b - a);
}

/** How long after a repository was set aside another one can be: a disk that keeps losing files needs a person. */
const START_AGAIN_MS = 24 * 3600_000;

/** How often a failing git step has the repository checked: `git fsck` reads every loose object. */
const CHECK_EVERY_MS = 3600_000;

/** The largest file the backup pushes: 95 MB, under GitHub's limit of 100 MB a file. */
export const MAX_FILE_BYTES = 95 * 1024 * 1024;

/** How long a stop waits for the last commit and push before it kills git (the stop of `datanotes stop` waits 60 s). */
export const STOP_TIMEOUT_MS = 15_000;

/** A remote URL without its credentials (`https://user:token@host/x` → `https://host/x`). */
export function redactRemote(url: string): string {
  return stripLeadingUserinfo(url);
}

/** A text (a git error) with every URL's credentials removed. */
function redactText(text: string): string {
  return redactUrlCredentials(text);
}

async function git(run: GitRunner, cwd: string, ...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return run(args, cwd);
}

function writeIfChanged(file: string, text: string): void {
  try {
    if (fs.readFileSync(file, "utf8") === text) return;
  } catch {
    // not there yet
  }
  fs.writeFileSync(file, text);
}

/**
 * Whether git finds a repository in this `.git`: its HEAD names a branch or a commit. Without one
 * (never made, or emptied by a power loss) git would take a repository in a folder above the store
 * for the store's. A `.git` that is a file points to a repository elsewhere: left to git.
 */
function isRepo(dotGit: string): boolean {
  try {
    if (!fs.statSync(dotGit).isDirectory()) return true;
    return /^(ref: refs\/|[0-9a-f]{40})/.test(fs.readFileSync(path.join(dotGit, "HEAD"), "utf8"));
  } catch {
    return false;
  }
}

/** How the store's repository reaches its remote over SSH. */
export interface StoreRepoSsh {
  /** The vault: when the store's repository has no `core.sshCommand`, the one of the vault's repository is copied. */
  vault?: string;
  /** The SSH command to save as the store's `core.sshCommand`, whatever is there. */
  sshCommand?: string;
}

/**
 * The SSH command of the store's repository: `ssh.sshCommand` when given; otherwise, when the
 * store has none, the `core.sshCommand` of the vault's own repository (git sync's). On Windows the
 * user's key often lives in the Windows ssh-agent, which only Windows' OpenSSH
 * (`C:/Windows/System32/OpenSSH/ssh.exe`) reaches: Git's bundled ssh does not, and fails with
 * "Permission denied (publickey)".
 */
async function setSshCommand(store: string, ssh: StoreRepoSsh, run: GitRunner): Promise<void> {
  let command = ssh.sshCommand?.trim();
  if (!command) {
    if (!ssh.vault || (await git(run, store, "config", "--local", "--get", "core.sshCommand")).code === 0) return;
    // --local: the vault's repository only (a global setting already applies to the store)
    const inherited = fs.existsSync(ssh.vault) ? await git(run, ssh.vault, "config", "--local", "--get", "core.sshCommand") : null;
    command = inherited?.code === 0 ? inherited.stdout.trim() : "";
    if (!command) return;
  }
  const set = await git(run, store, "config", "core.sshCommand", command);
  if (set.code !== 0) throw new Error(`git config core.sshCommand: ${set.stderr.trim() || set.stdout.trim()}`);
  forgetSshCommand(store);
}

/**
 * Make the store a git repository ready to back up: `git init` (branch main) when it is not one,
 * the engine's `.gitignore` and `.gitattributes`, everything git writes synced to the disk, an
 * identity when git has none, the SSH command ({@link StoreRepoSsh}), and the remote `origin` set to
 * `remote` (left as it is when `remote` is null). Throws when git fails.
 */
export async function prepareStoreRepo(store: string, remote: string | null, run: GitRunner = runGit, ssh: StoreRepoSsh = {}): Promise<void> {
  fs.mkdirSync(store, { recursive: true });
  const fail = (what: string, r: { stderr: string; stdout: string }) => new Error(`git ${what}: ${redactText(r.stderr.trim() || r.stdout.trim())}`);
  const dotGit = path.join(store, ".git");
  // a configuration that a power loss left full of zeros stops every git command: written again
  // below, with the remote of the settings
  const config = path.join(dotGit, "config");
  if (fs.existsSync(config) && fs.readFileSync(config).includes(0)) fs.rmSync(config);
  if (!isRepo(dotGit)) {
    // git init keeps a HEAD that is there, whatever it holds
    fs.rmSync(path.join(dotGit, "HEAD"), { force: true });
    const init = await git(run, store, "init", "-q");
    if (init.code !== 0) throw fail("init", init);
    await git(run, store, "symbolic-ref", "HEAD", `refs/heads/${BRANCH}`);
  }
  writeIfChanged(path.join(store, ".gitignore"), STORE_GITIGNORE);
  writeIfChanged(path.join(store, ".gitattributes"), STORE_GITATTRIBUTES);
  await git(run, store, "config", "core.autocrlf", "false");
  // Git for Windows refuses paths over 260 characters without it (the store sits under the user's
  // data folder, so a long user name or note name gets there); other systems ignore it
  await git(run, store, "config", "core.longpaths", "true");
  // thousands of files (one per version of a table's log): git keeps what it knows of the folders
  await git(run, store, "config", "feature.manyFiles", "true");
  await git(run, store, "config", "core.untrackedCache", "true");
  // by default git syncs neither its loose objects nor the branch: a power loss leaves the last
  // commits as empty files. Another value set by hand stays (git before 2.36 does not know it)
  if ((await git(run, store, "config", "--local", "--get", "core.fsync")).code !== 0) await git(run, store, "config", "core.fsync", "all");
  if ((await git(run, store, "config", "user.email")).code !== 0) {
    await git(run, store, "config", "user.name", "Datanotes");
    await git(run, store, "config", "user.email", "datanotes@localhost");
  }
  await setSshCommand(store, ssh, run);
  if (remote !== null) {
    const current = await git(run, store, "remote", "get-url", "origin");
    if (current.code !== 0) {
      const add = await git(run, store, "remote", "add", "origin", remote);
      if (add.code !== 0) throw fail("remote add", add);
    } else if (current.stdout.trim() !== remote) {
      const set = await git(run, store, "remote", "set-url", "origin", remote);
      if (set.code !== 0) throw fail("remote set-url", set);
    }
  }
}

/** The default cadence: every 60 s. */
export const DEFAULT_EVERY_MS = 60_000;

/** The shortest interval between two commits, in seconds. */
export const MIN_EVERY_S = 10;

/**
 * How long the engine must have been idle before a commit. Agents and scripts send operations in
 * bursts, with gaps well under a second; 3 s lets a burst end, and lets the change feed and the
 * tokens' last use (written right after an operation, outside the write lock) land, while keeping
 * the commit close to its tick.
 */
export const QUIET_MS = 3_000;

/** Busy ticks in a row after which the backup takes the lock at the next gap between two operations. */
export const MAX_BUSY_TICKS = 5;

/** Whole seconds of at least {@link MIN_EVERY_S}, as the setting, the flags and the CLI take them; null otherwise. */
export function parseEvery(raw: unknown): number | null {
  const n = typeof raw === "number" ? raw : typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw) : NaN;
  return Number.isInteger(n) && n >= MIN_EVERY_S ? n : null;
}

/** The engine as the backup sees it: whether it is writing, and its write lock. */
export interface BackupEngine {
  /** Whether an operation runs or waits for the write lock, and when the lock was last released (ms since the epoch). */
  activity(): { busy: boolean; lastEnd: number };
  /** Run `fn` holding the engine's write lock: operations that arrive meanwhile wait. */
  exclusive<T>(fn: () => Promise<T>): Promise<T>;
}

export interface StoreBackupOptions {
  /** The store folder. */
  store: string;
  /** The database's id: written in every commit (`Database-Id:`), checked by a restore. */
  databaseId: string;
  /** The remote to push to; null keeps the repository's `origin` (none: commits only). */
  remote?: string | null;
  /** Milliseconds between two ticks (default 60 s). */
  every?: number;
  /** The running engine; none (`datanotes store backup`, the engine stopped): commits at once. */
  engine?: BackupEngine;
  /** How long the engine must have been idle before a commit (default {@link QUIET_MS}). */
  quietMs?: number;
  /** The longest wait between two attempts of a failing push. */
  maxBackoffMs?: number;
  /** How long `stop()` waits for the last commit and push before it kills git (default {@link STOP_TIMEOUT_MS}). */
  stopTimeoutMs?: number;
  /** The largest file pushed (default {@link MAX_FILE_BYTES}). */
  maxFileBytes?: number;
  /** The vault: the store's repository takes the `core.sshCommand` of the vault's repository when it has none. */
  vault?: string;
  /** The SSH command saved as the store's `core.sshCommand` (`datanotes store backup --ssh-command`). */
  sshCommand?: string;
  /** The time limit of the git commands that stay local (`add`, `commit`…), default 60 s; pushes keep theirs. */
  localTimeoutMs?: number;
  /** The store files the engine changed (none: `git status` and `git add -A` look at every file). */
  changes?: StoreChanges;
  run?: GitRunner;
  log?(level: "INFO" | "WARN" | "ERROR", message: string, attributes?: Record<string, unknown>): void;
}

/** The store files the engine changed since it was last asked: what a commit has to stage. */
export interface StoreChanges {
  /** Whether a file changed since the last {@link take}. */
  pending(): boolean;
  /** The files changed since the last call (store-relative paths), and forget them; null when too many to list. */
  take(): string[] | null;
}

/** How many changed files are listed before {@link StoreChanges.take} says "too many" (null). */
const CHANGES_LISTED = 2000;

/** The store files the engine of `app` changes from now on (store.ts tells of each one). */
export function followStoreChanges(app: App): StoreChanges & { dispose(): void } {
  let files = new Set<string>();
  let overflow = false;
  const dispose = onStoreChange(app, (p) => {
    if (overflow) return;
    files.add(storeKey(p));
    if (files.size > CHANGES_LISTED) {
      overflow = true;
      files = new Set();
    }
  });
  return {
    pending: () => overflow || files.size > 0,
    take: () => {
      const out = overflow ? null : [...files];
      files = new Set();
      overflow = false;
      return out;
    },
    dispose,
  };
}

/** The tracked folders (and files) holding `paths`, as `git add` takes them (the others are not backed up). */
function trackedPathspecs(paths: readonly string[]): string[] {
  const out = new Set<string>();
  for (const p of paths) {
    const t = BACKUP_TRACKED.find((x) => (x.endsWith("/") ? p.startsWith(x) : p === x));
    if (!t) continue; // not backed up (settings, logs, the change of a file it ignores)
    // the file's folder: a file written and removed again before the commit is no path git knows
    const folder = p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : p;
    out.add(folder);
  }
  return [...out].sort();
}

export interface StoreBackupStatus {
  enabled: boolean;
  /** The seconds between two ticks. */
  every: number;
  /** The remote, without credentials; null when the repository has none (commits only). */
  remote: string | null;
  lastCommit?: string;
  lastCommitAt?: string;
  lastPush?: string;
  /** Operations applied since the last commit. */
  pendingOperations: number;
  /** Commits not pushed yet. */
  pendingCommits: number;
  /** When the repository was last found damaged and started again, in this run. */
  lastRepairAt?: string;
  /** The last failure (a push refused, git missing…), until what failed works again. */
  lastError?: string;
  /** When a failing push is tried again. */
  nextRetry?: string;
  /** How to fix what `lastError` says, when only a person can (a file too large to push). */
  hint?: string;
  /** Where to read more about it. */
  docs?: string;
}

interface Operation {
  summary: string;
  actor?: string;
}

/** What a failure stops: its error stays in the status until that step works again. */
type Step = "commit" | "push";

/** How often a wait for the engine to be idle looks again, ms. */
const IDLE_POLL_MS = 250;

export class StoreBackup {
  readonly status: StoreBackupStatus;
  private readonly run: GitRunner;
  private ops: Operation[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private chain: Promise<void> = Promise.resolve();
  private failures = 0;
  private retryAt = 0;
  private hasRemote = false;
  /** Ticks in a row that found changes but a busy engine. */
  private busyTicks = 0;
  /** The tick running, if any: ticks never overlap. */
  private ticking: Promise<void> | null = null;
  private stopping = false;
  /** Aborted when a stop runs out of time: the git still running is killed. */
  private readonly abort = new AbortController();
  /** A commit since the last housekeeping of the repository (`git gc --auto`). */
  private committed = false;
  /** What fails now, and how to fix it when a person must. */
  private readonly failing = new Map<Step, { error: string; guidance: Guidance | null }>();
  /** A run before left empty files in the repository: it is checked before anything is added to it. */
  private suspect = false;
  /** When the repository was last checked (ms). */
  private checkedAt = -Infinity;
  /** What is damaged in a repository that could not be started again: nothing is added to it meanwhile. */
  private broken: string | null = null;
  /** The first commit of a repository started again takes longer than a commit of what changed. */
  private patient = false;
  /** Wakes a wait for the engine to be idle (stop). */
  private wake: (() => void) | null = null;
  /** How long the last commit held the engine's write lock, ms. */
  lastLockMs = 0;

  constructor(private readonly o: StoreBackupOptions) {
    this.run = o.run ?? runGit;
    this.status = { enabled: false, every: Math.round(this.tickMs / 1000), remote: null, pendingOperations: 0, pendingCommits: 0 };
  }

  private get maxFileBytes(): number {
    return this.o.maxFileBytes ?? MAX_FILE_BYTES;
  }

  /** The timer's period. */
  private get tickMs(): number {
    return this.o.every ?? DEFAULT_EVERY_MS;
  }

  private log(level: "INFO" | "WARN" | "ERROR", message: string, attributes: Record<string, unknown> = {}): void {
    this.o.log?.(level, message, attributes);
  }

  private git(...args: string[]) {
    const limit = this.patient ? NETWORK_TIMEOUT_MS : this.o.localTimeoutMs;
    const local = limit !== undefined && !isNetworkGit(args) ? { timeoutMs: limit } : {};
    return this.run(args, this.o.store, { signal: this.abort.signal, ...local });
  }

  /** {@link git}, for a step the backup cannot go on without: a failure is thrown, naming the command. */
  private async must(what: string, ...args: string[]): Promise<string> {
    const r = await this.git(...args);
    if (r.code !== 0) throw new Error(`git ${what}: ${r.stderr.trim() || r.stdout.trim() || `exit code ${r.code}`}`);
    return r.stdout;
  }

  /** One git step after another: commits and pushes never overlap. */
  private serial(step: Step, fn: () => Promise<void>): Promise<void> {
    const next = this.chain.then(fn).catch((e: unknown) => {
      const error = redactText(messageOf(e));
      this.setError(step, error, guidanceOf(e));
      this.log("WARN", "datanotes store backup failed", { error });
    });
    this.chain = next;
    return next;
  }

  private setError(step: Step, error: string, guidance: Guidance | null = null): void {
    this.failing.set(step, { error, guidance });
    this.showErrors();
  }

  private clearError(step: Step): void {
    this.failing.delete(step);
    this.showErrors();
  }

  /** The status says what fails, a commit first: without it there is nothing to push. */
  private showErrors(): void {
    delete this.status.lastError;
    delete this.status.hint;
    delete this.status.docs;
    const now = this.failing.get("commit") ?? this.failing.get("push");
    if (now) Object.assign(this.status, { lastError: now.error }, now.guidance);
  }

  /** Prepare the repository, commit and push what is there at once, and start the timer; false when git fails. */
  async start(): Promise<boolean> {
    if (!(await this.prepare())) return false;
    this.status.enabled = true;
    this.timer = setInterval(() => void this.tick(), this.tickMs);
    this.log("INFO", "datanotes store backup started", { store: this.o.store, remote: this.status.remote, every: this.status.every });
    // what an earlier run left uncommitted (a forced stop): committed at once, pushed in the
    // background, so a slow remote never delays the engine's start
    void this.sync(false);
    return true;
  }

  /**
   * One commit and push, then done: the first backup of `datanotes store backup`, with no engine.
   * No stop deadline: the first commit of a large store (thousands of files, hundreds of MB) and
   * its push take what they need, within git's time limits ({@link StoreBackupOptions.localTimeoutMs},
   * 10 min for the push). `progress` says what runs. A failure leaves no git lock behind. Returns
   * false when the repository could not be prepared or git failed (the status says why).
   */
  async once(progress: (message: string) => void = () => undefined): Promise<boolean> {
    if (!(await this.prepare())) return false;
    this.status.enabled = true;
    try {
      const st = await this.git("--no-optional-locks", "status", "--porcelain", "--untracked-files=all");
      const files = st.code === 0 ? st.stdout.split("\n").filter(Boolean).length : 0;
      if (files > 0) progress(`committing ${files} file${files === 1 ? "" : "s"} of the store`);
      await this.commit();
      if (this.hasRemote && !this.status.lastError) {
        const n = this.status.pendingCommits;
        if (n > 0) progress(`pushing ${n} commit${n === 1 ? "" : "s"} to ${this.status.remote!}`);
        await this.push(true);
      }
    } finally {
      this.status.enabled = false;
    }
    if (this.status.lastError) await this.clearLocksAfterFailure();
    return !this.status.lastError;
  }

  /**
   * After a git that failed or was killed (a time limit): its lock files go, so the next git works.
   * A killed git may hold them a moment longer (Windows), so a few tries.
   */
  private async clearLocksAfterFailure(): Promise<void> {
    const until = Date.now() + 5_000;
    while (this.removeStaleLocks() && Date.now() < until) await new Promise((r) => setTimeout(r, 200));
  }

  /** The repository ready to back up, the remote and the last commit known; false (the status says why) otherwise. */
  private async prepare(): Promise<boolean> {
    if (!this.o.databaseId.trim()) {
      // every commit names the database (Database-Id), and a restore checks it
      this.setError(
        "commit",
        "the database has no id: a store backup could not be matched to it",
        guide("Start the engine once on the vault (datanotes serve --vault <folder>): it writes the id in metastore.yaml. Then turn the backup on.", "storeBackup"),
      );
      this.log("WARN", "datanotes store backup could not start", { store: this.o.store, error: this.status.lastError });
      return false;
    }
    this.removeStaleLocks();
    const empty = await this.removeEmptyObjects();
    if (empty > 0) {
      this.suspect = true;
      this.log("WARN", "datanotes store backup removed empty files a power loss left in its repository", { store: this.o.store, files: empty });
    }
    try {
      await this.prepareRepo();
    } catch (e) {
      this.setError("commit", redactText(messageOf(e)));
      this.log("WARN", "datanotes store backup could not start", { store: this.o.store, error: this.status.lastError });
      return false;
    }
    // the last commit of an earlier run, until this one commits (none in a new repository)
    const head = await this.git("rev-parse", "--short", "--verify", "-q", "HEAD");
    if (head.code === 0 && head.stdout.trim()) this.status.lastCommit = head.stdout.trim();
    return true;
  }

  /** The repository made or completed ({@link prepareStoreRepo}), and its remote known. */
  private async prepareRepo(): Promise<void> {
    await prepareStoreRepo(this.o.store, this.o.remote ?? null, this.run, {
      ...(this.o.vault ? { vault: this.o.vault } : {}),
      ...(this.o.sshCommand ? { sshCommand: this.o.sshCommand } : {}),
    });
    const url = await this.git("remote", "get-url", "origin");
    this.hasRemote = url.code === 0 && url.stdout.trim() !== "";
    this.status.remote = this.hasRemote ? redactRemote(url.stdout.trim()) : null;
  }

  /**
   * Remove the loose objects a power loss left empty; returns how many there were. Git takes an
   * empty file for the object it is named after: it never writes that content again, and every
   * commit that holds it can never be pushed. With the file gone, `git add` writes the object again.
   */
  private async removeEmptyObjects(): Promise<number> {
    const objects = path.join(this.o.store, ".git", "objects");
    const list = (dir: string) => fsp.readdir(dir).catch(() => [] as string[]);
    const folders = (await list(objects)).filter((d) => /^[0-9a-f]{2}$/.test(d));
    let removed = 0;
    await eachLimit(folders, 8, async (folder) => {
      for (const name of await list(path.join(objects, folder))) {
        const file = path.join(objects, folder, name);
        const stat = await fsp.stat(file).catch(() => null);
        if (!stat?.isFile() || stat.size > 0) continue;
        await fsp.rm(file, { force: true });
        removed++;
      }
    });
    return removed;
  }

  /**
   * What `git fsck` finds broken in the repository: a loose object (those a power loss can take),
   * the branch or the index; null when it is sound, or when git could not tell (it refuses the
   * folder, it was killed).
   */
  private async damage(): Promise<string | null> {
    if ((await this.git("rev-parse", "--git-dir")).code !== 0) return null;
    const r = await this.run(["fsck", "--no-full", "--no-dangling", "--no-progress"], this.o.store, { signal: this.abort.signal, timeoutMs: NETWORK_TIMEOUT_MS });
    // 128: git stopped at a broken object; else a sum of what it found (1 alone: an object nothing refers to)
    const broken = r.code === 128 || (r.code > 1 && r.code < 64);
    return broken ? r.stderr.trim().split("\n")[0]! || r.stdout.trim().split("\n")[0]! || `git fsck: exit code ${r.code}` : null;
  }

  /**
   * After a git step that failed: whether the repository was damaged, and is started again now.
   * False when it is sound, and when it was checked in the last hour (a failure that lasts).
   */
  private async healed(): Promise<boolean> {
    if (this.stopping || Date.now() - this.checkedAt < CHECK_EVERY_MS) return false;
    this.checkedAt = Date.now();
    this.broken = await this.damage();
    if (this.broken === null) return false;
    await this.startAgain(this.broken);
    return true;
  }

  /** The error of a damaged repository that is not started again now. */
  private stillBroken(damage: string): GuidedError {
    return new GuidedError(
      `the backup's repository is damaged: ${damage}`,
      guide(
        "The backup starts a damaged repository again by itself, at most once a day. Damaged again that soon, check the disk and its free space. To start it again now, stop the engine, rename the .git folder of the store (datanotes store path shows the store), and start the engine.",
        "storeBackupDamaged",
      ),
    );
  }

  /**
   * Start the repository again: the damaged one is set aside in the store, and a new one with its
   * configuration (the remote, the SSH command, what a person set) commits the store as it is now.
   * The next push joins it to the remote's history ({@link join}).
   */
  private async startAgain(damage: string): Promise<void> {
    const { store } = this.o;
    const now = new Date();
    const last = setAside(store)[0];
    if (last !== undefined && now.getTime() - last < START_AGAIN_MS) throw this.stillBroken(damage);
    const dotGit = path.join(store, ".git");
    const aside = `.git-damaged-${now.toISOString().replace(/[:.]/g, "-")}`;
    retrying(() => fs.renameSync(dotGit, path.join(store, aside)));
    this.broken = null;
    const config = path.join(store, aside, "config");
    fs.mkdirSync(dotGit);
    // a configuration the same power loss broke is left: the settings name the remote
    if (fs.existsSync(config) && (await this.git("config", "--file", config, "--list")).code === 0) fs.copyFileSync(config, path.join(dotGit, "config"));
    await this.prepareRepo();
    this.status.lastRepairAt = now.toISOString();
    this.log("WARN", "datanotes store backup found its repository damaged and started it again", { store, damage, kept: aside });
    this.patient = true;
    try {
      await this.commitOnce();
    } finally {
      this.patient = false;
    }
  }

  /**
   * The lock files a git killed in the middle of a command leaves (a stop by force, a time limit):
   * with them, every later `git add` and `git commit` fails. Safe to remove at start: the engine's
   * lock (engine.lock) lets one engine at a time use the store, and `datanotes store backup` runs
   * only while none does.
   */
  private removeStaleLocks(): boolean {
    let left = false;
    for (const rel of STALE_LOCKS) {
      const file = path.join(this.o.store, ".git", ...rel.split("/"));
      try {
        if (!fs.statSync(file).isFile()) continue;
      } catch {
        continue; // not there
      }
      try {
        fs.rmSync(file, { force: true });
        this.log("WARN", "datanotes store backup removed a git lock left by a stopped git", { store: this.o.store, file: `.git/${rel}` });
      } catch {
        left = true; // still held (Windows): a later try removes it
      }
    }
    return left;
  }

  /** An engine operation was applied: remembered for the next commit's message. */
  noteOperation(op: Operation): void {
    this.ops.push(op);
    this.status.pendingOperations = this.ops.length;
  }

  /**
   * Whether the tracked files changed since the last commit (a git that fails says yes: the commit
   * reports it). With the engine's changes, a tick where it wrote nothing asks git nothing (the
   * first one asks: what an earlier run left).
   */
  private async changed(): Promise<boolean> {
    if (this.o.changes && this.lookedOnce && !this.o.changes.pending() && !this.status.lastError) return false;
    this.lookedOnce = true;
    // --no-optional-locks: a read that never takes the index lock
    const st = await this.git("--no-optional-locks", "status", "--porcelain");
    return st.code !== 0 || st.stdout.trim() !== "";
  }

  /** Whether `git status` ran, or a commit staged every file, in this run (what a run before left is found by it). */
  private lookedOnce = false;

  /**
   * Resolves true once the engine is idle (no operation running or waiting, none for `quietMs`),
   * false when `deadline` comes first or the backup stops.
   */
  private async waitIdle(deadline: number): Promise<boolean> {
    const engine = this.o.engine;
    if (!engine) return true;
    const quiet = this.o.quietMs ?? QUIET_MS;
    for (;;) {
      if (this.stopping) return false;
      const now = Date.now();
      const a = engine.activity();
      const left = a.busy ? IDLE_POLL_MS : a.lastEnd + quiet - now;
      if (!a.busy && left <= 0) return true;
      if (now >= deadline) return false;
      await new Promise<void>((resolve) => {
        const t = setTimeout(
          () => {
            this.wake = null;
            resolve();
          },
          Math.max(1, Math.min(left, IDLE_POLL_MS, deadline - now)),
        );
        this.wake = () => {
          clearTimeout(t);
          this.wake = null;
          resolve();
        };
      });
    }
  }

  /**
   * What the timer runs: nothing when nothing changed (a failed push may be retried); otherwise a
   * commit once the engine is idle, then a push. A busy engine waits for the next tick, at most
   * {@link MAX_BUSY_TICKS} ticks in a row.
   */
  tick(): Promise<void> {
    if (this.ticking) return this.ticking;
    if (!this.status.enabled || this.stopping) return Promise.resolve();
    const work = (async () => {
      const noted = this.ops.length;
      if (!(await this.changed())) {
        // operations that changed no tracked file (a dry run): nothing to list
        this.ops.splice(0, noted);
        this.status.pendingOperations = this.ops.length;
        this.busyTicks = 0;
        await this.push(false);
        return;
      }
      if (this.busyTicks < MAX_BUSY_TICKS && !(await this.waitIdle(Date.now() + this.tickMs / 2))) {
        if (this.stopping) return;
        this.busyTicks++;
        this.log("INFO", "datanotes store backup waits: the engine is busy", { busy_ticks: this.busyTicks });
        return;
      }
      await this.sync(false);
    })().finally(() => {
      this.ticking = null;
    });
    this.ticking = work;
    return work;
  }

  private message(files: number, ops: readonly Operation[]): string {
    const head = ops.length ? `store backup: ${ops.length} operation${ops.length === 1 ? "" : "s"}, ${files} file${files === 1 ? "" : "s"}` : `store backup: ${files} file${files === 1 ? "" : "s"} changed`;
    const lines = ops.slice(0, 50).map((o) => `- ${o.summary}${o.actor ? ` (${o.actor})` : ""}`);
    if (ops.length > 50) lines.push(`- … and ${ops.length - 50} more`);
    const body = lines.length ? lines : ["Changes outside operations: hand edits, the change feed, tokens."];
    return [head, "", ...body, "", ...this.trailers()].join("\n");
  }

  /** The last lines of every commit's message: a restore reads the database's id in them. */
  private trailers(): string[] {
    return [`${DATABASE_ID_TRAILER}: ${this.o.databaseId}`, "Backed-up-by: datanotes"];
  }

  /**
   * Commit what changed in the tracked files (nothing when nothing changed), holding the engine's
   * write lock for `git add` and `git commit` only: the commit is a snapshot between two operations.
   * A first `git add` outside the lock hashes the new files, so the one under it has little left
   * to do, and no automatic `git gc` runs under the lock ({@link NO_AUTO_GC}). A damaged repository
   * is started again first ({@link startAgain}).
   */
  commit(): Promise<void> {
    return this.serial("commit", async () => {
      if (this.suspect || this.broken !== null) {
        this.suspect = false;
        await this.healed();
        if (this.broken !== null) throw this.stillBroken(this.broken);
      }
      try {
        await this.commitOnce();
      } catch (e) {
        // a repository started again holds the commit already
        if (!(await this.healed())) throw e;
      }
      this.clearError("commit");
    });
  }

  private async commitOnce(): Promise<void> {
    // a start cut short (git init failed: a full disk) left no repository
    if (!isRepo(path.join(this.o.store, ".git"))) await this.prepareRepo();
    const engine = this.o.engine;
    let ops: Operation[] = [];
    // outside the lock: what it stages, the add under the lock brings up to date (only what the
    // engine changed from here on, when it says)
    this.o.changes?.take();
    const first = await this.git(...NO_AUTO_GC, "add", "-A");
    const snapshot = async (): Promise<number> => {
      const started = performance.now();
      // the operations this commit covers: every one noted so far is written, as the lock says
      ops = this.ops;
      this.ops = [];
      let succeeded = false;
      try {
        // the folders of the files the engine changed since the first add; every file when it
        // cannot say, or when the first add failed (a file the engine removed while it ran)
        const changed = this.o.changes?.take();
        const specs = first.code !== 0 || changed === undefined || changed === null ? null : trackedPathspecs(changed);
        let add = specs === null ? await this.git(...NO_AUTO_GC, "add", "-A") : specs.length === 0 ? null : await this.git(...NO_AUTO_GC, "add", "-A", "--", ...specs);
        // a folder gone meanwhile (a table's log renamed): every file
        if (add && add.code !== 0 && specs !== null) add = await this.git(...NO_AUTO_GC, "add", "-A");
        if (add && add.code !== 0) throw new Error(`git add: ${add.stderr.trim()}`);
        const staged = await this.must("diff", "diff", "--cached", "--name-only");
        const n = staged.split("\n").filter(Boolean).length;
        if (n > 0) await this.must("commit", ...NO_AUTO_GC, "commit", "-q", "-m", this.message(n, ops));
        succeeded = true;
        // every file is staged now: the next ticks ask git only once the engine writes again
        this.lookedOnce = true;
        return n;
      } finally {
        // a failed add or commit leaves its operations to the next commit
        if (!succeeded) this.ops = [...ops, ...this.ops];
        this.lastLockMs = performance.now() - started;
        this.status.pendingOperations = this.ops.length;
      }
    };
    const files = engine ? await engine.exclusive(snapshot) : await snapshot();
    this.busyTicks = 0;
    if (files > 0) {
      this.committed = true;
      const head = await this.git("rev-parse", "--short", "HEAD");
      this.status.lastCommit = head.stdout.trim();
      this.status.lastCommitAt = new Date().toISOString();
      this.log("INFO", "datanotes store backup committed", { commit: this.status.lastCommit, files, operations: ops.length, lock_ms: Math.round(this.lastLockMs) });
    }
    await this.countPending();
  }

  private async countPending(): Promise<void> {
    // no commit yet: nothing to push
    const head = await this.git("rev-parse", "-q", "--verify", "HEAD");
    if (head.code !== 0 || !this.hasRemote) {
      this.status.pendingCommits = 0;
      return;
    }
    this.status.pendingCommits = Number((await this.must("rev-list", "rev-list", "--count", "HEAD", "--not", "--remotes=origin")).trim()) || 0;
  }

  /**
   * A file of the commits to push over {@link MAX_FILE_BYTES}, or null. GitHub refuses a push with
   * a file over 100 MB, every time: retrying would never end. `named`: `path` is a file of the
   * store, not the id of an object git could not name.
   */
  private async oversized(): Promise<{ path: string; bytes: number; named: boolean } | null> {
    const range = ["HEAD", "--not", "--remotes=origin"];
    const omitted = await this.git("rev-list", "--objects", `--filter=blob:limit=${this.maxFileBytes + 1}`, "--filter-print-omitted", ...range);
    const big = omitted.code === 0 ? omitted.stdout.split("\n").find((l) => l.startsWith("~")) : undefined;
    if (!big) return null;
    const oid = big.slice(1).trim();
    const all = await this.git("rev-list", "--objects", ...range);
    const line = all.stdout.split("\n").find((l) => l.startsWith(`${oid} `));
    const size = await this.git("cat-file", "-s", oid);
    return { path: line ? line.slice(oid.length + 1).trim() : oid, bytes: Number(size.stdout.trim()) || 0, named: line !== undefined };
  }

  /** Push the commits the remote lacks. `force`: even while a failing push waits for its retry. */
  push(force = false): Promise<void> {
    return this.serial("push", async () => {
      if (!this.hasRemote) return;
      if (!force && Date.now() < this.retryAt) return;
      try {
        await this.pushOnce();
      } catch (e) {
        if (!(await this.healed())) throw e;
        await this.pushOnce();
      }
    });
  }

  private async pushOnce(): Promise<void> {
    await this.countPending();
    if (this.status.pendingCommits === 0) {
      this.pushWorks();
      return;
    }
    let big = await this.oversized();
    if (big?.named && (await this.leaveOut(big.path))) big = await this.oversized();
    if (big) {
      const was = this.failing.get("push")?.error;
      const error = `git push refused: ${big.path} is ${(big.bytes / 1024 / 1024).toFixed(1)} MB, over the ${this.maxFileBytes / 1024 / 1024} MB a file of the store backup can have (GitHub refuses files over 100 MB)`;
      this.setError("push", error, guide("Make the file smaller (vacuum_table removes a table's old history), or remove it if the engine did not write it. The next commit is then pushed without it.", "storeBackupFileSize"));
      delete this.status.nextRetry;
      if (was !== error) this.log("ERROR", "datanotes store backup cannot push a file over the size limit", { file: big.path, bytes: big.bytes });
      return;
    }
    const send = () => this.git("push", "-q", "origin", `HEAD:refs/heads/${BRANCH}`);
    let push = await send();
    if (push.code !== 0 && (await this.join())) push = await send();
    // the network, or an object of this repository: started again, it pushes once more
    if (push.code !== 0 && (await this.healed())) return this.pushOnce();
    if (push.code !== 0) {
      this.failures++;
      const delay = Math.min(this.tickMs * 2 ** (this.failures - 1), this.o.maxBackoffMs ?? 30 * 60_000);
      this.retryAt = Date.now() + delay;
      const error = `git push: ${redactText(push.stderr.trim() || push.stdout.trim())}`;
      this.setError("push", error);
      this.status.nextRetry = new Date(this.retryAt).toISOString();
      this.log("WARN", "datanotes store backup could not push (retried with backoff)", { error, failures: this.failures, retry_in_ms: delay });
      return;
    }
    // the remote-tracking ref follows, so the commits still to push count right
    await this.git("update-ref", `refs/remotes/origin/${BRANCH}`, "HEAD");
    this.pushWorks();
    this.status.lastPush = new Date().toISOString();
    this.log("INFO", "datanotes store backup pushed", { commits: this.status.pendingCommits });
    this.status.pendingCommits = 0;
  }

  /** The remote has every commit: no push fails any more. */
  private pushWorks(): void {
    this.failures = 0;
    this.retryAt = 0;
    delete this.status.nextRetry;
    this.clearError("push");
  }

  /**
   * A file over the size limit that the store no longer holds as large: only commits the remote
   * never got have it, and none of them can ever be pushed. One commit of the store as it is now
   * takes their place, after the last one pushed. False while the store still holds the file.
   */
  private async leaveOut(file: string): Promise<boolean> {
    const stat = await fsp.stat(path.join(this.o.store, file)).catch(() => null);
    if (stat && stat.size > this.maxFileBytes) return false;
    const pushed = `refs/remotes/origin/${BRANCH}`;
    const branch = `refs/heads/${BRANCH}`;
    // the index stays as it is: the commit holds every change since
    const after = (await this.git("merge-base", "--is-ancestor", pushed, "HEAD")).code === 0 ? [branch, pushed] : ["-d", branch];
    await this.must("update-ref", "update-ref", ...after);
    this.log("INFO", "datanotes store backup leaves out the commits with a file over the size limit", { file });
    await this.commitOnce();
    return true;
  }

  /**
   * After a push the remote refused: a repository started again ({@link startAgain}) has no commit
   * in common with the history the remote has. A commit with both as parents, and this store's
   * files, joins them. False when there is nothing to join, and the refusal has another reason:
   * this repository pushed before, or none of this store was ever set aside (the remote then
   * holds the history of another store, which a restore brings back and a push must not hide).
   */
  private async join(): Promise<boolean> {
    if (setAside(this.o.store).length === 0) return false;
    const theirs = `refs/remotes/origin/${BRANCH}`;
    if ((await this.git("merge-base", "HEAD", theirs)).code === 0) return false;
    // no such branch, or no answer: the push says why
    if ((await this.git(...NO_AUTO_GC, "fetch", "-q", "--no-tags", "origin", `+refs/heads/${BRANCH}:${theirs}`)).code !== 0) return false;
    const id = databaseIdOf(await this.must("log", "log", "-1", "--format=%B", theirs));
    if (id !== this.o.databaseId.toLowerCase()) {
      throw new GuidedError(
        id ? `the remote holds the store backup of another database, ${id}` : "the remote's last commit is not a store backup",
        guide("Turn the backup on with this database's own repository, or a new, empty one: datanotes store backup --remote <url>.", "storeBackup"),
      );
    }
    const message = ["store backup: joined to the remote's history", "", "The store's repository was damaged and started again.", "", ...this.trailers()].join("\n");
    const joined = (await this.must("commit-tree", "commit-tree", "HEAD^{tree}", "-p", theirs, "-p", "HEAD", "-m", message)).trim();
    await this.must("update-ref", "update-ref", `refs/heads/${BRANCH}`, joined);
    await this.countPending();
    this.log("INFO", "datanotes store backup joined its repository to the remote's history", { store: this.o.store });
    return true;
  }

  /**
   * The repository's housekeeping (`git gc --auto`: packs loose objects when there are many), after
   * the push and outside the engine's write lock: operations never wait for it. Not at stop.
   */
  housekeeping(): Promise<void> {
    return this.serial("commit", async () => {
      if (!this.committed || this.stopping) return;
      this.committed = false;
      const started = performance.now();
      const gc = await this.run(["-c", "gc.autoDetach=false", "-c", "maintenance.autoDetach=false", "gc", "--auto", "--quiet"], this.o.store, { signal: this.abort.signal, timeoutMs: NETWORK_TIMEOUT_MS });
      if (gc.code !== 0) {
        this.log("WARN", "datanotes store backup: git gc --auto failed", { error: redactText(gc.stderr.trim()).slice(0, 500) });
        // a broken object no commit and no push needed until now
        await this.healed();
      } else if (performance.now() - started > 1000) this.log("INFO", "datanotes store backup packed the repository", { ms: Math.round(performance.now() - started) });
    });
  }

  /** Commit at once (at the next gap between two operations), then push, then the housekeeping. `force`: push even while a failing push waits. */
  async sync(force = true): Promise<void> {
    await this.commit();
    await this.push(force);
    await this.housekeeping();
  }

  /** Resolves once the commits and pushes started so far are done (a push that follows a commit too). */
  async idle(): Promise<void> {
    let seen: Promise<void>;
    do {
      seen = this.chain;
      await seen;
    } while (seen !== this.chain);
  }

  /**
   * Stop the timer and any wait, then a last commit and push, within `stopTimeoutMs`
   * ({@link STOP_TIMEOUT_MS}): past it, git is killed and the next start commits and pushes what is
   * left. Never throws.
   */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.stopping = true;
    this.wake?.();
    const limit = this.o.stopTimeoutMs ?? STOP_TIMEOUT_MS;
    const last = (async () => {
      await this.ticking;
      if (this.status.enabled) await this.sync(true);
    })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = await Promise.race([last.then(() => false), new Promise<boolean>((r) => (timer = setTimeout(() => r(true), limit)))]);
    clearTimeout(timer);
    if (late) {
      this.abort.abort();
      this.log("WARN", "datanotes store backup stopped before its last push ended", { waited_ms: limit });
      // git killed answers at once; an engine lock still held is not waited for
      await Promise.race([last, new Promise((r) => setTimeout(r, 1000))]);
      this.setError("commit", `the last commit and push did not end within ${limit / 1000} s of the stop: git was stopped, and the next start makes them`);
    }
    this.status.enabled = false;
  }
}
