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

function createSyncHost({ dataDirectory, getStore, onNotify = () => {}, log = () => {} }) {
  const readJson = (file) => { try { return JSON.parse(fsSync.readFileSync(file, 'utf8')); } catch { return null; } };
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
  /** Changes when the document's database or its write-ahead log does. */
  async function fingerprint(key) {
    const part = async (file) => { try { const stat = await fs.stat(file); return `${stat.size}:${stat.mtimeMs}`; } catch { return '-'; } };
    const file = fileOf(key);
    return `${await part(file)}/${await part(`${file}-wal`)}`;
  }
  return {
    async list() {
      const out = [];
      for (const kind of Object.keys(KINDS)) {
        const manifest = readJson(path.join(dataDirectory, KINDS[kind], 'workspace.json'));
        if (!manifest || !Array.isArray(manifest.scrolls)) continue;
        for (const scroll of manifest.scrolls) {
          if (!scroll || typeof scroll.id !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(scroll.id)) continue;
          out.push({ key: `${kind}:${scroll.id}`, kind, name: String(scroll.name || ''), deleted: scroll.deleted === true || !fsSync.existsSync(fileOf(`${kind}:${scroll.id}`)) });
        }
      }
      return out;
    },
    fingerprint,
    read: (key) => { const { kind, id } = parseKey(key); return sync().read(kind, id); },
    async create({ kind, name, snapshot }) { return `${kind}:${await sync().add(kind, { name: name.trim().slice(0, 80) || undefined, document: snapshot })}`; },
    async replace(key, { snapshot, name }, { fingerprint: expected }) {
      const { kind, id } = parseKey(key);
      await sync().replace(kind, id, snapshot, { name, check: async () => expected == null || (await fingerprint(key)) === expected });
    },
    rename: (key, name) => { const { kind, id } = parseKey(key); return sync().rename(kind, id, name); },
    remove: (key) => { const { kind, id } = parseKey(key); return sync().remove(kind, id); },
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
