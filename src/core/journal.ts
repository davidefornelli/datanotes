/**
 * The operation journal: what each operation changed, so it can be undone.
 *
 * Stored in the engine's store (see store.ts), as JSON Lines files, by month:
 * `store:journal/2026-10.jsonl`, then `2026-10.part-002.jsonl` and so on, each new one when the last
 * is full ({@link JOURNAL_FILE}). Each operation is one appended line
 * (`{"type":"migration", ...entry}`); undoing it appends `{"type":"undone", ...}` to the entry's file
 * instead of rewriting the line. Long texts are stored once as blobs and referenced by hash: from
 * {@link BLOB_MIN} characters (e.g. the whole `metastore.yaml` before and after a schema change, or a
 * deleted note) in `store:blobs/<hash>.txt`, and a note's body before and after an edit, from
 * {@link BODY_BLOB_MIN}, in `store:blobs/bodies/<hash>.txt`. Entries older than the retention are
 * dropped by {@link compactJournal}. The files of an engine that kept a month in one file are split
 * at start ({@link splitJournal}).
 * An entry is read as it reads today ({@link translateJournalEntry}): after the database folder
 * moved, its paths are the new ones.
 */

import type { App } from "./host";
import type { JournalEntry, JournalRow, TableMove } from "./changeset";
import { contentHash } from "./file-cache";
import { actorName } from "./actor";
import type { DatanotesSettings } from "./settings";
import {
  storeAppend,
  storeExists,
  storeFlush,
  storeHoldsBinary,
  storeList,
  storePath,
  storeRead,
  storeReadBinary,
  storeReadFile,
  storeRemove,
  storeRename,
  storeStat,
  storeWrite,
} from "./store";
import { databaseMoves, translateJournalEntry } from "./database-move";
import { phase } from "./tracing";
import { currentReadScope, tableReadable } from "./read-scope";
import { utf8Length } from "./utf8";

type Settings = Pick<DatanotesSettings, "journalRetentionDays"> & Partial<Pick<DatanotesSettings, "databaseId">>;

/** Texts at least this long go to a blob file. */
export const BLOB_MIN = 2048;

/**
 * Note bodies at least this long go to a blob file. An edit of a long note would otherwise write
 * its whole text twice in the journal, before and after: a few hundred edits of a note of 840 KB make a
 * month's file of 330 MB. Higher than {@link BLOB_MIN}: every edit has two bodies, and a short one costs less
 * in the entry's line than as one more file to write and sync.
 */
export const BODY_BLOB_MIN = 8192;

/**
 * When a journal file is full: the next entry starts the month's next file. Far below the 95 MB a
 * file the store backup pushes, and small enough to be committed again after every operation.
 */
export const JOURNAL_FILE = { maxBytes: 8 * 1024 * 1024 };

export class MigrationNotFoundError extends Error {
  override readonly name = "MigrationNotFoundError";
  constructor(readonly migrationId: string) {
    super(`Migration not found: ${migrationId}`);
  }
}

interface MigrationLine extends JournalEntry {
  type: "migration";
}

interface UndoneLine {
  type: "undone";
  migration_id: string;
  undone_by: string;
  at: string;
}

type Line = MigrationLine | UndoneLine;

const journalDir = (_s: Settings) => storePath("journal");
const blobDir = (_s: Settings) => storePath("blobs");
const blobPath = (s: Settings, hash: string) => `${blobDir(s)}/${hash}.txt`;
const BLOB_PREFIX = "blob:";
/**
 * Where the notes' bodies go in the blobs: a folder of their own. An older engine, which keeps
 * bodies in the journal's lines, would take them for blobs nothing refers to and delete them.
 */
const BODIES = "bodies/";
/** A reference to a body's blob. Only this exact shape is one: an older engine wrote any body as it is. */
const BODY_REF = /^blob:bodies\/[0-9a-f]{14}-[0-9a-z]+$/;

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** `20260930T224617-…` → `2026-09`. */
function monthOfId(id: string): string | null {
  const m = /^(\d{4})(\d{2})\d{2}T/.exec(id);
  return m ? `${m[1]}-${m[2]}` : null;
}

/** The month of the files that hold the entries whose id names no date. */
const UNDATED = "undated";

/** The first journal file of an entry's month: the only one until it is full. */
export function journalFileFor(settings: Settings, id: string): string {
  return partPath(settings, monthOfId(id) ?? UNDATED, 1);
}

function partPath(s: Settings, month: string, part: number): string {
  return `${journalDir(s)}/${month}${part === 1 ? "" : `.part-${String(part).padStart(3, "0")}`}.jsonl`;
}

/** A journal file's month (`2026-10`, `undated`) and its number in it: 1 for `2026-10.jsonl`, 2 for `2026-10.part-002.jsonl`. */
function partOf(path: string): { month: string; part: number } {
  const [, month, part] = /([^/]+?)(?:\.part-(\d+))?\.jsonl$/.exec(path)!;
  return { month: month!, part: part === undefined ? 1 : Number(part) };
}

/** The journal's files, oldest month first and each month's in order; the undated ones last. */
async function journalFiles(app: App, settings: Settings): Promise<string[]> {
  const files = (await storeList(app, journalDir(settings))).files.filter((f) => f.endsWith(".jsonl"));
  const at = new Map(files.map((f) => [f, partOf(f)]));
  return files.sort((a, b) => {
    const [x, y] = [at.get(a)!, at.get(b)!];
    return x.month.localeCompare(y.month) || x.part - y.part;
  });
}

/** The files that may hold an entry: its month's. */
async function filesOfId(app: App, settings: Settings, id: string): Promise<string[]> {
  const month = monthOfId(id) ?? UNDATED;
  return (await journalFiles(app, settings)).filter((f) => partOf(f).month === month);
}

const LINE_START = '{"type":"';

function parseLines(text: string): Line[] {
  const out: Line[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    try {
      out.push(JSON.parse(line) as Line);
    } catch {
      // A torn line (crash while appending): skip it. A journal written before appends started on a
      // new line may have the next entry glued to it: keep that one.
      const at = line.lastIndexOf(LINE_START);
      if (at <= 0) continue;
      try {
        out.push(JSON.parse(line.slice(at)) as Line);
      } catch {
        // nothing whole after the torn part
      }
    }
  }
  return out;
}

// --- the monthly files, kept in memory ---

/**
 * A journal file as this engine last read or appended it, with the size and time the host gave
 * for it: every write appends to a file of several MB and must find a free id in it, and every
 * undo looks one entry up in it. Read again when its size or time differ (another program
 * changed it). Its lines are kept by the ids they hold, so a lookup reads no other line.
 */
interface KeptFile {
  /** In bytes. */
  size: number;
  mtime: number;
  /** Whether the text ends with a line break (an append after a torn last line starts a new one). */
  endsWithNewline: boolean;
  /** The lines by the ids they name (`"migration_id":"…"`): an entry and its undo. */
  lines: Map<string, string[]>;
}

const KEPT = new WeakMap<object, Map<string, KeptFile>>();

function keptFiles(app: App): Map<string, KeptFile> {
  let m = KEPT.get(app);
  if (!m) KEPT.set(app, (m = new Map()));
  return m;
}

/** Forget the kept copies of the journal files (after they were rewritten or removed). */
export function forgetJournalFiles(app: App): void {
  KEPT.delete(app);
}

const ID_RE = /"migration_id":"([^"]+)"/g;

/** Index one line by the ids it names (a line glued to a torn one names two). */
function addLine(file: KeptFile, line: string): void {
  if (line.trim() === "") return;
  for (const id of new Set([...line.matchAll(ID_RE)].map((m) => m[1]!))) {
    const lines = file.lines.get(id);
    if (lines) lines.push(line);
    else file.lines.set(id, [line]);
  }
}

function keptOf(text: string, stamp: { size: number; mtime: number }): KeptFile {
  const file: KeptFile = { size: stamp.size, mtime: stamp.mtime, endsWithNewline: text === "" || text.endsWith("\n"), lines: new Map() };
  for (const line of text.split("\n")) addLine(file, line);
  return file;
}

/**
 * A journal file (null when there is none), from memory while the host reports it unchanged; a
 * host without `stat` has it read every time.
 */
async function journalFile(app: App, path: string): Promise<KeptFile | null> {
  const stat = await storeStat(app, path);
  const files = keptFiles(app);
  if (stat === null) {
    files.delete(path);
    return null;
  }
  const kept = stat ? files.get(path) : undefined;
  if (kept && kept.size === stat!.size && kept.mtime === stat!.mtime) return kept;
  const text = await storeRead(app, path);
  /* v8 ignore next -- a race: the file was removed between its stat and its read */
  if (text == null) return null;
  // the size and time from before the read: a change in between has the file read again next time
  const file = keptOf(text, stat ?? { size: utf8Length(text), mtime: -1 });
  if (stat) files.set(path, file);
  return file;
}

/** Append one line; after a torn last line (a crash while appending) start on a new line. */
async function appendLine(app: App, path: string, json: string): Promise<void> {
  const file = await journalFile(app, path);
  const sep = file && !file.endsWithNewline ? "\n" : "";
  await storeAppend(app, path, `${sep}${json}\n`);
  const stat = await storeStat(app, path);
  const files = keptFiles(app);
  if (!stat) {
    files.delete(path); // a host without stat keeps nothing
    return;
  }
  const next = file && files.get(path) === file ? file : keptOf("", stat);
  next.size = stat.size;
  next.mtime = stat.mtime;
  next.endsWithNewline = true;
  addLine(next, json);
  files.set(path, next);
}

// --- blobs ---

/** Store a text once; `folder`: the folder of the blobs it goes to. Returns the reference to it. */
async function putBlob(app: App, settings: Settings, text: string, folder = ""): Promise<string> {
  const hash = `${folder}${contentHash(text)}-${text.length.toString(36)}`;
  const path = blobPath(settings, hash);
  if (!(await storeExists(app, path))) await storeWrite(app, path, text);
  return `${BLOB_PREFIX}${hash}`;
}

async function getBlob(app: App, settings: Settings, ref: string): Promise<string> {
  if (!ref.startsWith(BLOB_PREFIX)) return ref;
  const text = await storeRead(app, blobPath(settings, ref.slice(BLOB_PREFIX.length)));
  if (text == null) throw new Error(`journal blob missing: ${ref}`);
  return text;
}

async function packText(app: App, settings: Settings, text: string): Promise<string> {
  return text.length >= BLOB_MIN || text.startsWith(BLOB_PREFIX) ? putBlob(app, settings, text) : text;
}

/** The rows of an entry with each body (before, after) as `change` gives it back. */
async function withBodies(rows: readonly JournalRow[], change: (body: string) => string | Promise<string>): Promise<JournalRow[]> {
  const out: JournalRow[] = [];
  for (const r of rows) {
    const next = { ...r };
    for (const k of ["body_before", "body_after"] as const) if (next[k] !== undefined) next[k] = await change(next[k]);
    out.push(next);
  }
  return out;
}

async function pack(app: App, settings: Settings, entry: JournalEntry): Promise<JournalEntry> {
  // a short body that reads like a reference goes to a blob too: undo gives it back as written
  const rows = await withBodies(entry.rows, (b) => (b.length >= BODY_BLOB_MIN || BODY_REF.test(b) ? putBlob(app, settings, b, BODIES) : b));
  const references = [];
  for (const r of entry.references) {
    references.push({ ...r, before_text: await packText(app, settings, r.before_text), after_text: await packText(app, settings, r.after_text) });
  }
  const deleted = [];
  for (const d of entry.deleted ?? []) deleted.push({ ...d, content: await packText(app, settings, d.content) });
  return { ...entry, rows, references, ...(entry.deleted ? { deleted } : {}) };
}

async function unpack(app: App, settings: Settings, entry: JournalEntry): Promise<JournalEntry> {
  const rows = await withBodies(entry.rows, (b) => (BODY_REF.test(b) ? getBlob(app, settings, b) : b));
  const references = [];
  for (const r of entry.references) {
    references.push({ ...r, before_text: await getBlob(app, settings, r.before_text), after_text: await getBlob(app, settings, r.after_text) });
  }
  const deleted = [];
  for (const d of entry.deleted ?? []) deleted.push({ ...d, content: await getBlob(app, settings, d.content) });
  // an entry written before `deleted` was always recorded reads as deleting nothing
  return { ...entry, rows, references, deleted };
}

/** The blobs an entry refers to, as their files are named under `store:blobs/` (without `.txt`). */
function blobRefs(entry: JournalEntry): string[] {
  const texts = [...entry.references.flatMap((r) => [r.before_text, r.after_text]), ...(entry.deleted ?? []).map((d) => d.content)].filter((t) => t.startsWith(BLOB_PREFIX));
  const bodies = entry.rows.flatMap((r) => [r.body_before ?? "", r.body_after ?? ""]).filter((t) => BODY_REF.test(t));
  return [...texts, ...bodies].map((t) => t.slice(BLOB_PREFIX.length));
}

// --- write / read ---

export function timestampId(d: Date): string {
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}T${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function slug(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

/** Append an entry to the last file of its month (`files`), or to a new one once that is full. Returns the file. */
async function appendEntry(app: App, settings: Settings, entry: JournalEntry, files: readonly string[]): Promise<string> {
  const line: MigrationLine = { type: "migration", ...(await pack(app, settings, entry)) };
  const json = JSON.stringify(line);
  let path = files[files.length - 1] ?? journalFileFor(settings, entry.migration_id);
  const size = (await journalFile(app, path))?.size ?? 0;
  if (size > 0 && size + utf8Length(json) > JOURNAL_FILE.maxBytes) {
    const { month, part } = partOf(path);
    path = partPath(settings, month, part + 1);
  }
  await appendLine(app, path, json);
  return path;
}

/** Append an operation; returns its id and where it is (`<file>#<id>`). */
async function writeJournalImpl(
  app: App,
  settings: Settings,
  entry: Omit<JournalEntry, "migration_id">,
  now: Date,
): Promise<{ id: string; path: string }> {
  const baseId = `${timestampId(now)}-${slug(entry.op)}${entry.summary ? `-${slug(entry.summary).slice(0, 30)}` : ""}`;
  const files = await filesOfId(app, settings, baseId);
  // the ids the month's files hold (any kind of line)
  const taken: (ReadonlyMap<string, unknown> | undefined)[] = [];
  for (const f of files) taken.push((await journalFile(app, f))?.lines);
  let id = baseId;
  for (let n = 2; taken.some((ids) => ids?.has(id)); n++) id = `${baseId}-${n}`;
  const path = await appendEntry(app, settings, { migration_id: id, ...entry }, files);
  return { id, path: `${path}#${id}` };
}

/** An entry as its line holds it, whether it is undone, and the file it is in; null when no file of its month holds it. */
async function lineOf(app: App, settings: Settings, id: string): Promise<{ entry: JournalEntry; undone: boolean; path: string } | null> {
  let entry: JournalEntry | null = null;
  let undone = false;
  let path = "";
  for (const f of await filesOfId(app, settings, id)) {
    for (const l of parseLines(((await journalFile(app, f))?.lines.get(id) ?? []).join("\n"))) {
      if (l.migration_id !== id) continue;
      if (l.type === "migration") {
        const { type: _t, ...rest } = l;
        entry = rest;
        path = f;
      } else if (l.type === "undone") undone = true;
    }
  }
  return entry && { entry, undone, path };
}

async function findInStore(app: App, settings: Settings, id: string): Promise<{ entry: JournalEntry; undone: boolean; path: string } | null> {
  const found = await lineOf(app, settings, id);
  if (!found) return null;
  // as it reads today: store paths of older engines, moves of the database folder, the database's id
  const read = translateJournalEntry(await unpack(app, settings, found.entry), await databaseMoves(app), settings.databaseId);
  return { entry: read, undone: found.undone, path: `${found.path}#${id}` };
}

export async function readJournal(app: App, settings: Settings, migrationId: string): Promise<{ entry: JournalEntry; undone: boolean; path: string }> {
  const hit = await findInStore(app, settings, migrationId);
  if (hit) return hit;
  throw new MigrationNotFoundError(migrationId);
}

export async function markUndone(app: App, settings: Settings, migrationId: string, undoneBy: string, now: Date): Promise<void> {
  const mark: UndoneLine = { type: "undone", migration_id: migrationId, undone_by: undoneBy, at: now.toISOString() };
  // the entry's own file, full or not: a compaction keeps an entry and its undo together
  const path = (await lineOf(app, settings, migrationId))?.path ?? journalFileFor(settings, migrationId);
  await appendLine(app, path, JSON.stringify(mark));
}

// --- listing ---

export interface MigrationSummary {
  migration_id: string;
  op: string;
  summary: string;
  /** The table the operation was about (qualified name), when it was about one. */
  table?: string;
  executed_at: string;
  notes_changed: number;
  files_changed: number;
  undone: boolean;
  undoes?: string;
  files_failed: number;
  /** "harness / model" of the agent that ran it. */
  by?: string;
  /** Who ran it: the credential (auth), the agent's session, harness and model, as recorded. */
  actor?: JournalActor;
  /** For a batch: its operations; for an operation of a batch: the batch's id. */
  members?: string[];
  batch?: string;
  /**
   * For op set_engine_settings: each setting changed, with its value before and after; a secret has
   * neither and `redacted` true (an address has them without its credentials).
   */
  settings?: { name: string; before?: unknown; after?: unknown; redacted?: true }[];
}

export interface ListMigrationsInput {
  limit?: number;
  op?: string;
  /** Substring of the table / schema the operation was about (e.g. `personal.tasks.task`). */
  table?: string;
  /** ISO date or date-time: only operations at or after it. */
  since?: string;
  /** ISO date-time: only operations strictly before it, to page back with the `executed_at` of the oldest one read. */
  before?: string;
  /** Only operations made with this credential: `owner` or a token's name. */
  auth?: string;
}

/** The actor of a journal entry as list_migrations shows it. */
export interface JournalActor {
  auth?: string;
  session?: string;
  harness?: string;
  model?: string;
}

/** The credential, session, harness and model an entry recorded (only those present), or undefined when none. */
function journalActor(a: MigrationLine["actor"]): JournalActor | undefined {
  if (!a) return undefined;
  const out: JournalActor = {};
  if (typeof a.auth === "string") out.auth = a.auth;
  if (typeof a.session === "string") out.session = a.session;
  if (typeof a.harness === "string") out.harness = a.harness;
  if (typeof a.model === "string") out.model = a.model;
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The table (or view, or `bases.<name>`) an operation was about: what its `schema` names after `#`. */
function tableOfEntry(e: MigrationLine): string | undefined {
  return e.schema?.includes("#") ? e.schema.slice(e.schema.indexOf("#") + 1) : undefined;
}

/**
 * Operations newest first, with what each one touched (no row data). Under a read scope (a named
 * token with `read` patterns), only the operations about a table it may read: an operation about
 * no table (a batch, a database-wide change) is hidden, and so is one about a base.
 */
export async function listMigrations(app: App, settings: Settings, input: ListMigrationsInput = {}): Promise<{ total: number; migrations: MigrationSummary[] }> {
  const scope = currentReadScope();
  const files = (await journalFiles(app, settings)).reverse();
  const limit = Math.max(1, Math.min(input.limit ?? 50, 1000));
  const since = input.since ? Date.parse(input.since) : NaN;
  const before = input.before !== undefined ? Date.parse(input.before) : NaN;
  // told apart from the entries only at the end: a batch and its operations may be in two files
  const undone = new Set<string>();
  const batchOf = new Map<string, string>();
  const seen = new Set<string>();
  /** The newest `limit` entries that match, of the files read so far. */
  let newest: MigrationLine[] = [];
  let total = 0;
  for (const f of files) {
    const lines = parseLines((await storeRead(app, f)) ?? "");
    for (const l of lines) if (l.type === "undone") undone.add(l.migration_id);
    const entries = lines.filter((l): l is MigrationLine => l.type === "migration").reverse();
    for (const e of entries) {
      // in two files after a split that a crash cut short: listed once
      if (seen.has(e.migration_id)) continue;
      seen.add(e.migration_id);
      for (const m of e.members ?? []) batchOf.set(m, e.migration_id);
      if (input.op && e.op !== input.op) continue;
      if (input.table && !(e.schema ?? "").includes(input.table) && !e.summary.includes(input.table)) continue;
      if (!Number.isNaN(since) && Date.parse(e.executed_at) < since) continue;
      if (!Number.isNaN(before) && Date.parse(e.executed_at) >= before) continue;
      if (input.auth !== undefined && e.actor?.auth !== input.auth) continue;
      if (scope) {
        const table = tableOfEntry(e);
        if (table === undefined || !tableReadable(table, scope)) continue;
      }
      total++;
      newest.push(e);
    }
    newest = newest.sort((a, b) => b.executed_at.localeCompare(a.executed_at)).slice(0, limit);
  }
  const migrations = newest.map((e): MigrationSummary => {
    const actor = journalActor(e.actor);
    return {
      migration_id: e.migration_id,
      op: e.op,
      summary: e.summary,
      ...(tableOfEntry(e) !== undefined ? { table: tableOfEntry(e)! } : {}),
      executed_at: e.executed_at,
      notes_changed: e.rows.length,
      files_changed: e.creates.length + e.moves.length + e.references.length + (e.deleted?.length ?? 0),
      undone: undone.has(e.migration_id),
      ...(e.undoes !== undefined ? { undoes: e.undoes } : {}),
      files_failed: e.failed.length,
      ...(actorName(e.actor) ? { by: actorName(e.actor) } : {}),
      ...(actor ? { actor } : {}),
      ...(e.members ? { members: e.members } : {}),
      ...(batchOf.has(e.migration_id) ? { batch: batchOf.get(e.migration_id)! } : {}),
      ...(e.settings
        ? {
            settings: e.settings.map((c) => ({
              name: c.name,
              ...("before" in c ? { before: c.before } : {}),
              ...("after" in c ? { after: c.after } : {}),
              ...(c.redacted ? { redacted: true as const } : {}),
            })),
          }
        : {}),
    };
  });
  return { total, migrations };
}

/** The batch each operation ran in, by the operation's id (every journal file read). */
export async function batchMembership(app: App, settings: Settings): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const f of await journalFiles(app, settings)) {
    for (const l of parseLines((await storeRead(app, f))!)) { // listed just now
      if (l.type === "migration") for (const m of l.members ?? []) out.set(m, l.migration_id);
    }
  }
  return out;
}

/** An operation that renamed or moved tables, as the journal holds it (see {@link journalTableMoves}). */
export interface JournaledTableMoves {
  migration_id: string;
  table_moves: TableMove[];
  /** For an undo: the operation it undid. */
  undoes?: string;
  /** Whether the operation failed partway (its rollback, or a later undo, puts it back). */
  failed: boolean;
}

/**
 * The operations that renamed or moved tables (`table_moves`), oldest first, as they were
 * journaled: from the month of `fromId` on, or the whole journal without it. Named tokens catch
 * up with them at start (src/server/tokens.ts).
 */
export async function journalTableMoves(app: App, settings: Settings, fromId?: string): Promise<JournaledTableMoves[]> {
  const from = fromId === undefined ? "" : (monthOfId(fromId) ?? UNDATED);
  // By id: an entry in two files (a split that a crash cut short) is one operation. By time in each
  // month: its files are not always in order, after such a split or when an older engine went on in the first one
  const months = new Map<string, Map<string, MigrationLine>>();
  for (const f of await journalFiles(app, settings)) {
    const { month } = partOf(f);
    if (month < from) continue;
    const entries = months.get(month) ?? new Map<string, MigrationLine>();
    months.set(month, entries);
    for (const l of parseLines((await storeRead(app, f))!)) if (l.type === "migration" && l.table_moves) entries.set(l.migration_id, l); // listed just now
  }
  return [...months.values()].flatMap((entries) =>
    [...entries.values()]
      .sort((x, y) => x.executed_at.localeCompare(y.executed_at))
      .map((l) => ({ migration_id: l.migration_id, table_moves: l.table_moves!, ...(l.undoes ? { undoes: l.undoes } : {}), failed: l.failed.length > 0 })),
  );
}

/** Recent work, as `datanotes status` shows it. */
export interface JournalActivity {
  /** Operations journaled at or after `since`. */
  recent: number;
  /** The newest operation (whatever its age), null when the journal is empty. */
  last: { migration_id: string; op: string; summary: string; executed_at: string; by?: string } | null;
}

/**
 * How many operations ran since `since` (ms) and the newest one. Reads the months newest first and
 * stops at the first that holds nothing that recent once the newest operation is known.
 */
export async function journalActivity(app: App, settings: Settings, since: number): Promise<JournalActivity> {
  const files = await journalFiles(app, settings);
  // newest month first; the entries without a dated id last
  const months = [...new Set(files.map((f) => partOf(f).month).filter((m) => m !== UNDATED))].reverse().concat(UNDATED);
  /** The operations of the window, by id: one in two files (a split that a crash cut short) counts once. */
  const recent = new Set<string>();
  let last = null as MigrationLine | null;
  for (const month of months) {
    const before = recent.size;
    for (const f of files.filter((x) => partOf(x).month === month)) {
      for (const l of parseLines((await storeRead(app, f))!)) { // listed just now
        if (l.type !== "migration") continue;
        if (Date.parse(l.executed_at) >= since) recent.add(l.migration_id);
        if (!last || l.executed_at > last.executed_at) last = l;
      }
    }
    if (last && recent.size === before) break;
  }
  const by = last ? actorName(last.actor) : undefined;
  return { recent: recent.size, last: last ? { migration_id: last.migration_id, op: last.op, summary: last.summary, executed_at: last.executed_at, ...(by ? { by } : {}) } : null };
}

// --- maintenance ---

export interface CompactResult {
  kept: number;
  dropped: number;
  blobsRemoved: number;
}

/** How often the blobs are checked when no entry was dropped (a blob a crash left without its entry). */
export const BLOB_CHECK_DAYS = 7;

/** When this engine last checked the blobs against every entry, by app (ms). */
const BLOBS_CHECKED = new WeakMap<object, number>();

/** What a compaction read of a journal file: its stamp then, its lines, those it keeps. */
interface JournalPlan {
  stamp: string;
  lines: Line[];
  kept: Line[];
  dropped: number;
}

/** A store file's size and time as one string ("" when the host cannot tell: always read again). */
async function stampOf(app: App, path: string): Promise<string> {
  const s = await storeStat(app, path);
  return s ? `${s.size}/${s.mtime}` : "";
}

/** One journal file read and planned: the entries inside the retention kept, with their undo marks. */
async function planFile(app: App, path: string, cutoff: number): Promise<JournalPlan> {
  const stamp = await stampOf(app, path);
  const lines = parseLines((await storeRead(app, path)) ?? "");
  const keepIds = new Set(lines.filter((l): l is MigrationLine => l.type === "migration" && Date.parse(l.executed_at) >= cutoff).map((l) => l.migration_id));
  const kept = lines.filter((l) => keepIds.has(l.migration_id));
  return { stamp, lines, kept, dropped: lines.filter((l) => l.type === "migration").length - keepIds.size };
}

/**
 * Drop entries older than the retention and blobs no entry refers to. The files are read and the
 * work planned without the write lock (`lock`, the engine's: no write waits for the reading);
 * it is held only to apply the plan, where a file changed since it was read (an append) is read
 * again first and the blobs of the entries appended meanwhile are kept. A month after the
 * retention's first one holds only entries to keep: it is read only to check the blobs, which
 * happens when entries were dropped, at the first compaction of a run, and then every
 * {@link BLOB_CHECK_DAYS} days. `kept` counts the entries of the files read.
 */
export async function compactJournal(
  app: App,
  settings: Settings,
  now: Date = new Date(),
  lock: <T>(fn: () => Promise<T>) => Promise<T> = (fn) => fn(),
): Promise<CompactResult> {
  const cutoff = now.getTime() - settings.journalRetentionDays * 86_400_000;
  const firstMonth = new Date(cutoff).toISOString().slice(0, 7);
  const files = await journalFiles(app, settings);
  /** Files that may hold entries to drop: the undated ones may at any time. */
  const dropping = new Set(files.filter((f) => partOf(f).month === UNDATED || partOf(f).month <= firstMonth));
  const plans = new Map<string, JournalPlan>();
  for (const f of dropping) plans.set(f, await planFile(app, f, cutoff));
  const checked = BLOBS_CHECKED.get(app);
  const gc = [...plans.values()].some((p) => p.dropped > 0) || checked === undefined || now.getTime() - checked >= BLOB_CHECK_DAYS * 86_400_000;
  if (gc) for (const f of files) if (!plans.has(f)) plans.set(f, await planFile(app, f, cutoff));
  const blobs = gc ? [...(await storeList(app, blobDir(settings))).files, ...(await storeList(app, `${blobDir(settings)}/${BODIES}`)).files] : [];
  return lock(async () => {
    const res: CompactResult = { kept: 0, dropped: 0, blobsRemoved: 0 };
    const used = new Set<string>();
    // the files now (one created since the listing holds new entries only)
    const current = gc ? await journalFiles(app, settings) : [...plans.keys()];
    for (const f of current) {
      const planned = plans.get(f);
      // appended (or rewritten) since it was read: read again, now that no write runs
      const p = planned && planned.stamp !== "" && (await stampOf(app, f)) === planned.stamp ? planned : await planFile(app, f, cutoff);
      const kept = dropping.has(f) ? p.kept : p.lines;
      res.kept += kept.filter((l) => l.type === "migration").length;
      for (const l of kept) if (l.type === "migration") blobRefs(l).forEach((h) => used.add(h));
      if (!dropping.has(f)) continue;
      res.dropped += p.dropped;
      if (p.kept.length === 0) await storeRemove(app, f);
      else if (p.kept.length !== p.lines.length) await storeWrite(app, f, p.kept.map((l) => JSON.stringify(l)).join("\n") + "\n");
    }
    forgetJournalFiles(app);
    if (gc) {
      for (const b of blobs) {
        const hash = b.slice(blobDir(settings).length + 1).replace(/\.txt$/, "");
        if (used.has(hash)) continue;
        await storeRemove(app, b);
        res.blobsRemoved++;
      }
      BLOBS_CHECKED.set(app, now.getTime());
    }
    return res;
  });
}

/** What {@link splitJournal} did, in bytes (the texts moved to blobs are not in `after`). */
export interface SplitResult {
  /** The files it split. */
  files: number;
  before: number;
  after: number;
}

/** The lines of a store file. Read as bytes where the host can: a string cannot hold a file of more than 512 MB. */
async function* linesOf(app: App, path: string): AsyncGenerator<string> {
  if (!storeHoldsBinary(app)) {
    yield* (await storeReadFile(app, path)).split("\n");
    return;
  }
  const bytes = new Uint8Array((await storeReadBinary(app, path))!); // listed just now
  const utf8 = new TextDecoder();
  for (let from = 0; from < bytes.length; ) {
    const end = bytes.indexOf(10, from);
    const to = end < 0 ? bytes.length : end;
    yield utf8.decode(bytes.subarray(from, to));
    from = to + 1;
  }
}

/**
 * Split the journal files over {@link JOURNAL_FILE}: an engine before 3.12 kept a month in one file,
 * with the whole text of each note edited in it, twice an edit. The long bodies go to blobs, as
 * {@link writeJournal} puts them now, and what is left to files within the limit, an entry and its
 * undo together. Run at start, before the engine writes the journal and before the store backup commits it.
 *
 * The new files are whole and synced before the old one goes. A crash on the way leaves some
 * entries in both, which every reader takes once, and the next start ends the split.
 */
export async function splitJournal(app: App, settings: Settings): Promise<SplitResult> {
  const res: SplitResult = { files: 0, before: 0, after: 0 };
  for (const path of await journalFiles(app, settings)) {
    const stat = await storeStat(app, path);
    // a host that cannot tell a file's size has it read
    const before = stat ? stat.size : utf8Length(await storeReadFile(app, path));
    if (before <= JOURNAL_FILE.maxBytes) continue;
    const after = await splitFile(app, settings, path, before);
    if (after === null) continue;
    res.files++;
    res.before += before;
    res.after += after;
  }
  return res;
}

/** Split one file of `size` bytes ({@link splitJournal}). Returns the size of what took its place; null when nothing in it can be split or moved. */
async function splitFile(app: App, settings: Settings, path: string, size: number): Promise<number | null> {
  const { month } = partOf(path);
  const others = (await journalFiles(app, settings)).filter((f) => f !== path && partOf(f).month === month);
  /** The lines the month's other files hold: this file's too, when a crash cut its split short. */
  const elsewhere = new Set<string>();
  for (const f of others) for (const line of (await storeReadFile(app, f)).split("\n")) elsewhere.add(line);
  /** The lines by the operation they are about, in the order the operations ran. */
  const groups = new Map<string, string[]>();
  for await (const raw of linesOf(app, path)) {
    for (const l of parseLines(raw)) {
      // a body that is a reference already was written by this engine, or a later one
      const line = JSON.stringify(l.type === "migration" ? { ...l, rows: await withBodies(l.rows, (b) => (b.length >= BODY_BLOB_MIN ? putBlob(app, settings, b, BODIES) : b)) } : l);
      const group = groups.get(l.migration_id);
      if (group) group.push(line);
      else groups.set(l.migration_id, [line]);
    }
  }
  const files: { lines: string[]; bytes: number }[] = [];
  for (const lines of groups.values()) {
    if (lines.every((l) => elsewhere.has(l))) continue;
    const bytes = lines.reduce((n, l) => n + utf8Length(l) + 1, 0);
    const last = files[files.length - 1];
    if (last && last.bytes + bytes <= JOURNAL_FILE.maxBytes) {
      last.lines.push(...lines);
      last.bytes += bytes;
    } else files.push({ lines: [...lines], bytes });
  }
  const after = files.reduce((n, f) => n + f.bytes, 0);
  // one operation larger than a whole file: it stays as it is
  if (files.length === 1 && after >= size) return null;
  // the first of them last: it takes the old file's name once that is gone, the others keep theirs
  const free = Math.max(...[path, ...others].map((f) => partOf(f).part)) + 1;
  const target = (i: number) => partPath(settings, month, free + (i === 0 ? files.length : i) - 1);
  for (const [i, f] of files.entries()) await storeWrite(app, target(i), `${f.lines.join("\n")}\n`);
  await storeFlush(app);
  await storeRemove(app, path);
  if (files.length > 0) await storeRename(app, target(0), path);
  await storeFlush(app);
  forgetJournalFiles(app);
  return after;
}

/** {@link writeJournalImpl}, traced. */
export function writeJournal(...args: Parameters<typeof writeJournalImpl>): ReturnType<typeof writeJournalImpl> {
  return phase("engine.journal.append", () => writeJournalImpl(...args), { "datanotes.journal.op": args[2].op });
}
