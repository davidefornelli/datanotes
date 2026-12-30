/**
 * The store backup (src/node/store-backup.ts) on a repository that a power loss damaged, with real
 * git in temp folders: git's newest files (a commit, its tree, a file, the branch, the index, HEAD)
 * left empty or full of zeros. Every failure shows in the status; a damaged repository is set aside
 * and started again, joined to the history the remote has; a sound one never is. The store's own
 * files are the same at the end of every test.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { gitSubcommand, KILLED_CODE, runGit, type GitRunner } from "../src/node/git-sync";
import { startService } from "../src/node/service";
import { databaseIdOf, prepareStoreRepo, StoreBackup, type StoreBackupOptions } from "../src/node/store-backup";
import { collectStatus, formatStatus } from "../src/node/status";

const ID = "01a1b2c3-0000-7000-8000-0000000000d1";
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const tmp = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `store-repair-${name}-`));

function write(root: string, rel: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
}

function bare(): string {
  const dir = path.join(tmp("remote"), "store.git");
  git(path.dirname(dir), "init", "-q", "--bare", "-b", "main", dir);
  return dir;
}

interface Kit {
  store: string;
  remote: string;
  logs: [string, string, Record<string, unknown>][];
  open(more?: Partial<StoreBackupOptions>): StoreBackup;
}

/** A store of a few files and its backup: `commits` commits made and pushed, one more line of the journal each. */
async function backedUp(commits = 3, remote: string | null = bare()): Promise<Kit> {
  const store = tmp("store");
  const logs: Kit["logs"] = [];
  const open: Kit["open"] = (more = {}) =>
    new StoreBackup({ store, databaseId: ID, ...(remote === null ? {} : { remote }), every: 3_600_000, log: (l, m, a) => void logs.push([l, m, a ?? {}]), ...more });
  write(store, "blobs/one.txt", "a long text\n");
  write(store, "settings.json", '{"httpServerToken":"secret"}');
  const b = open();
  for (let i = 1; i <= commits; i++) {
    write(store, "journal/2026-10.jsonl", "{}\n".repeat(i));
    expect(await b.once(), b.status.lastError).toBe(true);
  }
  logs.length = 0;
  return { store, remote: remote ?? "", logs, open };
}

/** Where the store's repository keeps an object. */
function objectFile(store: string, rev: string): string {
  const id = git(store, "rev-parse", rev);
  return path.join(store, ".git", "objects", id.slice(0, 2), id.slice(2));
}

/** What a power loss leaves of a file git had just written: nothing, or zeros. */
function lose(file: string, zeros = false): void {
  const { size } = fs.statSync(file);
  fs.chmodSync(file, 0o644);
  fs.writeFileSync(file, zeros ? Buffer.alloc(size) : "");
}

/** The last commit, its tree and the journal's file, empty as a crash leaves them. */
function loseLastCommit(store: string): void {
  for (const file of ["HEAD", "HEAD^{tree}", "HEAD:journal/2026-10.jsonl"].map((rev) => objectFile(store, rev))) lose(file);
}

const asides = (store: string) => fs.readdirSync(store).filter((f) => f.startsWith(".git-damaged-"));
const objects = (store: string) => (fs.readdirSync(path.join(store, ".git", "objects"), { recursive: true }) as string[]).length;
const messages = (k: Kit) => k.logs.map(([, m]) => m);

/** The backup works again: the remote's last commit is the store as it is, and the status shows no error. */
function expectWhole(k: Kit, b: StoreBackup): void {
  expect(b.status.lastError).toBeUndefined();
  expect(b.status.pendingCommits).toBe(0);
  expect(git(k.store, "rev-parse", "HEAD")).toBe(git(k.remote, "rev-parse", "main"));
  git(k.remote, "fsck", "--full", "--no-dangling");
  git(k.store, "fsck", "--full", "--no-dangling");
  const out = tmp("restored");
  git(out, "clone", "-q", k.remote, "clone");
  for (const rel of ["journal/2026-10.jsonl", "blobs/one.txt"]) expect(fs.readFileSync(path.join(out, "clone", rel), "utf8")).toBe(fs.readFileSync(path.join(k.store, rel), "utf8"));
  expect(git(k.remote, "ls-tree", "-r", "--name-only", "main")).not.toMatch(/settings|git-damaged/);
}

afterEach(() => {
  vi.useRealTimers();
});

describe("a power loss while git wrote", { timeout: 60_000 }, () => {
  it("git syncs all it writes in the store's repository, unless a person chose otherwise", async () => {
    const { store } = await backedUp(1);
    expect(git(store, "config", "core.fsync")).toBe("all");
    git(store, "config", "core.fsync", "committed");
    await prepareStoreRepo(store, null);
    expect(git(store, "config", "core.fsync")).toBe("committed");
  });

  it("the last commit left empty: the repository starts again and goes on with the remote's history", async () => {
    const k = await backedUp();
    git(k.store, "config", "http.proxy", "http://proxy.example"); // set by hand: kept
    const before = git(k.remote, "rev-list", "main").split("\n");
    loseLastCommit(k.store);
    write(k.store, "journal/2026-10.jsonl", "{}\n".repeat(9)); // the engine went on writing
    const b = k.open();
    expect(await b.start()).toBe(true);
    await b.idle();
    expectWhole(k, b);
    expect(k.logs.find(([, m]) => m === "datanotes store backup removed empty files a power loss left in its repository")).toMatchObject(["WARN", expect.anything(), { files: 3 }]);
    const again = k.logs.find(([, m]) => m === "datanotes store backup found its repository damaged and started it again")!;
    expect(again).toMatchObject(["WARN", expect.anything(), { kept: asides(k.store)[0] }]);
    expect(messages(k)).toContain("datanotes store backup joined its repository to the remote's history");
    expect(Date.now() - Date.parse(b.status.lastRepairAt!)).toBeLessThan(60_000);
    // every commit the remote had is still in its history, the lost one too
    const now = git(k.remote, "rev-list", "main").split("\n");
    for (const c of before) expect(now).toContain(c);
    expect(now).toHaveLength(before.length + 2);
    expect(databaseIdOf(git(k.remote, "log", "-1", "--format=%B", "main"))).toBe(ID);
    expect(git(k.store, "config", "http.proxy")).toBe("http://proxy.example");
    expect(git(k.store, "remote", "get-url", "origin")).toBe(k.remote);
    // and the backup goes on as before
    write(k.store, "journal/2026-10.jsonl", "{}\n".repeat(10));
    await b.sync();
    expectWhole(k, b);
    expect(asides(k.store)).toHaveLength(1);
    await b.stop();
  });

  it.each([
    ["the last commit", (s: string) => lose(objectFile(s, "HEAD"))],
    ["the commit before it", (s: string) => lose(objectFile(s, "HEAD~1"))],
    ["the branch", (s: string) => lose(path.join(s, ".git", "refs", "heads", "main"))],
    ["the index", (s: string) => lose(path.join(s, ".git", "index"))],
    ["the last tree, full of zeros", (s: string) => lose(objectFile(s, "HEAD^{tree}"), true)],
  ])("damage found by a git step that fails while the engine runs: %s", async (_what, damage) => {
    const k = await backedUp();
    const b = k.open();
    expect(await b.start()).toBe(true);
    await b.idle();
    // a commit not pushed yet, so git reads the ones before it
    git(k.store, "update-ref", "refs/remotes/origin/main", git(k.store, "rev-parse", "HEAD~2"));
    damage(k.store);
    write(k.store, "journal/2026-10.jsonl", "{}\n".repeat(8));
    await b.sync();
    expectWhole(k, b);
    expect(b.status.lastRepairAt).toBeDefined();
    expect(asides(k.store)).toHaveLength(1);
    await b.stop();
  });

  it("damage that only the push meets: a file of a commit, full of zeros", async () => {
    const k = await backedUp(2);
    const gone = path.join(path.dirname(k.remote), "away.git");
    fs.renameSync(k.remote, gone);
    const b = k.open();
    write(k.store, "blobs/two.txt", "another long text\n");
    await b.once();
    expect(b.status.lastError).toMatch(/^git push: /); // the remote is away; the repository was checked: sound
    expect(asides(k.store)).toEqual([]);
    fs.renameSync(gone, k.remote);
    lose(objectFile(k.store, "HEAD:blobs/two.txt"), true);
    const c = k.open();
    expect(await c.once(), c.status.lastError).toBe(true);
    expectWhole(k, c);
    expect(git(k.remote, "show", "main:blobs/two.txt")).toBe("another long text");
    expect(asides(k.store)).toHaveLength(1);
  });

  it("damage met when only a push is due: nothing changed in the store since the last commit", async () => {
    const k = await backedUp();
    const gone = path.join(path.dirname(k.remote), "away.git");
    fs.renameSync(k.remote, gone);
    const b = k.open();
    write(k.store, "journal/2026-10.jsonl", "{}\n".repeat(4));
    await b.start();
    await b.idle();
    expect(b.status.lastError).toMatch(/^git push: /); // the repository was checked then: sound
    git(k.store, "update-ref", "refs/remotes/origin/main", git(k.store, "rev-parse", "HEAD~3"));
    lose(objectFile(k.store, "HEAD~1"));
    fs.renameSync(gone, k.remote);
    // the next check is due an hour later
    vi.useFakeTimers({ now: Date.now() + 2 * 3600_000, toFake: ["Date"] });
    await b.tick();
    await b.idle();
    expectWhole(k, b);
    expect(asides(k.store)).toHaveLength(1);
    await b.stop();
  });

  it("damage that only git's housekeeping meets", async () => {
    const k = await backedUp();
    // every other commit is on the remote already: no commit and no push reads this one
    lose(objectFile(k.store, "HEAD~2:journal/2026-10.jsonl"), true);
    const failing: GitRunner = async (args, cwd, o) => (gitSubcommand(args) === "gc" ? { code: 128, stdout: "", stderr: "fatal: unable to read" } : runGit(args, cwd, o));
    const b = k.open({ run: failing });
    await b.start();
    await b.idle();
    write(k.store, "journal/2026-10.jsonl", "{}\n".repeat(7));
    await b.sync();
    expect(asides(k.store)).toHaveLength(1);
    await b.tick(); // the next look pushes what the new repository holds
    await b.idle();
    expectWhole(k, b);
    await b.stop();
  });

  it("an empty object of a file not committed yet: gone at start, so the file is stored whole", async () => {
    const k = await backedUp();
    write(k.store, "blobs/two.txt", "written just before the power loss\n");
    git(k.store, "add", "-A");
    lose(objectFile(k.store, ":blobs/two.txt"));
    git(k.store, "reset", "-q"); // the index git had synced does not have it
    const b = k.open();
    await b.start();
    await b.idle();
    expectWhole(k, b);
    expect(git(k.remote, "show", "main:blobs/two.txt")).toBe("written just before the power loss");
    expect(asides(k.store)).toEqual([]); // nothing else was damaged
    expect(b.status.lastRepairAt).toBeUndefined();
    await b.stop();
  });

  it("an empty HEAD is written again in place, and git never takes a repository above the store for it", async () => {
    const above = tmp("above");
    git(above, "init", "-q", "-b", "main");
    const k = await backedUp();
    const store = path.join(above, "store");
    fs.cpSync(k.store, store, { recursive: true });
    lose(path.join(store, ".git", "HEAD"));
    // what git alone does (the folder's name: Windows writes the same path in more than one way)
    expect(path.basename(git(store, "rev-parse", "--show-toplevel"))).toBe(path.basename(above));
    const b = new StoreBackup({ store, databaseId: ID, remote: k.remote, every: 3_600_000 });
    write(store, "journal/2026-10.jsonl", "{}\n".repeat(6));
    expect(await b.once(), b.status.lastError).toBe(true);
    expect(git(k.remote, "rev-list", "--count", "main")).toBe("4");
    expect(asides(store)).toEqual([]);
    expect(git(above, "status", "--porcelain")).toBe("?? store/"); // nothing added there, the settings least of all
    expect(() => git(above, "config", "--local", "--get", "core.longpaths")).toThrow();
  });

  it("a store whose .git is a file, a repository kept elsewhere, is left to git", async () => {
    const k = await backedUp(2);
    const elsewhere = path.join(tmp("gitdir"), "repo");
    git(k.store, "init", "-q", "--separate-git-dir", elsewhere);
    expect(fs.statSync(path.join(k.store, ".git")).isFile()).toBe(true);
    write(k.store, "journal/2026-10.jsonl", "{}\n".repeat(6));
    const b = k.open();
    expect(await b.once(), b.status.lastError).toBe(true);
    expectWhole(k, b);
    expect(git(k.remote, "rev-list", "--count", "main")).toBe("3");
  });

  it("commits only, without a remote: started again too", async () => {
    const k = await backedUp(3, null);
    loseLastCommit(k.store);
    const b = k.open();
    await b.start();
    await b.idle();
    expect(b.status).toMatchObject({ remote: null, pendingCommits: 0 });
    expect(b.status.lastError).toBeUndefined();
    expect(b.status.lastRepairAt).toBeDefined();
    expect(git(k.store, "rev-list", "--count", "HEAD")).toBe("1");
    expect(asides(k.store)).toHaveLength(1);
    await b.stop();
  });

  it.each([
    ["full of zeros", (config: string) => lose(config, true)],
    ["gone", (config: string) => fs.rmSync(config)],
  ])("its configuration too, %s: the settings name the remote", async (_what, damage) => {
    const k = await backedUp();
    loseLastCommit(k.store);
    damage(path.join(k.store, ".git", "config"));
    const b = k.open();
    expect(await b.once(), b.status.lastError).toBe(true);
    expectWhole(k, b);
    expect(git(k.store, "config", "core.longpaths")).toBe("true");
  });

  it("a configuration lost while the engine runs is not taken into the new repository", async () => {
    const k = await backedUp();
    const b = k.open();
    await b.start();
    await b.idle();
    lose(objectFile(k.store, "HEAD"));
    write(k.store, "journal/2026-10.jsonl", "{}\n".repeat(8));
    // what git config --list answers for a file it cannot read
    const c = k.open({ run: async (args, cwd, o) => (args.includes("--file") ? { code: 128, stdout: "", stderr: "fatal: bad config line 1" } : runGit(args, cwd, o)) });
    git(k.store, "config", "http.proxy", "http://proxy.example");
    expect(await c.once(), c.status.lastError).toBe(true);
    expectWhole(k, c);
    expect(() => git(k.store, "config", "--local", "http.proxy")).toThrow();
    await b.stop();
  });
});

describe("when the repository cannot start again, or must not", { timeout: 60_000 }, () => {
  it("the remote away: the store is committed meanwhile, and joined to its history once it answers", async () => {
    const k = await backedUp();
    const before = git(k.remote, "rev-list", "--count", "main");
    const gone = path.join(path.dirname(k.remote), "away.git");
    fs.renameSync(k.remote, gone);
    loseLastCommit(k.store);
    const b = k.open();
    await b.start();
    await b.idle();
    expect(b.status.lastError).toMatch(/^git push: /);
    expect(b.status).toMatchObject({ pendingCommits: 1, nextRetry: expect.any(String) });
    write(k.store, "journal/2026-10.jsonl", "{}\n".repeat(5));
    await b.commit();
    fs.renameSync(gone, k.remote);
    await b.sync();
    expectWhole(k, b);
    // the two commits made meanwhile, and the one that joins them
    expect(git(k.remote, "rev-list", "--count", "main")).toBe(String(Number(before) + 3));
    await b.stop();
  });

  it("damaged again the same day: an error with what to do, nothing added to it, and a new start a day later", async () => {
    const k = await backedUp();
    loseLastCommit(k.store);
    const b = k.open();
    await b.start();
    await b.idle();
    expectWhole(k, b);
    loseLastCommit(k.store);
    write(k.store, "journal/2026-10.jsonl", "{}\n".repeat(20));
    const c = k.open();
    await c.start();
    await c.idle();
    expect(c.status.lastError).toMatch(/^the backup's repository is damaged: .*[0-9a-f]{40}/);
    expect(c.status.hint).toMatch(/at most once a day.*rename the \.git folder/);
    expect(c.status.docs).toBe("https://datanotes.dev/guides/history/back-up.md#when-a-power-loss-damages-the-repository");
    const held = objects(k.store);
    for (let i = 0; i < 3; i++) {
      write(k.store, "journal/2026-10.jsonl", "{}\n".repeat(30 + i));
      await c.tick();
      await c.idle();
    }
    expect(objects(k.store)).toBe(held); // the store's files are not copied into it at every look
    expect(c.status.lastError).toMatch(/^the backup's repository is damaged/);
    expect(asides(k.store)).toHaveLength(1);
    vi.useFakeTimers({ now: Date.now() + 25 * 3600_000, toFake: ["Date"] });
    await c.sync();
    expect(asides(k.store)).toHaveLength(2);
    expectWhole(k, c);
    await c.stop();
  });

  it("a sound repository is never set aside: a hook that refuses the commit, until it accepts it", async () => {
    const k = await backedUp();
    const hook = path.join(k.store, ".git", "hooks", "pre-commit");
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(hook, "#!/bin/sh\necho refused by the hook >&2\nexit 1\n", { mode: 0o755 });
    let checks = 0;
    const b = k.open({ run: async (args, cwd, o) => (gitSubcommand(args) === "fsck" && checks++, runGit(args, cwd, o)) });
    write(k.store, "journal/2026-10.jsonl", "{}\n".repeat(4));
    await b.start();
    await b.idle();
    await b.sync();
    expect(b.status.lastError).toBe("git commit: refused by the hook");
    expect(b.status.hint).toBeUndefined();
    expect(checks).toBe(1); // at most once an hour, however often it fails
    fs.rmSync(hook);
    await b.sync();
    expectWhole(k, b);
    expect(asides(k.store)).toEqual([]);
    await b.stop();
  });

  it("a commit that fails stays an error when a push of the ones before it goes", async () => {
    const k = await backedUp(1);
    write(k.store, "journal/2026-10.jsonl", "{}\n{}\n");
    git(k.store, "add", "-A");
    git(k.store, "commit", "-qm", `by hand\n\nDatabase-Id: ${ID}`);
    write(k.store, "journal/2026-10.jsonl", "{}\n{}\n{}\n");
    const b = k.open({ run: async (args, cwd, o) => (gitSubcommand(args) === "diff" ? { code: 128, stdout: "", stderr: "" } : runGit(args, cwd, o)) });
    await b.start();
    await b.idle();
    expect(b.status.lastError).toBe("git diff: exit code 128");
    expect(b.status.lastPush).toBeDefined();
    expect(git(k.remote, "log", "-1", "--format=%s", "main")).toBe("by hand");
    await b.stop();
  });

  it("git that refuses the folder, or is killed while it checks, says nothing of damage", async () => {
    for (const answer of [
      (sub: string) => (sub === "rev-parse" ? { code: 128, stdout: "", stderr: "fatal: detected dubious ownership" } : null),
      (sub: string) => (sub === "fsck" ? { code: KILLED_CODE, stdout: "", stderr: "git fsck timed out after 600 s and was stopped" } : null),
      (sub: string) => (sub === "fsck" ? { code: 1, stdout: "", stderr: "error: an object nothing refers to" } : null),
    ]) {
      const k = await backedUp(1);
      write(k.store, "journal/2026-10.jsonl", "{}\n{}\n");
      const b = k.open({ run: async (args, cwd, o) => (gitSubcommand(args) === "diff" ? { code: 128, stdout: "", stderr: "fatal: no" } : (answer(gitSubcommand(args)) ?? runGit(args, cwd, o))) });
      await b.commit();
      expect(b.status.lastError).toBe("git diff: fatal: no");
      expect(asides(k.store)).toEqual([]);
    }
  });

  it("what fsck says on stdout, or nothing at all, still names the damage", async () => {
    for (const [r, damage] of [
      [{ code: 2, stdout: "missing blob 0123\n", stderr: "" }, "missing blob 0123"],
      [{ code: 8, stdout: "", stderr: "" }, "git fsck: exit code 8"],
    ] as const) {
      const k = await backedUp(1);
      write(k.store, "journal/2026-10.jsonl", "{}\n{}\n");
      let failed = false;
      const b = k.open({
        run: async (args, cwd, o) => {
          const sub = gitSubcommand(args);
          if (sub === "diff" && !failed) return (failed = true), { code: 128, stdout: "", stderr: "fatal: no" };
          return sub === "fsck" ? r : runGit(args, cwd, o);
        },
      });
      await b.once();
      expect(k.logs.find(([, m]) => m.includes("started it again"))![2]).toMatchObject({ damage });
      expectWhole(k, b);
    }
  });

  it("a start cut short after the damaged repository was set aside: the next commit ends it", async () => {
    const k = await backedUp();
    loseLastCommit(k.store);
    let full = true;
    const b = k.open({ run: async (args, cwd, o) => (gitSubcommand(args) === "init" && full ? { code: 128, stdout: "", stderr: "fatal: No space left on device" } : runGit(args, cwd, o)) });
    await b.start();
    await b.idle();
    expect(b.status.lastError).toBe("git init: fatal: No space left on device");
    expect(asides(k.store)).toHaveLength(1);
    full = false;
    await b.sync();
    expectWhole(k, b);
    await b.stop();
  });

  it("the files' own git add fails outside the lock: under it, every file is staged", async () => {
    const k = await backedUp();
    write(k.store, "journal/2026-10.jsonl", "{}\n".repeat(5));
    let adds = 0;
    const b = k.open({
      changes: { pending: () => true, take: () => [] },
      run: async (args, cwd, o) => (gitSubcommand(args) === "add" && adds++ === 0 ? { code: 128, stdout: "", stderr: "fatal: adding files failed" } : runGit(args, cwd, o)),
    });
    expect(await b.once(), b.status.lastError).toBe(true);
    expect(adds).toBe(2);
    expectWhole(k, b);
  });
});

describe("joining the remote's history", { timeout: 60_000 }, () => {
  /** The store with its repository started again, and a remote that holds something else. */
  async function other(message: string): Promise<{ k: Kit; b: StoreBackup }> {
    const k = await backedUp();
    const elsewhere = tmp("other");
    git(elsewhere, "init", "-q", "-b", "main");
    write(elsewhere, "README.md", "hello\n");
    git(elsewhere, "add", "-A");
    git(elsewhere, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", message);
    git(elsewhere, "push", "-q", "-f", k.remote, "main");
    loseLastCommit(k.store);
    const b = k.open();
    await b.start();
    await b.idle();
    return { k, b };
  }

  it("never with another database's backup, or a repository that is no backup", async () => {
    const theirs = "01a1b2c3-0000-7000-8000-0000000000ff";
    for (const [message, error] of [
      [`store backup: 1 file changed\n\nDatabase-Id: ${theirs}`, `the remote holds the store backup of another database, ${theirs}`],
      ["first commit", "the remote's last commit is not a store backup"],
    ] as const) {
      const { k, b } = await other(message);
      expect(b.status.lastError).toBe(error);
      expect(b.status.hint).toMatch(/^Turn the backup on with this database's own repository/);
      expect(git(k.remote, "rev-list", "--count", "main")).toBe("1"); // as it was
      // a file too large meanwhile: the commits that take its place never go on from theirs
      const c = k.open({ maxFileBytes: 100 });
      write(k.store, "blobs/big.txt", "x".repeat(200));
      await c.sync();
      fs.rmSync(path.join(k.store, "blobs", "big.txt"));
      await c.sync();
      expect(git(k.store, "log", "--format=%s")).not.toMatch(/first commit|another/);
      expect(git(k.remote, "rev-list", "--count", "main")).toBe("1");
      await b.stop();
    }
  });

  it("never for a store whose repository was not set aside: a new store does not hide the backup of the old one", async () => {
    const k = await backedUp();
    const fresh = tmp("fresh");
    write(fresh, "journal/2026-12.jsonl", "{}\n");
    const b = new StoreBackup({ store: fresh, databaseId: ID, remote: k.remote, every: 3_600_000 });
    expect(await b.once()).toBe(false);
    expect(b.status.lastError).toMatch(/^git push: .*(rejected|fetch first)/s);
    expect(git(k.remote, "ls-tree", "-r", "--name-only", "main")).toContain("journal/2026-10.jsonl");
  });

  it("never when another engine pushes to the same repository", async () => {
    const k = await backedUp();
    const twin = tmp("twin");
    git(twin, "clone", "-q", k.remote, "store");
    write(path.join(twin, "store"), "journal/2026-10.jsonl", "{}\n".repeat(50));
    const t = new StoreBackup({ store: path.join(twin, "store"), databaseId: ID, remote: k.remote, every: 3_600_000 });
    expect(await t.once(), t.status.lastError).toBe(true);
    fs.mkdirSync(path.join(k.store, ".git-damaged-2026-10-01T00-00-00-000Z")); // started again long ago
    write(k.store, "journal/2026-10.jsonl", "{}\n".repeat(4));
    const b = k.open();
    expect(await b.once()).toBe(false);
    expect(b.status.lastError).toMatch(/^git push: .*rejected/s);
  });
});

describe("datanotes status and a damaged backup", { timeout: 60_000 }, () => {
  it("the engine heals its backup at start and says when; one it cannot heal needs attention", async () => {
    const vault = tmp("vault");
    write(vault, "Notes/a.md", "hello\n");
    const store = tmp("engine");
    const remote = bare();
    const o = { vault, store, port: 0, watch: "poll" as const, pollMs: 3_600_000, storeBackup: { remote, every: 3_600_000, quietMs: 0 } };
    const first = await startService({ ...o }, {});
    await first.backup!.idle();
    await first.stop();
    loseLastCommit2(store);
    const second = await startService({ ...o }, {});
    await second.backup!.idle();
    const report = async (svc: typeof second) => collectStatus({ vault, store, json: false, url: `http://127.0.0.1:${svc.port}`, token: svc.settings.httpServerToken } as never);
    const healed = await report(second);
    expect(healed.report).toMatchObject({ healthy: true, store_backup: { last_repair_at: expect.any(String), pending_commits: 0 } });
    expect(formatStatus(healed.report)).toMatch(/backup +on, .*repository damaged and started again at 20/);
    await second.stop();
    loseLastCommit2(store);
    const third = await startService({ ...o }, {});
    await third.backup!.idle();
    const broken = await report(third);
    expect(broken.code).toBe(1);
    expect(broken.report).toMatchObject({ healthy: false, problems: [expect.stringMatching(/^store backup failing: the backup's repository is damaged/)] });
    await third.stop();
  });
});

/** The last commit and its tree, of any store. */
function loseLastCommit2(store: string): void {
  for (const file of ["HEAD", "HEAD^{tree}"].map((rev) => objectFile(store, rev))) lose(file);
}
