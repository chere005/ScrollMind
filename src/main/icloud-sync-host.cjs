'use strict';

// The desktop's documents as iCloud sync (src/core/icloud-sync.mjs) sees them: every Scroll and Grid in the writing folder
// (~/Documents/ScrollMind, Documents\ScrollMind on Windows), read from each workspace's list, changed only through the document
// store's own queue (src/main/documents.cjs `sync`), so a sync never races a save. Keys are "<kind>:<id>".

const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { DatabaseSync, backup } = require('node:sqlite');

const KINDS = { scroll: '', grid: 'Grids' };
const parseKey = (key) => {
  const match = /^(scroll|grid):([A-Za-z0-9-]{1,64})$/.exec(String(key));
  if (!match) throw new TypeError('Not a document of this workspace.');
  return { kind: match[1], id: match[2] };
};

// `holdShown(key)`, given by an app with a window: before the document on screen is replaced or removed, the window saves what
// it has, stops taking edits, and answers with `release(update)`, called once the store has changed (with the new version to
// show) or not. Without it (no window, tests) documents change in the store alone.
function createSyncHost({ dataDirectory, getStore, onNotify = () => {}, holdShown = null, log = () => {} }) {
  /** A workspace's list: none yet is nothing; one that cannot be read (damaged, or from a newer ScrollMind) stops the pass. */
  const readManifest = (file) => {
    let text;
    try { text = fsSync.readFileSync(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    let value;
    try { value = JSON.parse(text); } catch { throw new Error('A ScrollMind workspace list is unreadable; iCloud sync waits until ScrollMind repairs it.'); }
    if (!value || value.version !== 1 || !Array.isArray(value.scrolls)) throw new Error('A ScrollMind workspace list is from a newer ScrollMind or damaged; iCloud sync waits.');
    return value;
  };
  const sync = () => {
    const store = getStore();
    if (!store?.sync) throw new Error('The writing folder is not open yet.');
    return store.sync;
  };
  const fileOf = (key) => {
    const { kind, id } = parseKey(key);
    return id === 'main' ? path.join(dataDirectory, KINDS[kind], kind === 'grid' ? 'grid.smg' : 'scroll.sm')
      : path.join(dataDirectory, KINDS[kind], kind === 'grid' ? 'Items' : 'Scrolls', id, kind === 'grid' ? 'grid.smg' : 'scroll.sm');
  };
  /**
   * Changes with every write of the document through the store (exact, whatever the file system's clock), and when its database
   * or write-ahead log changes on disk otherwise.
   */
  async function fingerprint(key) {
    // An empty write-ahead log (opening the document to read it makes one) holds nothing: the same as none.
    const part = async (file) => { try { const stat = await fs.stat(file); return stat.size ? `${stat.size}:${stat.mtimeMs}` : '-'; } catch { return '-'; } };
    const { kind, id } = parseKey(key);
    const file = fileOf(key);
    return `${sync().writeStamp(kind, id)}/${await part(file)}/${await part(`${file}-wal`)}`;
  }
  /** Change the document on screen only while its window holds it (see holdShown); any other document directly. */
  async function whileHeld(key, change) {
    const shown = holdShown && sync().activeKey() === key;
    const release = shown ? await holdShown(key) : null;
    let update = null;
    try {
      update = await change({ guardShown: Boolean(holdShown), held: Boolean(release) });
      return update;
    } finally { await release?.(update); }
  }
  return {
    async list() {
      const out = [];
      for (const kind of Object.keys(KINDS)) {
        const manifest = readManifest(path.join(dataDirectory, KINDS[kind], 'workspace.json'));
        if (!manifest) continue;
        for (const scroll of manifest.scrolls) {
          if (!scroll || typeof scroll.id !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(scroll.id)) continue;
          const deleted = scroll.deleted === true;
          // Listed but its file is not here (iCloud Drive's Optimize Storage moved it out, leaving `.scroll.sm.icloud`): unavailable
          // for now, never a deletion.
          out.push({ key: `${kind}:${scroll.id}`, kind, name: String(scroll.name || ''), deleted, ...(!deleted && !fsSync.existsSync(fileOf(`${kind}:${scroll.id}`)) ? { unavailable: true } : {}) });
        }
      }
      return out;
    },
    fingerprint,
    read: (key) => { const { kind, id } = parseKey(key); return sync().read(kind, id); },
    async create({ kind, name, snapshot }) { return `${kind}:${await sync().add(kind, { name: name.trim().slice(0, 80) || undefined, document: snapshot })}`; },
    /**
     * Another device's version, refused (LOCAL_CHANGED) when written here since `expected` was read, unless what is there now
     * has the same writing (`unchanged`: only the view or pen moved); then `merge(current)` keeps this device's view and pen.
     */
    async replace(key, { snapshot, name }, { fingerprint: expected, unchanged = null, merge = null } = {}) {
      const { kind, id } = parseKey(key);
      await whileHeld(key, async (guard) => {
        await sync().replace(kind, id, snapshot, {
          ...guard, name, merge,
          verify: async (read) => expected == null || (await fingerprint(key)) === expected || Boolean(unchanged && read && await unchanged(await read())),
        });
        return { key, document: await sync().read(kind, id), workspace: sync().state() };
      });
    },
    rename: (key, name) => { const { kind, id } = parseKey(key); return sync().rename(kind, id, name); },
    async remove(key, { fingerprint: expected } = {}) {
      const { kind, id } = parseKey(key);
      await whileHeld(key, async (guard) => {
        await sync().remove(kind, id, { ...guard, check: async () => expected == null || (await fingerprint(key)) === expected });
        return { key, removed: true, workspace: sync().state() };
      });
    },
    /** The document as a .sm (a SQLite backup in rollback-journal mode, as File > Export writes), for 2.3.0 readers. */
    async smFile(key) {
      const source = fileOf(key);
      const temporary = path.join(os.tmpdir(), `scrollmind-sync-${crypto.randomUUID()}.sm`);
      try {
        const db = new DatabaseSync(source, { readOnly: true, allowExtension: false });
        try { await backup(db, temporary, { rate: 256 }); } finally { db.close(); }
        const copy = new DatabaseSync(temporary, { allowExtension: false });
        try { copy.exec('PRAGMA journal_mode=DELETE;'); } finally { copy.close(); }
        return new Uint8Array(await fs.readFile(temporary));
      } finally {
        for (const file of [temporary, `${temporary}-wal`, `${temporary}-shm`, `${temporary}-journal`]) await fs.rm(file, { force: true }).catch(() => {});
      }
    },
    notify: (what) => onNotify(what),
    log,
  };
}

const digest = async (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const codec = {
  encode: async (text) => ({ bytes: new Uint8Array(zlib.gzipSync(Buffer.from(text, 'utf8'), { level: 6 })), encoding: 'gzip' }),
  async decode(bytes, encoding) {
    if (encoding === 'gzip') return zlib.gunzipSync(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), { maxOutputLength: 1024 * 1024 * 1024 }).toString('utf8');
    if (encoding === 'json') return Buffer.from(bytes).toString('utf8');
    throw new Error('This iCloud copy is in a format this ScrollMind does not read. Update ScrollMind.');
  },
};

/** The sync's memory of what it last agreed with iCloud, kept with the app's own files. */
function jsonStore(file) {
  return {
    async load() { try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch { return null; } },
    async save(value) {
      await fs.mkdir(path.dirname(file), { recursive: true });
      const temporary = `${file}.${crypto.randomUUID()}.tmp`;
      await fs.writeFile(temporary, `${JSON.stringify(value)}\n`);
      await fs.rename(temporary, file);
    },
  };
}

/** This computer's name, as the other devices' conflict copies call it. */
const deviceName = () => {
  const name = os.hostname().replace(/\.local$/i, '').replace(/[-_]+/g, ' ').trim();
  return (name || (process.platform === 'win32' ? 'Windows PC' : 'Mac')).slice(0, 32);
};

module.exports = { createSyncHost, digest, codec, jsonStore, deviceName, parseKey };
