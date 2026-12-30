/**
 * The files of the journal (src/core/journal.ts): long note bodies kept once as blobs instead of
 * twice in each entry, a new file when a month's last one is full, and the files an older engine
 * kept whole split at start, also after a crash on the way. Whatever file an entry is in, it
 * lists, reads, undoes and is dropped the same.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { undoMigration } from "../src/core/changeset";
import { INDEX_RETRY, undoOperation } from "../src/core/engine";
import {
  batchMembership,
  BODY_BLOB_MIN,
  compactJournal,
  JOURNAL_FILE,
  journalActivity,
  journalFileFor,
  journalTableMoves,
  listMigrations,
  markUndone,
  readJournal,
  splitJournal,
} from "../src/core/journal";
import { createPublicApi } from "../src/core/public-api";
import { insertRow, updateRow } from "../src/core/rows";
import { startService, type RunningService } from "../src/node/service";
import { nodeStoreFiles } from "../src/node/store-files";
import { createDbVault, LOG_YAML, logVault, METASTORE, type DbVault } from "./helpers/db-vault";
import { seedStoreSettings } from "./helpers/store-settings";

INDEX_RETRY.delayMs = 1;

const SEPT = "store:journal/2026-09.jsonl";
const LIMIT = JOURNAL_FILE.maxBytes;
const at = (time: string) => ({ now: new Date(`2026-09-26T${time}Z`) });
/** A body of about `kb` KB that no other call gives. */
const long = (name: string, kb = 9) => `# ${name}\n\n${`A line of ${name} — with a dash.\n`.repeat(Math.ceil((kb * 1024) / (17 + name.length)))}`;

const journal = (v: DbVault) => v.listAll().filter((p) => p.startsWith("store:journal/")).sort();
const bodies = (v: DbVault) => v.listAll().filter((p) => p.startsWith("store:blobs/bodies/"));
const linesIn = (v: DbVault, file: string) => v.read(file).split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown> & { type: string; migration_id: string; rows: { body_before?: string; body_after?: string }[] });
const size = (v: DbVault, file: string) => fs.statSync(v.abs(file)).size;

async function mood(v: DbVault, time: string, note?: string): Promise<string> {
  const r = await insertRow(v.app, v.settings, { table: "log", values: { kind: "mood", occurred_at: `2026-09-26T${time.slice(0, 5)}` }, ...(note ? { path: note } : {}) }, at(time));
  expect(r.ok, JSON.stringify(r)).toBe(true);
  return r.migration_id!;
}
async function edit(v: DbVault, time: string, body: string, note = "Daily/a.md"): Promise<string> {
  const r = await updateRow(v.app, v.settings, { table: "log", path: note, body }, at(time));
  expect(r.ok, JSON.stringify(r)).toBe(true);
  return r.migration_id!;
}
const bodyOf = (v: DbVault, note = "Daily/a.md") => v.read(note).split("\n---\n")[1]!;

/** Write the journal as an engine before 3.12 did: one file a month, every body in its entry's line. */
async function asOlderEngine(v: DbVault, month = "2026-09"): Promise<void> {
  const files = journal(v).filter((f) => f.includes(`/${month}`));
  const out: string[] = [];
  for (const l of files.flatMap((f) => linesIn(v, f))) {
    for (const r of l.rows ?? [])
      for (const k of ["body_before", "body_after"] as const) if (r[k]?.startsWith("blob:bodies/")) r[k] = v.read(`store:blobs/${r[k]!.slice(5)}.txt`);
    out.push(JSON.stringify(l));
  }
  for (const f of files) fs.rmSync(v.abs(f));
  fs.rmSync(v.abs("store:blobs/bodies"), { recursive: true, force: true });
  fs.writeFileSync(v.abs(`store:journal/${month}.jsonl`), `${out.join("\n")}\n`);
}

/** Everything the journal answers: the list, and each entry as undo reads it. */
async function answers(v: DbVault): Promise<unknown> {
  const listed = await listMigrations(v.app, v.settings, { limit: 1000 });
  const entries = [];
  for (const m of listed.migrations) {
    const { entry, undone } = await readJournal(v.app, v.settings, m.migration_id);
    entries.push({ entry, undone });
  }
  return { listed, entries };
}

beforeEach(() => {
  JOURNAL_FILE.maxBytes = LIMIT;
});
afterEach(() => {
  JOURNAL_FILE.maxBytes = LIMIT;
  vi.restoreAllMocks();
});

describe("long note bodies in the journal", () => {
  it("are stored once as blobs: an edit's line stays short, and undo gives each body back", async () => {
    const v = logVault();
    const [one, two] = [long("one"), long("two")];
    const a = await edit(v, "08:00:00", one);
    const b = await edit(v, "09:00:00", two);
    const [la, lb] = linesIn(v, SEPT);
    expect(la!.rows[0]!.body_before).toBe("A\n"); // a short body stays in the line
    expect(la!.rows[0]!.body_after).toMatch(/^blob:bodies\/[0-9a-f]{14}-[0-9a-z]+$/);
    expect(lb!.rows[0]!.body_before).toBe(la!.rows[0]!.body_after);
    expect(bodies(v)).toHaveLength(2); // the second edit's body before is the first one's after
    expect(size(v, SEPT)).toBeLessThan(BODY_BLOB_MIN);

    expect((await readJournal(v.app, v.settings, b)).entry.rows[0]).toMatchObject({ body_before: one, body_after: two });
    expect((await undoOperation(v.app, v.settings, b)).ok).toBe(true);
    expect(bodyOf(v)).toBe(one);
    expect((await undoOperation(v.app, v.settings, a)).ok).toBe(true);
    expect(bodyOf(v)).toBe("A\n");
  });

  it("a short body that reads like a reference is given back as it was written", async () => {
    const v = logVault();
    const ref = "blob:bodies/0123456789abcd-zz";
    const [front] = v.read("Daily/a.md").split("A\n");
    v.write("Daily/a.md", `${front}${ref}`); // without a line break, as only a program writes
    const b = await edit(v, "09:00:00", "Another body\n");
    expect(v.read(SEPT)).not.toContain(ref);
    expect((await readJournal(v.app, v.settings, b)).entry.rows[0]!.body_before).toBe(ref);
    expect((await undoOperation(v.app, v.settings, b)).ok).toBe(true);
    expect(bodyOf(v)).toBe(ref);
  });

  it("a compaction keeps the bodies of the entries it keeps and removes the others", async () => {
    const v = logVault();
    const [old, kept, last] = [long("old"), long("kept"), long("last")];
    expect((await updateRow(v.app, v.settings, { table: "log", path: "Daily/a.md", body: old }, { now: new Date("2026-08-01T08:00:00Z") })).ok).toBe(true);
    expect((await updateRow(v.app, v.settings, { table: "log", path: "Daily/a.md", body: kept }, { now: new Date("2026-08-02T08:00:00Z") })).ok).toBe(true);
    const b = await edit(v, "08:00:00", last);
    // an edit of a property has no body
    expect((await updateRow(v.app, v.settings, { table: "log", path: "Daily/b.md", set: { kind: "walk" } }, at("08:30:00"))).ok).toBe(true);
    expect(bodies(v)).toHaveLength(3);
    const res = await compactJournal(v.app, { ...v.settings, journalRetentionDays: 30 }, new Date("2026-10-01T00:00:00Z"));
    expect(res).toEqual({ kept: 2, dropped: 2, blobsRemoved: 1 });
    expect(bodies(v)).toHaveLength(2);
    expect((await undoOperation(v.app, v.settings, b)).ok).toBe(true);
    expect(bodyOf(v)).toBe(kept);
  });
});

describe("a month in several files", () => {
  it("starts a new file when the last one is full, and answers as if there were one", async () => {
    const v = logVault();
    const ids = [await mood(v, "08:00:00")];
    JOURNAL_FILE.maxBytes = size(v, SEPT) + 10; // room for one entry a file
    for (const t of ["09:00:00", "10:00:00", "11:00:00"]) ids.push(await mood(v, t));
    expect(journal(v)).toEqual(["store:journal/2026-09.jsonl", "store:journal/2026-09.part-002.jsonl", "store:journal/2026-09.part-003.jsonl", "store:journal/2026-09.part-004.jsonl"]);
    const newest = [...ids].reverse();
    const all = await listMigrations(v.app, v.settings);
    expect([all.total, all.migrations.map((m) => m.migration_id)]).toEqual([4, newest]);
    expect((await listMigrations(v.app, v.settings, { limit: 2 })).migrations.map((m) => m.migration_id)).toEqual(newest.slice(0, 2));
    expect(await journalActivity(v.app, v.settings, Date.parse("2026-09-26T09:30:00Z"))).toMatchObject({ recent: 2, last: { migration_id: ids[3] } });
    for (const [i, id] of ids.entries()) expect((await readJournal(v.app, v.settings, id)).path).toBe(`${journal(v)[i]}#${id}`);
  });

  it("an id taken in an earlier file is not given again, and an undo is marked in its entry's file", async () => {
    const v = logVault();
    const a = await mood(v, "08:00:00", "Daily/one");
    JOURNAL_FILE.maxBytes = size(v, SEPT) + 10;
    const b = await mood(v, "08:00:00", "Daily/two");
    expect(b).toBe(`${a}-2`);
    expect(journalFileFor(v.settings, b)).toBe(SEPT); // where the month starts
    expect(linesIn(v, "store:journal/2026-09.part-002.jsonl").map((l) => l.migration_id)).toEqual([b]);
    const u = await undoMigration(v.app, v.settings, a, new Date("2026-09-26T12:00:00Z"));
    expect(u.ok).toBe(true);
    // the mark goes to a full file: a compaction keeps an entry and its undo together
    expect(linesIn(v, SEPT).map((l) => [l.type, l.migration_id])).toEqual([["migration", a], ["undone", a]]);
    expect((await listMigrations(v.app, v.settings)).migrations.map((m) => [m.migration_id, m.undone])).toEqual([[u.migration_id, false], [b, false], [a, true]]);
    expect(await compactJournal(v.app, { ...v.settings, journalRetentionDays: 30 }, new Date("2026-10-01T00:00:00Z"))).toMatchObject({ kept: 3, dropped: 0 });
    expect((await readJournal(v.app, v.settings, a)).undone).toBe(true);
  });

  it("the files of a month follow their numbers, past the thousandth too", async () => {
    const v = logVault();
    const a = await mood(v, "08:00:00");
    const line = v.read(SEPT);
    fs.renameSync(v.abs(SEPT), v.abs("store:journal/2026-09.part-999.jsonl"));
    fs.writeFileSync(v.abs("store:journal/2026-09.part-1000.jsonl"), line.split(a).join("20260926T080100-insert_row-other"));
    const b = await mood(v, "09:00:00"); // after the last one, which has room
    expect(linesIn(v, "store:journal/2026-09.part-1000.jsonl").map((l) => l.migration_id)).toEqual(["20260926T080100-insert_row-other", b]);
    JOURNAL_FILE.maxBytes = 1;
    await mood(v, "10:00:00");
    expect(journal(v)).toContain("store:journal/2026-09.part-1001.jsonl");
  });

  it("a mark for an entry no file holds goes to its month's first file", async () => {
    const v = logVault();
    await markUndone(v.app, v.settings, "20260926T070000-gone", "20260926T080000-undo", new Date("2026-09-26T08:00:00Z"));
    expect(linesIn(v, SEPT)).toEqual([{ type: "undone", migration_id: "20260926T070000-gone", undone_by: "20260926T080000-undo", at: "2026-09-26T08:00:00.000Z" }]);
  });

  it("a batch and its operations in two files stay together, and a compaction drops whole files", async () => {
    const v = logVault();
    vi.useFakeTimers({ now: new Date("2026-08-20T08:00:00Z"), toFake: ["Date"] });
    onTestFinished(() => void vi.useRealTimers());
    JOURNAL_FILE.maxBytes = 1; // a file an entry
    const api = createPublicApi(v.app, () => v.settings);
    const batch = await api.batch({ summary: "two moods", operations: [{ op: "insert_row", table: "log", values: { kind: "mood", occurred_at: "2026-08-20T07:00" } }, { op: "insert_row", table: "log", values: { kind: "walk", occurred_at: "2026-08-20T07:30" } }] });
    expect(batch.ok, JSON.stringify(batch)).toBe(true);
    expect(journal(v)).toHaveLength(3);
    const listed = (await listMigrations(v.app, v.settings)).migrations;
    expect(listed.map((m) => [m.op, m.batch ?? null])).toEqual([["batch", null], ["insert_row", batch.migration_id], ["insert_row", batch.migration_id]]);
    expect([...(await batchMembership(v.app, v.settings)).values()]).toEqual([batch.migration_id, batch.migration_id]);
    expect(await compactJournal(v.app, { ...v.settings, journalRetentionDays: 10 }, new Date("2026-10-01T00:00:00Z"))).toMatchObject({ kept: 0, dropped: 3 });
    expect(journal(v)).toEqual([]);
  });
});

describe("splitting the files of an older engine", () => {
  /** Ten edits of two notes with long bodies, one undone, in one file of about 180 KB. */
  async function olderJournal(host?: "fake" | "node"): Promise<{ v: DbVault; ids: string[]; before: unknown }> {
    const v = logVault({}, host);
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      ids.push(await edit(v, `08:0${i}:00`, long(`a${i}`)));
      ids.push(await edit(v, `09:0${i}:00`, long(`b${i}`), "Daily/b.md"));
    }
    expect((await undoMigration(v.app, v.settings, ids[9]!, new Date("2026-09-26T10:00:00Z"))).ok).toBe(true);
    await asOlderEngine(v);
    expect(size(v, SEPT)).toBeGreaterThan(150_000);
    return { v, ids, before: await answers(v) };
  }

  it("moves the long bodies out and leaves one small file, with the same answers", async () => {
    const { v, ids, before } = await olderJournal();
    const size0 = size(v, SEPT);
    JOURNAL_FILE.maxBytes = 50_000;
    const res = await splitJournal(v.app, v.settings);
    expect(journal(v)).toEqual([SEPT]);
    expect(res).toEqual({ files: 1, before: size0, after: size(v, SEPT) });
    expect(res.after).toBeLessThan(10_000);
    expect(bodies(v)).toHaveLength(10);
    expect(await answers(v)).toEqual(before);
    // nothing left to split; what it wrote is the engine's own format
    expect(await splitJournal(v.app, v.settings)).toEqual({ files: 0, before: 0, after: 0 });
    expect((await undoOperation(v.app, v.settings, ids[8]!)).ok).toBe(true);
    expect(bodyOf(v)).toBe(long("a3"));
    // a compaction finds every body used
    expect(await compactJournal(v.app, { ...v.settings, journalRetentionDays: 30 }, new Date("2026-10-01T00:00:00Z"))).toMatchObject({ dropped: 0, blobsRemoved: 0 });
  });

  it("splits what is left into files within the limit, in order, an entry with its undo", async () => {
    const { v, ids, before } = await olderJournal();
    // a torn line and a merge's marker, as every reader skips them
    fs.appendFileSync(v.abs(SEPT), '=======\n{"type":"migration","migration_id":"2026');
    JOURNAL_FILE.maxBytes = 1500;
    expect((await splitJournal(v.app, v.settings)).files).toBe(1);
    const files = journal(v);
    expect(files.length).toBeGreaterThan(3);
    expect(files.slice(0, 3)).toEqual([SEPT, "store:journal/2026-09.part-002.jsonl", "store:journal/2026-09.part-003.jsonl"]);
    for (const f of files) expect(size(v, f)).toBeLessThanOrEqual(1500);
    const order = files.flatMap((f) => linesIn(v, f)).filter((l) => l.type === "migration").map((l) => l.migration_id);
    expect(order.slice(0, 10)).toEqual(ids);
    const undone = files.find((f) => linesIn(v, f).some((l) => l.type === "undone"))!;
    expect(linesIn(v, undone).filter((l) => l.migration_id === ids[9]).map((l) => l.type)).toEqual(["migration", "undone"]);
    expect(await answers(v)).toEqual(before);
    // the next entry goes on after the last file
    await mood(v, "11:00:00");
    expect(journal(v).length).toBeGreaterThanOrEqual(files.length);
    expect((await listMigrations(v.app, v.settings, { limit: 1 })).migrations[0]).toMatchObject({ op: "insert_row" });
  });

  it("on the service's own store: read as bytes, synced before the old file goes", async () => {
    const { v, before } = await olderJournal("node");
    const synced: string[][] = [];
    const store = nodeStoreFiles(v.storeRoot);
    const sync = store.sync!.bind(store);
    store.sync = async (paths) => {
      synced.push([...paths].sort());
      // the first time, the old file is still there with everything in it
      if (synced.length === 1) expect(size(v, SEPT)).toBeGreaterThan(150_000);
      await sync(paths);
    };
    v.app.store = store;
    JOURNAL_FILE.maxBytes = 3000;
    // the last line without its line break, as a crash can leave it
    fs.truncateSync(v.abs(SEPT), size(v, SEPT) - 1);
    expect((await splitJournal(v.app, v.settings)).files).toBe(1);
    expect(synced).toHaveLength(2);
    expect(synced[0]!.filter((p) => p.startsWith("blobs/bodies/"))).toHaveLength(10);
    // every new file, the one that takes the old file's name included (the old one: this test's own last write)
    expect(synced[0]!.filter((p) => p.startsWith("journal/") && p !== "journal/2026-09.jsonl")).toHaveLength(journal(v).length);
    expect(await answers(v)).toEqual(before);
  });

  it("a crash after the new files are written: every entry is told once, and the next start ends the split", async () => {
    const { v, before } = await olderJournal();
    const whole = v.read(SEPT);
    JOURNAL_FILE.maxBytes = 1500;
    const store = v.app.store!;
    vi.spyOn(store, "remove").mockRejectedValueOnce(new Error("power loss"));
    await expect(splitJournal(v.app, v.settings)).rejects.toThrow("power loss");
    expect(v.read(SEPT)).toBe(whole);
    expect(journal(v).length).toBeGreaterThan(3);
    expect(await answers(v)).toEqual(before);
    const since = Date.parse("2026-09-26T09:00:30Z");
    const recent = (before as { listed: { migrations: { executed_at: string }[] } }).listed.migrations.filter((m) => Date.parse(m.executed_at) >= since).length;
    expect((await journalActivity(v.app, v.settings, since)).recent).toBe(recent);

    expect((await splitJournal(v.app, v.settings)).files).toBe(1);
    expect(v.exists(SEPT)).toBe(false); // every entry was in the new files already
    const lines = journal(v).flatMap((f) => linesIn(v, f)).map((l) => JSON.stringify(l));
    expect(new Set(lines).size).toBe(lines.length);
    expect(await answers(v)).toEqual(before);
    // the month goes on after them
    const next = await mood(v, "12:00:00");
    expect((await listMigrations(v.app, v.settings, { limit: 1 })).migrations[0]!.migration_id).toBe(next);
  });

  it("an undo marked after a split cut short is kept, whichever copy of its entry has it", async () => {
    const { v, ids } = await olderJournal();
    JOURNAL_FILE.maxBytes = 1500;
    vi.spyOn(v.app.store!, "remove").mockRejectedValueOnce(new Error("power loss"));
    await expect(splitJournal(v.app, v.settings)).rejects.toThrow("power loss");
    // the engine went on without the split: this undo is marked in one of the two
    fs.appendFileSync(v.abs(SEPT), `${JSON.stringify({ type: "undone", migration_id: ids[0], undone_by: "x", at: "2026-09-26T11:00:00.000Z" })}\n`);
    expect((await readJournal(v.app, v.settings, ids[0]!)).undone).toBe(true);
    await splitJournal(v.app, v.settings);
    expect((await readJournal(v.app, v.settings, ids[0]!)).undone).toBe(true);
    const listed = (await listMigrations(v.app, v.settings)).migrations;
    expect(listed.filter((m) => m.migration_id === ids[0]).map((m) => m.undone)).toEqual([true]);
  });

  it("one operation larger than a file stays as it is, and is not written again at every start", async () => {
    const v = createDbVault({});
    const entry = { type: "migration", migration_id: "20260926T080000-update_rows", op: "update_rows", summary: "many rows", executed_at: "2026-09-26T08:00:00.000Z", rows: [], creates: Array.from({ length: 100 }, (_, i) => `Notes/${i}.md`), moves: [], references: [], deleted: [], failed: [] };
    fs.mkdirSync(path.dirname(v.abs(SEPT)), { recursive: true });
    fs.writeFileSync(v.abs(SEPT), `${JSON.stringify(entry)}\n`);
    JOURNAL_FILE.maxBytes = 500;
    const write = vi.spyOn(v.app.store!, "write");
    expect(await splitJournal(v.app, v.settings)).toEqual({ files: 0, before: 0, after: 0 });
    expect(write).not.toHaveBeenCalled();
    // the entry after it starts a file of its own
    fs.appendFileSync(v.abs(SEPT), `${JSON.stringify({ ...entry, migration_id: "20260926T090000-small", creates: [] })}\n`);
    expect((await splitJournal(v.app, v.settings)).files).toBe(1);
    expect(journal(v).map((f) => linesIn(v, f).map((l) => l.migration_id))).toEqual([["20260926T080000-update_rows"], ["20260926T090000-small"]]);
    expect((await splitJournal(v.app, v.settings)).files).toBe(0);
  });

  it("the renames of tables are told once and in order while a split is cut short", async () => {
    const v = createDbVault({});
    const rename = (n: number, month = "09") => ({ type: "migration", migration_id: `2026${month}26T08000${n}-alter_table`, op: "alter_table", summary: "", executed_at: `2026-${month}-26T08:00:0${n}.000Z`, rows: [], creates: [], moves: [], references: [], deleted: [], failed: [], table_moves: [{ from: `a.b.t${n}`, to: `a.b.t${n + 1}` }] });
    fs.mkdirSync(path.dirname(v.abs(SEPT)), { recursive: true });
    fs.writeFileSync(v.abs("store:journal/2026-08.jsonl"), `${JSON.stringify(rename(0, "08"))}\n`);
    fs.writeFileSync(v.abs(SEPT), `${[1, 2, 3].map((n) => JSON.stringify(rename(n))).join("\n")}\n`);
    JOURNAL_FILE.maxBytes = 300;
    vi.spyOn(v.app.store!, "remove").mockRejectedValueOnce(new Error("power loss"));
    await expect(splitJournal(v.app, v.settings)).rejects.toThrow("power loss");
    expect((await journalTableMoves(v.app, v.settings)).map((m) => m.table_moves[0]!.from)).toEqual(["a.b.t0", "a.b.t1", "a.b.t2", "a.b.t3"]);
    expect((await journalTableMoves(v.app, v.settings, rename(1).migration_id)).map((m) => m.table_moves[0]!.from)).toEqual(["a.b.t1", "a.b.t2", "a.b.t3"]);
    expect(await journalTableMoves(v.app, v.settings, "no-date")).toEqual([]);
    // the next start ends the split: the first entries stay in the file with the highest number
    await splitJournal(v.app, v.settings);
    expect(journal(v).slice(1).map((f) => linesIn(v, f).map((l) => l.migration_id.slice(0, 15)))).toEqual([["20260926T080002"], ["20260926T080003"], ["20260926T080001"]]);
    expect((await journalTableMoves(v.app, v.settings)).map((m) => m.table_moves[0]!.from)).toEqual(["a.b.t0", "a.b.t1", "a.b.t2", "a.b.t3"]);
    // an older engine goes on in the month's first file
    fs.writeFileSync(v.abs(SEPT), `${JSON.stringify(rename(4))}\n`);
    fs.writeFileSync(v.abs("store:journal/undated.jsonl"), `${JSON.stringify({ ...rename(9, "01"), migration_id: "old-entry" })}\n`);
    expect((await journalTableMoves(v.app, v.settings, rename(1).migration_id)).map((m) => m.table_moves[0]!.from)).toEqual(["a.b.t1", "a.b.t2", "a.b.t3", "a.b.t4", "a.b.t9"]);
  });
});

describe("the service's start", { timeout: 30_000 }, () => {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

  /** A vault whose store holds the journal of an engine before 3.12: one file of 30 edits of a long note. */
  function olderStore(): { root: string; store: string; ids: string[] } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "journal-start-"));
    for (const [rel, text] of [[METASTORE, LOG_YAML], ["Daily/a.md", `---\ntable: main.public.log\nid: 01a0f000-0000-7000-8000-00000000000a\nkind: alcohol\noccurred_at: 2026-09-25T22:30\n---\n${long("29")}`]] as const) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), text);
    }
    const store = seedStoreSettings(root, { httpServerPort: 0, httpServerToken: "t", autoRecompute: false, fileLogEnabled: true, journalRetentionDays: 36_500 }, METASTORE);
    const ids = Array.from({ length: 30 }, (_, i) => `20260926T0800${String(i).padStart(2, "0")}-update_row-update-log`);
    const lines = ids.map((id, i) =>
      JSON.stringify({ type: "migration", migration_id: id, op: "update_row", schema: `${METASTORE}#main.public.log`, summary: "update log", executed_at: `2026-09-26T08:00:${String(i).padStart(2, "0")}.000Z`, rows: [{ path: "Daily/a.md", before: {}, before_absent: [], before_order: ["table", "id", "kind", "occurred_at"], after: {}, after_absent: [], body_before: long(String(i - 1)), body_after: long(String(i)) }], creates: [], moves: [], references: [], deleted: [], failed: [] }),
    );
    fs.mkdirSync(path.join(store, "journal"), { recursive: true });
    fs.writeFileSync(path.join(store, "journal", "2026-09.jsonl"), `${lines.join("\n")}\n`);
    return { root, store, ids };
  }
  const start = (root: string, remote: string): Promise<RunningService> =>
    startService({ vault: root, watch: "poll", pollMs: 3_600_000, port: 0, storeBackup: { remote, every: 3_600_000, quietMs: 0 } }, { DATANOTES_DATA_HOME: process.env.DATANOTES_DATA_HOME });
  const logged = (store: string) => fs.readdirSync(path.join(store, "logs")).map((f) => fs.readFileSync(path.join(store, "logs", f), "utf8")).join("");

  it("splits them before the store backup's first commit, and the old operations undo", async () => {
    const { root, store, ids } = olderStore();
    const remote = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "journal-remote-")), "store.git");
    git(path.dirname(remote), "init", "-q", "--bare", "-b", "main", remote);
    const file = path.join(store, "journal", "2026-09.jsonl");
    const before = fs.statSync(file).size;
    JOURNAL_FILE.maxBytes = 200_000;
    const said = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const svc = await start(root, remote);
    await svc.backup!.idle();
    expect(before).toBeGreaterThan(500_000);
    expect(fs.statSync(file).size).toBeLessThan(20_000);
    expect(said.mock.calls.flat()).toContain("datanotes service: large journal files split (1, 1 MB, now 0 MB and the notes' long texts apart)");
    // no commit ever held the large file
    const sizes = git(remote, "log", "--format=", "--raw", "--no-abbrev", "main").split("\n").filter((l) => l.endsWith("2026-09.jsonl")).map((l) => Number(git(remote, "cat-file", "-s", l.split(" ")[3]!)));
    expect(sizes).toEqual([fs.statSync(file).size]);
    expect(git(remote, "ls-tree", "-r", "--name-only", "main").split("\n").filter((f) => f.startsWith("blobs/bodies/"))).toHaveLength(31);
    const undone = await svc.runtime.api.undo(ids[29]!);
    expect(undone.ok, JSON.stringify(undone)).toBe(true);
    expect(fs.readFileSync(path.join(root, "Daily/a.md"), "utf8")).toContain(long("28"));
    await svc.stop();
    expect(logged(store)).toContain('"datanotes split large journal files"');
  });

  it("starts all the same when it cannot, and says so", async () => {
    const { root, store, ids } = olderStore();
    JOURNAL_FILE.maxBytes = 200_000;
    // the folder of the bodies' blobs cannot be made
    fs.mkdirSync(path.join(store, "blobs"), { recursive: true });
    fs.writeFileSync(path.join(store, "blobs", "bodies"), "a file in its place");
    const svc = await startService({ vault: root, watch: "poll", pollMs: 3_600_000, port: 0 }, { DATANOTES_DATA_HOME: process.env.DATANOTES_DATA_HOME });
    expect((await svc.runtime.api.listMigrations({ limit: 1 })).total).toBe(ids.length);
    await svc.stop();
    expect(logged(store)).toContain('"datanotes could not split large journal files"');
  });
});
