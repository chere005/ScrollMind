// iCloud sync: Scrolls and Grids kept the same on every surface (the Mac and Windows apps, the MindSuite web tab) through the
// signed-in Apple ID's private CloudKit database. This file is the whole of the sync itself, with no platform in it: the app's main
// process (src/main/icloud-sync-service.cjs) and the web tab (seancheren.com/ScrollMind, which loads this file from the release)
// each hand it their own documents (`host`), their own way to reach CloudKit (`cloud`), a place to keep what was last synced
// (`store`), SHA-256 (`digest`) and gzip (`codec`).
//
// Records (all in the private database's default zone):
// - ScrollMindFile `smf-<40 hex of sha256("sync:" + syncId)>`, one per document. 2.3.0's fields stay, so the 2.3.0 web reader still
//   opens a copy: path, bytes, modified, sha256, format and the .sm itself as `file` or ordered 12 MiB `parts` (written by a
//   desktop app; a revision made on the web carries none until a desktop completes it). The sync adds: syncId, kind, name,
//   revision, content (SHA-256 of the writing, not the view), deleted (1 = tombstone, no assets), device, snapshot (the document
//   as gzip'd JSON in ordered 12 MiB assets), encoding, payloadBytes, payloadSha, smRevision (the revision `file`/`parts` hold).
// - ScrollMindSync `scrollmind-sync`: the list of documents ({format, files: [{id, record, kind, name, revision, content,
//   deleted, modified, device, sm, smBytes}]}), so nothing has to be queried. Merged by revision, written with its change tag.
// - ScrollMindIndex `scrollmind-index`: 2.3.0's list ({format: 1, files: [[path, record, size, mtime]]}), rewritten from the sync
//   list for readers that only know it; it names only documents whose record holds a current .sm.
//
// Every write of a document record names the recordChangeTag this device last saw, so CloudKit refuses it if another device wrote
// in between; the refusal is a conflict, handled by reading the record again. When a document changed on two devices since they
// last agreed, both are kept: this device's stays as it is and goes up, and the other device's arrives beside it as a new
// document named "<name> (from <device>, <date>)", and the person is told. A document deleted here that changed elsewhere comes
// back; one deleted elsewhere that changed here goes up again. Nothing is ever overwritten without its ink being somewhere.

export const SYNC_FORMAT = 1;
export const LEGACY_FORMAT = 1;
export const FILE_TYPE = 'ScrollMindFile';
export const SYNC_TYPE = 'ScrollMindSync';
export const SYNC_INDEX = 'scrollmind-sync';
export const LEGACY_TYPE = 'ScrollMindIndex';
export const LEGACY_INDEX = 'scrollmind-index';
export const PART_BYTES = 12 * 1024 * 1024;
export const PAYLOAD_LIMIT = 240 * 1024 * 1024;
export const MAX_PARTS = 20;
/** Settings that belong to the pen in hand, not to the writing: never compared, never taken from another device. */
export const TOOL_SETTINGS = Object.freeze(['color', 'width', 'penType', 'palette']);
const KINDS = new Set(['scroll', 'grid']);
const RETRIES = 3;
const BATCH = 100;
const encoder = new TextEncoder();

/** JSON with object keys sorted, so equal writing always has equal text. */
export function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((item) => (item === undefined ? 'null' : canonical(item))).join(',')}]`;
  return `{${Object.keys(value).filter((key) => value[key] !== undefined).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}

/** The writing in a snapshot: ink, markers, shapes and the document's own settings; not the view or the pen in hand. */
export function contentOf(snapshot) {
  const settings = { ...(snapshot?.settings || {}) };
  for (const key of TOOL_SETTINGS) delete settings[key];
  const diagram = snapshot?.diagram;
  const hasDiagram = diagram && ((diagram.nodes?.length ?? 0) || (diagram.connections?.length ?? 0));
  return {
    strokes: (snapshot?.strokes || []).map(({ id, color, width, points, penType }) => ({ id, color, width, points: (points || []).map(({ x, y, p }) => ({ x, y, p })), penType })),
    markers: (snapshot?.markers || []).map(({ id, y, label, kind }) => ({ id, y, label, kind })),
    settings,
    diagram: hasDiagram ? diagram : null,
  };
}

/** Nothing written yet: such a document is not sent until it has something in it. */
export const isEmpty = (snapshot) => !(snapshot?.strokes?.length || snapshot?.markers?.length || snapshot?.diagram?.nodes?.length);

/** The remote writing put into a local document: its own view and pen settings stay. */
export function mergeIncoming(remote, local) {
  const settings = { ...(remote.settings || {}) };
  for (const key of TOOL_SETTINGS) { delete settings[key]; if (local?.settings?.[key] !== undefined) settings[key] = local.settings[key]; }
  return { ...remote, settings, view: local?.view ?? remote.view ?? {} };
}

/** Record name of a synced document. 2.3.0 readers accept only `smf-` and 40 hex digits. */
export async function recordNameFor(syncId, digest) {
  return `smf-${(await digest(encoder.encode(`sync:${syncId}`))).slice(0, 40)}`;
}

/** The name of the other device's copy kept beside a document both devices changed. */
export function conflictName(name, device, when = Date.now()) {
  const date = new Date(when);
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = Number.isFinite(date.getTime()) ? `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}.${pad(date.getMinutes())}` : 'earlier';
  const from = String(device || 'another device').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 32) || 'another device';
  const tail = ` (from ${from}, ${stamp})`;
  const base = String(name || 'Scroll').replace(/[\x00-\x1f\x7f]/g, ' ').trim() || 'Scroll';
  return `${base.slice(0, Math.max(1, 80 - tail.length)).trim()}${tail}`.slice(0, 80);
}

/** A file name 2.3.0's reader accepts for the legacy list. */
const safeName = (name, fallback) => (typeof name === 'string' ? name : '').replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, '-').replace(/^[.\s]+|\s+$/g, '').slice(0, 80) || fallback;
export const legacyPath = (kind, name) => `${kind === 'grid' ? 'Grids' : 'Scrolls'}/${safeName(name, kind === 'grid' ? 'Grid' : 'Scroll')}.sm`;

/** The sync list, read from its record: entries by document id. Anything malformed is left out; a newer format is refused. */
export function parseSyncIndex(text) {
  let parsed;
  try { parsed = JSON.parse(String(text ?? '')); } catch { throw Object.assign(new Error('The iCloud sync list is damaged.'), { code: 'DAMAGED' }); }
  if (!parsed || !Array.isArray(parsed.files)) throw Object.assign(new Error('The iCloud sync list is damaged.'), { code: 'DAMAGED' });
  if (parsed.format !== SYNC_FORMAT) throw Object.assign(new Error('The iCloud sync list comes from a newer ScrollMind. Update ScrollMind to sync.'), { code: 'NEWER' });
  const entries = new Map();
  for (const entry of parsed.files) {
    if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(entry.id)) continue;
    if (typeof entry.record !== 'string' || !/^smf-[0-9a-f]{40}$/.test(entry.record) || !KINDS.has(entry.kind)) continue;
    if (!Number.isSafeInteger(entry.revision) || entry.revision < 1) continue;
    entries.set(entry.id, {
      id: entry.id, record: entry.record, kind: entry.kind, name: typeof entry.name === 'string' ? entry.name.slice(0, 80) : '',
      revision: entry.revision, content: typeof entry.content === 'string' ? entry.content : '', deleted: entry.deleted === true,
      modified: Number(entry.modified) || 0, device: typeof entry.device === 'string' ? entry.device.slice(0, 64) : '',
      sm: entry.sm === true, smBytes: Number(entry.smBytes) || 0,
    });
  }
  return entries;
}

export function serializeSyncIndex(entries) {
  const files = [...entries.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return JSON.stringify({ format: SYNC_FORMAT, files });
}

/** 2.3.0's list from the sync list: live documents whose record holds a current .sm, one path each. */
export function legacyIndex(entries) {
  const taken = new Set();
  const files = [];
  for (const entry of [...entries.values()].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    if (entry.deleted || !entry.sm) continue;
    let rel = legacyPath(entry.kind, entry.name);
    if (taken.has(rel.toLowerCase())) rel = rel.replace(/\.sm$/, ` (${entry.id.slice(0, 8)}).sm`);
    taken.add(rel.toLowerCase());
    files.push([rel, entry.record, entry.smBytes, entry.modified]);
  }
  files.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify({ format: LEGACY_FORMAT, files });
}

const fresh = (appleId) => ({ format: SYNC_FORMAT, appleId, docs: {}, keys: {}, legacyRemove: [], last: null, conflicts: [] });
/** Tombstones leave the sync list after this long (their records stay, so a device that knew the document still learns of it). */
export const TOMBSTONE_MS = 90 * 24 * 60 * 60 * 1000;
const STATE_FORMAT = 2;
const accountKey = (appleId) => `id:${appleId}`;
const isState = (value) => Boolean(value && typeof value === 'object' && typeof value.docs === 'object' && value.docs && typeof value.keys === 'object' && value.keys);
/**
 * What the sync remembers, kept for every Apple ID that has synced here, never wiped by signing out: signing back in (or a
 * lapsed web session) carries on from what was last agreed instead of sending and fetching everything again as new documents.
 * `current` is the Apple ID signed in now (null once signed out). A 2.4 pre-release state (one Apple ID's, at the top) is adopted.
 */
function readAll(loaded) {
  if (loaded && loaded.format === STATE_FORMAT && loaded.accounts && typeof loaded.accounts === 'object') {
    return { format: STATE_FORMAT, current: typeof loaded.current === 'string' ? loaded.current : null, accounts: loaded.accounts };
  }
  if (isState(loaded) && typeof loaded.appleId === 'string') return { format: STATE_FORMAT, current: loaded.appleId, accounts: { [accountKey(loaded.appleId)]: loaded } };
  return { format: STATE_FORMAT, current: null, accounts: {} };
}

function split(bytes, size = PART_BYTES) {
  const parts = [];
  for (let offset = 0; offset < bytes.length; offset += size) parts.push(bytes.subarray(offset, offset + size));
  return parts.length ? parts : [bytes];
}

/** A refusal from CloudKit because the record changed (or already exists) since this device last read it. */
export const isConflict = (error) => Boolean(error?.conflict) || /CONFLICT|EXISTS|OP_LOCK/.test(String(error?.code ?? ''));
/**
 * CloudKit refusing a record type or field its schema does not have (a development schema is not made by these saves). A record
 * that is not there (NOT_FOUND: record not found) is not one.
 */
export const isSchemaError = (error) => {
  const code = String(error?.code ?? '');
  const text = String(error?.message ?? error ?? '');
  return code === 'SCHEMA' || ((/NOT_FOUND|BAD_REQUEST|INVALID_ARGUMENTS/.test(code) || /NOT_FOUND|BAD_REQUEST/.test(text))
    && /record[ _]?type|unknown field|no such field|field .*(not found|does not exist)|cannot create new (type|field)|schema/i.test(text));
};
/**
 * What the sync window says about a missing schema, in plain words; CloudKit's own words go to the log only. partly: the pass
 * had already saved, deleted or written something before the refusal, so "nothing was changed" would not be true.
 */
export function schemaMessage(error, { partly = false } = {}) {
  const text = String(error?.message ?? error ?? '');
  const named = /record[ _]?type with name '([^']+)'/i.exec(text) || /(?:field|type) '([^']+)'/i.exec(text);
  const lead = `ScrollMind's storage in iCloud is not set up yet${named ? ` (iCloud has no “${named[1]}”)` : ''}.`;
  return partly
    ? `${lead} Sync stopped partway: what it did before that is kept, and the rest waits until it is set up.`
    : `${lead} Nothing was changed here or in iCloud; sync starts once it is set up.`;
}

/**
 * The sync. host: list() → [{key, kind, name, deleted?}]; fingerprint?(key) → string|null (cheap "has it changed" check);
 * read(key) → snapshot; create({kind, name, snapshot}) → key (a closed document); replace(key, {snapshot, name}, {fingerprint})
 * (refuses with code LOCAL_CHANGED when the fingerprint moved); rename(key, name); remove(key) (recoverable);
 * smFile?(key) → .sm bytes (desktop only); notify?({changed, created, removed, conflicts}).
 * cloud: appleId(); fetch(names, keys?) → Map name → {name, tag, fields, assets: {field: [url]}}; download(urls, size) → bytes;
 * save(record, {mode: 'create'|'replace'|'update'|'force', tag}) → new tag (throws a conflict, see isConflict); remove(names).
 * store: load() → state | null; save(state). digest(bytes) → hex SHA-256. codec: encode(text) → {bytes, encoding}; decode(bytes, encoding) → text.
 */
export function createSync({ host: givenHost, cloud: givenCloud, store, digest, codec, validate = (value) => value, device = '', now = () => Date.now(), log = () => {}, legacyRemove = [], partBytes = PART_BYTES } = {}) {
  if (!givenHost || !givenCloud || !store || !digest || !codec) throw new Error('iCloud sync needs its documents, CloudKit, its state, SHA-256 and gzip.');
  // Every save, delete and local write that succeeds is counted, so a pass stopped by a missing schema knows whether it changed anything.
  let writes = 0;
  const counting = (target, names) => new Proxy(target, {
    get(object, prop, receiver) {
      const value = Reflect.get(object, prop, receiver);
      if (!names.includes(prop) || typeof value !== 'function') return value;
      return async (...args) => { const out = await value.apply(object, args); writes++; return out; };
    },
  });
  const cloud = counting(givenCloud, ['save', 'remove']);
  const host = counting(givenHost, ['create', 'replace', 'rename', 'remove']);
  const hashOf = async (snapshot) => digest(encoder.encode(canonical(contentOf(validate(snapshot)))));
  let state = null;
  let all = null;
  let passId = null;   // the Apple ID this pass began with: every CloudKit call names it, so a switch mid-pass writes nothing into the other
  let pendingLegacy = [...legacyRemove];

  async function loadAll() {
    let loaded = null;
    try { loaded = await store.load(); } catch { loaded = null; }
    return readAll(loaded);
  }
  async function loadState(appleId) {
    all = await loadAll();
    let loaded = all.accounts[accountKey(appleId)];
    if (!isState(loaded) || loaded.format !== SYNC_FORMAT || loaded.appleId !== appleId) loaded = fresh(appleId);   // an Apple ID new here
    all.current = appleId;
    if (!Array.isArray(loaded.legacyRemove)) loaded.legacyRemove = [];
    if (!Array.isArray(loaded.conflicts)) loaded.conflicts = [];
    delete loaded.legacyDigest;
    if (pendingLegacy.length) { loaded.legacyRemove = [...new Set([...loaded.legacyRemove, ...pendingLegacy])]; pendingLegacy = []; }
    return loaded;
  }
  const persist = () => { all.accounts[accountKey(state.appleId)] = state; return store.save(all); };
  const pass = () => ({ appleId: passId });

  /** The sync list and 2.3.0's list, as iCloud has them now. */
  async function readIndex() {
    const got = await cloud.fetch([SYNC_INDEX, LEGACY_INDEX], ['entries', 'files'], pass());
    const found = got.get(SYNC_INDEX);
    const legacy = got.get(LEGACY_INDEX);
    const legacyText = typeof legacy?.fields?.files === 'string' ? legacy.fields.files : null;
    if (!found) return { entries: new Map(), tag: null, legacyText };
    return { entries: parseSyncIndex(found.fields?.entries), tag: found.tag, legacyText };
  }

  async function fetchRecords(names) {
    const out = new Map();
    for (let i = 0; i < names.length; i += BATCH) {
      const got = await cloud.fetch(names.slice(i, i + BATCH), ['syncId', 'kind', 'name', 'revision', 'content', 'deleted', 'device', 'modified', 'encoding', 'payloadBytes', 'payloadSha', 'smRevision', 'bytes', 'snapshot'], pass());
      for (const [name, record] of got) out.set(name, record);
    }
    return out;
  }

  /** A record's sync facts; null for a 2.3.0 record that never carried them. */
  function remoteOf(record) {
    if (!record) return null;
    const f = record.fields || {};
    if (typeof f.syncId !== 'string' || !KINDS.has(f.kind)) return null;
    return {
      tag: record.tag, syncId: f.syncId, kind: f.kind, name: typeof f.name === 'string' ? f.name : '', revision: Number(f.revision) || 0,
      content: typeof f.content === 'string' ? f.content : '', deleted: Number(f.deleted) === 1, device: typeof f.device === 'string' ? f.device : '',
      modified: Number(f.modified) || 0, encoding: f.encoding, payloadBytes: Number(f.payloadBytes), payloadSha: f.payloadSha,
      smRevision: Number(f.smRevision) || 0, smBytes: Number(f.bytes) || 0, urls: record.assets?.snapshot || [],
    };
  }

  async function downloadSnapshot(remote) {
    if (!Number.isSafeInteger(remote.payloadBytes) || remote.payloadBytes < 0 || remote.payloadBytes > PAYLOAD_LIMIT) throw new Error('This document is too large to sync.');
    if (!remote.urls.length || remote.urls.length > Math.max(MAX_PARTS, Math.ceil(PAYLOAD_LIMIT / partBytes))) throw new Error('The iCloud copy is incomplete.');
    const bytes = await cloud.download(remote.urls, remote.payloadBytes);
    if (bytes.length !== remote.payloadBytes) throw new Error('iCloud did not send the whole document.');
    if (await digest(bytes) !== remote.payloadSha) throw new Error('The iCloud copy failed its checksum.');
    const snapshot = validate(JSON.parse(await codec.decode(bytes, remote.encoding)));
    return snapshot;
  }

  /** The record for this device's version of a document. */
  async function recordFor(doc, snapshot, { syncId, record, revision, content, deleted = false, fingerprint = null }) {
    const fields = {
      syncId, kind: doc.kind, name: doc.name, revision, content, deleted: deleted ? 1 : 0, device: String(device).slice(0, 64),
      modified: now(), format: LEGACY_FORMAT, path: legacyPath(doc.kind, doc.name), sync: SYNC_FORMAT,
    };
    const assets = {};
    let sm = null;
    if (!deleted) {
      const { bytes, encoding } = await codec.encode(JSON.stringify(snapshot));
      if (bytes.length > PAYLOAD_LIMIT) throw new Error(`${doc.name} is too large to sync.`);
      Object.assign(fields, { encoding, payloadBytes: bytes.length, payloadSha: await digest(bytes) });
      assets.snapshot = { list: true, items: split(bytes, partBytes).map((part, index) => ({ bytes: part, name: `snapshot-${index}` })) };
      sm = await smAssets(doc, fields, assets, revision, fingerprint);
    }
    return { record: { recordType: FILE_TYPE, recordName: record, fields, assets }, sm };
  }

  /**
   * The .sm 2.3.0 readers open, when this host can write one. It is read from disk, so it goes with the revision only when the
   * document is still as it was when that revision's writing was read (`fingerprint`); otherwise none now, and a later pass adds it.
   */
  async function smAssets(doc, fields, assets, revision, fingerprint = null) {
    if (!host.smFile) return null;
    const same = async () => fingerprint == null || !host.fingerprint || (await host.fingerprint(doc.key)) === fingerprint;
    let bytes;
    try {
      if (!(await same())) return null;
      bytes = await host.smFile(doc.key);
      if (!(await same())) return null;
    } catch (error) { log(`no .sm for ${doc.name}: ${error?.message ?? error}`); return null; }
    if (!bytes || bytes.length > PAYLOAD_LIMIT) return null;
    Object.assign(fields, { bytes: bytes.length, sha256: await digest(bytes), smRevision: revision });
    if (bytes.length <= partBytes) assets.file = { list: false, items: [{ bytes, name: `${safeName(doc.name, 'Scroll')}.sm` }] };
    else assets.parts = { list: true, items: split(bytes, partBytes).map((part, index) => ({ bytes: part, name: `part-${index}` })) };
    return { bytes: bytes.length };
  }

  function entryFor(syncId, doc) {
    return {
      id: syncId, record: doc.record, kind: doc.kind, name: doc.name, revision: doc.revision, content: doc.remoteContent ?? doc.content,
      deleted: Boolean(doc.deleted), modified: doc.modified || 0, device: doc.device || '', sm: doc.sm === doc.revision && !doc.deleted, smBytes: doc.smBytes || 0,
    };
  }

  /** One pass over every document. Returns what happened; throws only when iCloud cannot be reached at all. */
  async function run() {
    const appleId = await cloud.appleId();
    if (!appleId) return { signedIn: false };
    passId = appleId;
    state = await loadState(appleId);
    const result = { signedIn: true, sent: 0, received: 0, removed: 0, conflicts: [], errors: [] };
    const changed = new Set();
    const created = new Set();
    const removed = new Set();
    const touched = new Map();   // syncId → index entry written this pass
    let stop = null;   // the schema lacks what a save needs: nothing more is saved or deleted this pass
    const writesBefore = writes;
    const fail = (what, error) => {
      const message = `${what}: ${error?.message ?? error}`;
      log(message);
      if (isSchemaError(error)) stop ??= schemaMessage(error, { partly: writes > writesBefore });
      else result.errors.push(message);
    };

    const index = await readIndex();
    const locals = new Map();
    // A list the host cannot read (a damaged or newer workspace) fails the pass: it never reads as every document deleted.
    for (const doc of await host.list()) if (doc && typeof doc.key === 'string' && KINDS.has(doc.kind)) locals.set(doc.key, doc);
    // Forget mappings to keys that point at another syncId (a key reused) and keys mapped twice.
    for (const [key, syncId] of Object.entries(state.keys)) if (state.docs[syncId]?.key !== key) delete state.keys[key];

    /** What this device has of a document now: present?, content hash, name, snapshot (only read when needed). */
    async function localOf(key, known) {
      const doc = locals.get(key);
      // Only a document marked deleted is deleted. One the host no longer lists, or cannot read now (a file iCloud Drive's
      // Optimize Storage moved out, the folder elsewhere), is unavailable: left alone this pass, never sent as a deletion.
      if (!doc) return { present: false, unavailable: true };
      if (doc.deleted) return { present: false };
      if (doc.unavailable) return { present: false, unavailable: true };
      const fingerprint = host.fingerprint ? await host.fingerprint(key) : null;
      if (known && fingerprint != null && fingerprint === known.fingerprint) {
        return { present: true, doc, fingerprint, hash: known.content, changed: false, nameChanged: doc.name !== known.name };
      }
      const snapshot = await host.read(key);
      const hash = await hashOf(snapshot);
      return { present: true, doc, fingerprint, snapshot, hash, changed: !known || hash !== known.content, nameChanged: !known || doc.name !== known.name };
    }

    /** A local document new to iCloud: it goes up under a new id. */
    async function mint(key, doc) {
      const syncId = globalThis.crypto.randomUUID();
      state.docs[syncId] = { key, kind: doc.kind, name: doc.name, record: await recordNameFor(syncId, digest), tag: null, revision: 0, content: null, fingerprint: null, isNew: true };
      state.keys[key] = syncId;
      work.add(syncId);
      return syncId;
    }

    // Work list: every mapped document, every new local one with writing, every document the sync list names.
    const work = new Set(Object.keys(state.docs));
    const unmapped = [];
    for (const [key, doc] of locals) {
      if (doc.deleted || doc.unavailable || state.keys[key]) continue;
      try {
        const snapshot = await host.read(key);
        if (isEmpty(snapshot)) continue;
        unmapped.push({ key, doc, hash: await hashOf(snapshot) });
      } catch (error) { fail(doc.name, error); }
    }
    // A local document with exactly the writing of one iCloud already has (this device synced it before, under a state since
    // lost, or another device has the same) is that document, not a new one: adopted, so nothing is sent or fetched twice.
    for (const [syncId, entry] of index.entries) {
      if (state.docs[syncId] || entry.deleted || !entry.content) continue;
      const at = unmapped.findIndex((item) => item.doc.kind === entry.kind && item.hash === entry.content);
      if (at < 0) continue;
      const [{ key, doc, hash }] = unmapped.splice(at, 1);
      state.docs[syncId] = { key, kind: doc.kind, name: doc.name, record: entry.record, tag: null, revision: entry.revision, content: hash, remoteContent: entry.content, fingerprint: null, adopting: true };
      state.keys[key] = syncId;
      work.add(syncId);
    }
    for (const { key, doc } of unmapped) await mint(key, doc);
    for (const [syncId, entry] of index.entries) {
      const known = state.docs[syncId];
      if (known ? entry.revision !== known.revision || entry.deleted !== Boolean(known.deleted) : !entry.deleted) work.add(syncId);
    }

    // Read the records of everything that may have changed on either side.
    const recordNames = new Map();
    const looks = new Map();
    for (const syncId of work) {
      const known = state.docs[syncId];
      const entry = index.entries.get(syncId);
      const name = known?.record ?? entry?.record;
      if (!name) continue;
      recordNames.set(syncId, name);
      try {
        const local = known ? await localOf(known.key, known) : { present: false };
        if (known && local.present && !local.changed && local.fingerprint != null) known.fingerprint = local.fingerprint;
        looks.set(syncId, local);
        const needs = !known || known.isNew || !known.tag || local.changed || local.nameChanged || !local.present || !entry
          || entry.revision !== known.revision || (host.smFile && known.sm !== known.revision);
        if (!needs || local.unavailable) work.delete(syncId);
      } catch (error) { work.delete(syncId); fail(known?.name ?? syncId, error); }
    }
    const records = await fetchRecords([...work].map((syncId) => recordNames.get(syncId)).filter(Boolean));

    for (const syncId of work) {
      if (stop) break;
      let attempt = 0;
      let record = records.get(recordNames.get(syncId));
      let local = looks.get(syncId);
      for (;;) {
        try {
          const outcome = await step(syncId, record, local);
          if (outcome) {
            if (outcome.changed) changed.add(outcome.changed);
            if (outcome.created) created.add(outcome.created);
            if (outcome.removed) removed.add(outcome.removed);
            if (outcome.conflict) result.conflicts.push(outcome.conflict);
            if (outcome.sent) result.sent++;
            if (outcome.received) result.received++;
            if (outcome.removed) result.removed++;
            if (outcome.extra) work.add(outcome.extra);   // the other device's copy, new here: sent in this same pass
          }
          break;
        } catch (error) {
          if ((isConflict(error) || error?.code === 'LOCAL_CHANGED') && ++attempt < RETRIES) {
            record = (await fetchRecords([recordNames.get(syncId) ?? state.docs[syncId]?.record])).get(recordNames.get(syncId) ?? state.docs[syncId]?.record);
            const known = state.docs[syncId];
            local = known ? await localOf(known.key, known) : { present: false };
            continue;
          }
          fail(state.docs[syncId]?.name ?? index.entries.get(syncId)?.name ?? syncId, error);
          break;
        }
      }
      await persist();
    }

    /** One document: decide, act, remember. */
    async function step(syncId, record, local) {
      const known = state.docs[syncId];
      const remote = remoteOf(record);
      if (!known) {
        // New elsewhere: bring it here.
        if (!remote || remote.deleted || remote.syncId !== syncId) return null;
        const snapshot = await downloadSnapshot(remote);
        const key = await host.create({ kind: remote.kind, name: remote.name || (remote.kind === 'grid' ? 'Grid' : 'Scroll'), snapshot });
        const fingerprint = host.fingerprint ? await host.fingerprint(key) : null;
        state.docs[syncId] = { key, kind: remote.kind, name: remote.name, record: record.name, tag: remote.tag, revision: remote.revision, content: await hashOf(await host.read(key)), remoteContent: remote.content, fingerprint, modified: remote.modified, device: remote.device, sm: remote.smRevision, smBytes: remote.smBytes };
        state.keys[key] = syncId;
        locals.set(key, { key, kind: remote.kind, name: remote.name });
        touched.set(syncId, entryFor(syncId, state.docs[syncId]));
        return { created: key, received: true };
      }
      if (!local) local = await localOf(known.key, known);
      if (local.unavailable) { log(`${known.name} is not on this device right now; left as it is`); return null; }
      if (local.present && !local.snapshot && (local.changed || known.isNew)) local = { ...local, snapshot: await host.read(known.key) };

      if (known.adopting) {
        delete known.adopting;
        const live = remote && !remote.deleted && remote.syncId === syncId;
        if (!live || !local.present || remote.content !== local.hash) {
          // Not the same writing after all: this one goes up as its own, and iCloud's (if any) comes here as its own.
          forget(syncId);
          const extra = local.present ? await mint(known.key, local.doc) : null;
          const out = live ? await step(syncId, record, null) : null;
          return { ...(out || {}), ...(extra ? { extra } : {}) };
        }
        adopt(known, remote, { content: local.hash, fingerprint: local.fingerprint, name: remote.name });
        if (local.doc.name !== remote.name) await host.rename(known.key, remote.name);
        touched.set(syncId, entryFor(syncId, known));
        if (host.smFile && remote.smRevision !== remote.revision) await complete(syncId, known, remote).catch((error) => { if (!isConflict(error)) throw error; });
        return local.doc.name !== remote.name ? { changed: known.key } : null;
      }

      if (!remote) {
        // Never sent, or its record is gone from iCloud: a document still here goes (back) up; one gone here is forgotten.
        if (!local.present) { forget(syncId); return null; }
        return upload(syncId, known, local, null, 'create');
      }
      const remoteChanged = remote.tag !== known.tag;
      if (!local.present) {
        // Deleted here; elsewhere at most renamed or given its .sm since (the writing unchanged): the deletion stands.
        if (!remoteChanged || (!remote.deleted && remote.content === (known.remoteContent ?? known.content))) {
          if (remote.deleted) { forget(syncId); return null; }
          // Deleted here: leave a tombstone so the others delete it too.
          const { record: tomb } = await recordFor({ key: known.key, kind: known.kind, name: known.name }, null, { syncId, record: known.record, revision: remote.revision + 1, content: '', deleted: true });
          const tag = await cloud.save(tomb, { mode: 'replace', tag: remote.tag, ...pass() });
          Object.assign(known, { tag, revision: remote.revision + 1, deleted: true, modified: tomb.fields.modified, device: tomb.fields.device, sm: 0 });
          touched.set(syncId, entryFor(syncId, known));
          forget(syncId);
          return null;
        }
        if (remote.deleted) { forget(syncId); return null; }
        // Deleted here but written to elsewhere since: the writing comes back.
        const snapshot = await downloadSnapshot(remote);
        const key = await host.create({ kind: remote.kind, name: remote.name, snapshot });
        delete state.keys[known.key];
        adopt(known, remote, { key, content: await hashOf(await host.read(key)), fingerprint: host.fingerprint ? await host.fingerprint(key) : null, name: remote.name });
        state.keys[key] = syncId;
        touched.set(syncId, entryFor(syncId, known));
        return { created: key, received: true };
      }

      if (!remoteChanged) {
        if (local.changed || local.nameChanged || known.isNew) return upload(syncId, known, local, remote, 'replace');
        if (host.smFile && remote.smRevision !== remote.revision && !remote.deleted) return complete(syncId, known, remote);
        touched.set(syncId, entryFor(syncId, known));
        return null;
      }
      if (remote.deleted) {
        if (local.changed) return upload(syncId, known, local, remote, 'replace');   // deleted elsewhere, written here: it stays
        await host.remove(known.key, { fingerprint: local.fingerprint });
        forget(syncId);
        return { removed: known.key };
      }
      const remoteContentChanged = remote.content !== (known.remoteContent ?? known.content);
      const remoteRenamed = remote.name !== known.name;
      if (!local.changed || local.hash === remote.content) {
        // Only the other side wrote (or both wrote the same): take theirs; a name changed only here stays.
        const name = local.nameChanged && !known.isNew ? local.doc.name : remote.name;
        let content = local.hash;
        let fingerprint = local.fingerprint;
        if (remoteContentChanged && local.hash !== remote.content) {
          const incoming = await downloadSnapshot(remote);
          const mine = local.snapshot ?? await host.read(known.key);
          // Refused (LOCAL_CHANGED) if written here since it was read; only scrolling or the pen since does not count, and the
          // view and pen in the document at that moment are the ones kept.
          await host.replace(known.key, { snapshot: mergeIncoming(incoming, mine), name }, {
            fingerprint: local.fingerprint,
            unchanged: async (current) => (await hashOf(current)) === local.hash,
            merge: (current) => mergeIncoming(incoming, current),
          });
          content = await hashOf(await host.read(known.key));
          fingerprint = host.fingerprint ? await host.fingerprint(known.key) : null;
        } else if (name !== local.doc.name) await host.rename(known.key, name);
        adopt(known, remote, { content, fingerprint, name: remote.name });
        delete known.isNew;
        touched.set(syncId, entryFor(syncId, known));
        const out = { changed: known.key, received: remoteContentChanged || remoteRenamed };
        if (name !== remote.name) { known.name = remote.name; return { ...out, ...(await upload(syncId, known, { ...local, doc: { ...local.doc, name }, hash: content, fingerprint, snapshot: undefined, nameChanged: true }, remote, 'replace')) }; }
        if (host.smFile && remote.smRevision !== remote.revision) await complete(syncId, known, remote).catch((error) => { if (!isConflict(error)) throw error; });
        return out;
      }
      if (!remoteContentChanged) {
        // Renamed elsewhere, written here: keep both changes.
        const name = local.nameChanged ? local.doc.name : remote.name;
        if (name !== local.doc.name) await host.rename(known.key, name);
        return upload(syncId, known, { ...local, doc: { ...local.doc, name } }, remote, 'replace');
      }
      // Written on both: keep both. The other device's version arrives beside this one under its own name, and this one goes up.
      const incoming = await downloadSnapshot(remote);
      const copyName = conflictName(remote.name, remote.device, remote.modified);
      const key = await host.create({ kind: remote.kind, name: copyName, snapshot: incoming });
      locals.set(key, { key, kind: remote.kind, name: copyName });
      const copyId = globalThis.crypto.randomUUID();
      state.docs[copyId] = { key, kind: remote.kind, name: copyName, record: await recordNameFor(copyId, digest), tag: null, revision: 0, content: null, fingerprint: null, isNew: true };
      state.keys[key] = copyId;
      const conflict = { name: local.doc.name, copy: copyName, kind: remote.kind, device: remote.device, at: now() };
      state.conflicts = [...state.conflicts, conflict].slice(-20);
      log(`conflict: ${local.doc.name} changed here and on ${remote.device || 'another device'}; theirs kept as ${copyName}`);
      // Their version is kept here now: this document's base moves to it, so an upload that fails is retried later as a plain
      // upload over it, never as another copy of the same version.
      Object.assign(known, { tag: remote.tag, revision: remote.revision, remoteContent: remote.content });
      await persist();
      const sent = await upload(syncId, known, local, remote, 'replace');
      return { ...sent, created: key, conflict, extra: copyId };
    }

    function adopt(known, remote, { key = known.key, content, fingerprint, name }) {
      Object.assign(known, { key, kind: remote.kind, name, tag: remote.tag, revision: remote.revision, content, remoteContent: remote.content, fingerprint, deleted: false, modified: remote.modified, device: remote.device, sm: remote.smRevision, smBytes: remote.smBytes });
    }

    function forget(syncId) {
      const known = state.docs[syncId];
      if (known && state.keys[known.key] === syncId) delete state.keys[known.key];
      delete state.docs[syncId];
    }

    /** Send this device's version, over the version it last saw (`remote`), or as a new record. */
    async function upload(syncId, known, local, remote, mode) {
      const snapshot = local.snapshot ?? await host.read(known.key);
      const content = local.hash ?? await hashOf(snapshot);
      const doc = { key: known.key, kind: known.kind, name: local.doc.name };
      const revision = (remote?.revision ?? known.revision ?? 0) + 1;
      const { record, sm } = await recordFor(doc, snapshot, { syncId, record: known.record, revision, content, fingerprint: local.fingerprint });
      const tag = await cloud.save(record, remote ? { mode, tag: remote.tag, ...pass() } : { mode: 'create', ...pass() });
      Object.assign(known, { name: doc.name, tag, revision, content, remoteContent: content, fingerprint: local.fingerprint ?? (host.fingerprint ? await host.fingerprint(known.key) : null), deleted: false, modified: record.fields.modified, device: record.fields.device, sm: sm ? revision : 0, smBytes: sm?.bytes ?? 0 });
      delete known.isNew;
      touched.set(syncId, entryFor(syncId, known));
      return { sent: true };
    }

    /** A revision written where no .sm can be made (the web) gets one here, so 2.3.0 readers can open it; the writing is unchanged. */
    async function complete(syncId, known, remote) {
      const fields = {};
      const assets = {};
      if (known.content !== remote.content) { touched.set(syncId, entryFor(syncId, known)); return null; }   // not that revision's writing here
      const sm = await smAssets({ key: known.key, kind: known.kind, name: known.name }, fields, assets, remote.revision, known.fingerprint ?? null);
      if (!sm) { touched.set(syncId, entryFor(syncId, known)); return null; }
      const tag = await cloud.save({ recordType: FILE_TYPE, recordName: known.record, fields: { ...fields, format: LEGACY_FORMAT, path: legacyPath(known.kind, known.name) }, assets }, { mode: 'update', tag: remote.tag, ...pass() });
      Object.assign(known, { tag, sm: remote.revision, smBytes: sm.bytes });
      touched.set(syncId, entryFor(syncId, known));
      return null;
    }

    // The schema lacks what the saves need: the sync lists are not written either, and the window says so in plain words.
    if (stop) return finish();

    // The sync list: merge what this pass learned (by revision) and save it over the version read, again if another device saved first.
    let merged = index.entries;
    for (const [syncId, known] of Object.entries(state.docs)) if (!known.isNew && known.tag && !touched.has(syncId)) touched.set(syncId, entryFor(syncId, known));
    let current = index;
    for (let attempt = 0; attempt < 5; attempt++) {
      merged = new Map(current.entries);
      let dirty = false;
      for (const [syncId, entry] of touched) {
        const there = merged.get(syncId);
        if (!there || there.revision < entry.revision || (there.revision === entry.revision && canonical(there) !== canonical(entry) && (entry.sm || !there.sm))) { merged.set(syncId, entry); dirty = true; }
      }
      // Old tombstones leave the list, so it never outgrows a record; the tombstone records themselves stay.
      for (const [syncId, entry] of merged) if (entry.deleted && entry.modified && now() - entry.modified > TOMBSTONE_MS) { merged.delete(syncId); dirty = true; }
      if (!dirty) break;
      try {
        await cloud.save({ recordType: SYNC_TYPE, recordName: SYNC_INDEX, fields: { entries: serializeSyncIndex(merged), written: now(), app: String(device).slice(0, 64) }, assets: {} }, current.tag ? { mode: 'replace', tag: current.tag, ...pass() } : { mode: 'create', ...pass() });
        break;
      } catch (error) {
        if (!isConflict(error) || attempt === 4) { fail('the iCloud sync list', error); merged = null; break; }
        current = await readIndex();
      }
    }

    // 2.3.0's list, for readers that only know it, whenever iCloud's differs from it (a 2.3.0 Mac still rewrites it with only its
    // own copies), then the records 2.3.0 published from this computer, which it replaces.
    if (merged && !stop) {
      const legacy = legacyIndex(merged);
      try {
        if (legacy !== current.legacyText) {
          await cloud.save({ recordType: LEGACY_TYPE, recordName: LEGACY_INDEX, fields: { files: legacy, written: now(), app: String(device).slice(0, 64) }, assets: {} }, { mode: 'force', ...pass() });
        }
        const live = new Set([...merged.values()].map((entry) => entry.record));
        const gone = state.legacyRemove.filter((name) => /^smf-[0-9a-f]{40}$/.test(name) && !live.has(name));
        if (gone.length) await cloud.remove(gone, pass());
        state.legacyRemove = [];
      } catch (error) {
        // The 2.3.0 list is only for 2.3.0 readers: a container without its type (a fresh one, MindSuite Desktop's) still syncs.
        if (isSchemaError(error)) log(`the 2.3.0 list: ${error?.message ?? error}`);
        else fail('the 2.3.0 list', error);
      }
    }

    return finish();

    /** The end of a pass. A missing schema leads what the window shows, and the pass counts as waiting for it. */
    async function finish() {
      if (stop) { result.errors.unshift(stop); result.schema = true; }
      state.last = { at: now(), sent: result.sent, received: result.received, removed: result.removed, errors: result.errors.length, ...(stop ? { schema: true } : {}) };
      await persist();
      if (changed.size || created.size || removed.size || result.conflicts.length) {
        try { await host.notify?.({ changed: [...changed], created: [...created], removed: [...removed], conflicts: result.conflicts }); } catch (error) { log(`notify: ${error?.message ?? error}`); }
      }
      result.scrolls = Object.values(state.docs).filter((doc) => doc.kind === 'scroll' && !doc.deleted && doc.tag).length;
      result.grids = Object.values(state.docs).filter((doc) => doc.kind === 'grid' && !doc.deleted && doc.tag).length;
      return result;
    }
  }

  /** What a sync window shows: the signed-in Apple ID's documents. */
  async function summary() {
    const everything = await loadAll();
    const saved = everything.current ? everything.accounts[accountKey(everything.current)] : null;
    const docs = Object.values(saved?.docs || {}).filter((doc) => doc.tag && !doc.deleted);
    return {
      appleId: everything.current,
      scrolls: docs.filter((doc) => doc.kind === 'scroll').length,
      grids: docs.filter((doc) => doc.kind === 'grid').length,
      last: saved?.last ?? null,
      conflicts: Array.isArray(saved?.conflicts) ? saved.conflicts.slice(-5) : [],
    };
  }

  /**
   * Signed out: nobody is signed in now. What each Apple ID last agreed with iCloud is kept, so signing back in carries on
   * (nothing sent or fetched twice) and another Apple ID has its own. Local documents stay as they are.
   */
  async function signOut() {
    const everything = await loadAll();
    everything.current = null;
    await store.save(everything);
    state = null;
  }
  /** Was an Apple ID signed in to sync here (so it syncs from launch without asking)? */
  async function wasSignedIn() { return Boolean((await loadAll()).current); }

  return { run, summary, signOut, forget: signOut, wasSignedIn };
}

/**
 * When to sync: soon after start, a few seconds after each save settles, on an interval while signed in, and again after a
 * failure (offline included) until it catches up. One pass at a time; a change during a pass syncs again after it.
 */
export function createSyncScheduler({ run, settleMs = 8000, intervalMs = 5 * 60 * 1000, retryMs = 60 * 1000, startMs = 3000, timers = globalThis, onResult = () => {}, log = () => {} } = {}) {
  let timer = null;
  let running = null;
  let again = false;
  let stopped = true;
  let failures = 0;
  const schedule = (ms) => {
    if (stopped) return;
    timers.clearTimeout(timer);
    timer = timers.setTimeout(() => { timer = null; void now(); }, ms);
    timer?.unref?.();
  };
  async function pass() {
    let result;
    try { result = await run(); } catch (error) { result = { signedIn: null, failed: true, errors: [String(error?.message ?? error)] }; log(`sync: ${error?.message ?? error}`); }
    try { onResult(result); } catch {}
    return result;
  }
  function now() {
    if (stopped) return Promise.resolve(null);
    if (running) { again = true; return running; }
    timers.clearTimeout(timer);
    timer = null;
    running = pass().then((result) => {
      running = null;
      if (stopped) return result;
      if (again) { again = false; schedule(settleMs); }
      else if (result?.signedIn === false) failures = 0;   // nobody signed in: nothing until someone does (start() again)
      else if (result?.schema) { failures++; schedule(intervalMs); }   // waits for the schema: no fast retries
      else if (result?.failed || result?.errors?.length) { failures++; schedule(Math.min(intervalMs, retryMs * 2 ** Math.min(failures - 1, 4))); }
      else { failures = 0; schedule(intervalMs); }
      return result;
    });
    return running;
  }
  return {
    start(ms = startMs) { stopped = false; failures = 0; schedule(ms); },
    changed() { if (stopped) return; if (running) again = true; else schedule(settleMs); },
    now,
    stop() { stopped = true; again = false; timers.clearTimeout(timer); timer = null; return running ?? Promise.resolve(null); },
    busy: () => Boolean(running || timer),
    active: () => !stopped,
  };
}
