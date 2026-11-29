'use strict';

// Scrolls on the web: the copies Copy to iCloud Drive keeps (iCloud Drive/ScrollMind/Scrolls and /Grids, src/main/icloud-copy.cjs)
// mirrored into the private iCloud database (CloudKit) of the Apple ID signed in under File > Show Scrolls on the Web, so the
// MindSuite ScrollMind tab (seancheren.com/ScrollMind/) can list and open them after the same Apple ID signs in there. A web page
// cannot read iCloud Drive; CloudKit is how it reads iCloud. One record per copied file (its bytes as an asset, split into ordered
// parts when large), plus one index record naming them all, so the reader needs no query. A changed copy is sent again and a copy
// that is gone is deleted. The records are copies for reading: nothing written on the web comes back. This is NoteMind's
// "Notepads on the web" (its src/icloud-web.cjs) with ScrollMind's own record types.

const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

/** Where the records live: the container and web token NoteMind uses (AcctMind's, made in CloudKit Console 2026-11-09,
 * DEVELOPMENT environment, sign-in callback "postMessage", allowed origins seancheren.com and test.seancheren.com). The token is
 * not a secret: every page that uses CloudKit JS ships it, and it only lets a page ask a person to sign in. The page that signs in
 * is ScrollMind's own (src/main/icloud-web-page.js), given the seancheren.com origin the token allows. */
const CLOUD = Object.freeze({
  container: 'iCloud.com.seancheren.acctmind',
  environment: 'development',
  apiToken: '61dc739a9fdb70f28ea080bc17c5ef420164be6e50ccd77ed4e791d714bd364f',
  page: 'https://seancheren.com/ScrollMind/icloud/',
});
const FILE_TYPE = 'ScrollMindFile';
const INDEX_TYPE = 'ScrollMindIndex';
const INDEX_NAME = 'scrollmind-index';
const FORMAT = 1;
/** The folders Copy to iCloud Drive writes, and the only files published from them. */
const FOLDERS = new Set(['Scrolls', 'Grids']);
const ASSET_BYTES = 12 * 1024 * 1024;
const FILE_LIMIT = 240 * 1024 * 1024;
const VISIT_LIMIT = 20000;
const SETTLE_MS = 10000;
const RETRY_MS = 60000;
const RETRIES = 5;

/** The record of the copy at this path inside the copied folder ('/'-separated). */
const recordName = (rel) => `smf-${crypto.createHash('sha256').update(rel).digest('hex').slice(0, 40)}`;
/** Is this a copy the reader lists: Scrolls/<name>.sm or Grids/<name>.sm, nothing deeper? */
const isScrollPath = (rel) => {
  const parts = rel.split('/');
  return parts.length === 2 && FOLDERS.has(parts[0]) && /\.sm$/i.test(parts[1]) && !parts[1].startsWith('.');
};

/** The copy an iCloud placeholder stands for: Scrolls/.Name.sm.icloud is Scrolls/Name.sm, or null for anything else. */
const placeholderPath = (folder, name) => {
  const match = /^\.(.+)\.icloud$/i.exec(name);
  const rel = match ? `${folder}/${match[1]}` : null;
  return rel && isScrollPath(rel) ? rel : null;
};

/** Every copy in the folder: hidden files, unfinished copies and iCloud placeholders are not (onPlaceholder hears which copy
 * each placeholder stands for). */
async function listFiles(root, { onPlaceholder = () => {} } = {}) {
  const files = [];
  let visited = 0;
  for (const folder of FOLDERS) {
    let entries;
    try { entries = await fs.readdir(path.join(root, folder), { withFileTypes: true }); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    for (const entry of entries) {
      if (++visited > VISIT_LIMIT) throw new Error('Too many files to scan the iCloud Drive folder.');
      if (/\.icloud$/i.test(entry.name)) { const rel = placeholderPath(folder, entry.name); if (rel) onPlaceholder(rel); continue; }
      const rel = `${folder}/${entry.name}`;
      if (!entry.isFile() || !isScrollPath(rel)) continue;
      const stat = await fs.stat(path.join(root, folder, entry.name));
      files.push({ rel, abs: path.join(root, folder, entry.name), size: stat.size, mtime: Math.round(stat.mtimeMs) });
    }
  }
  return files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

/**
 * The publisher. `bridge` reaches CloudKit: appleId() resolves to the signed-in Apple ID's CloudKit record name or null;
 * save(record, appleId) and remove(names, appleId) resolve when CloudKit has them.
 */
function createWebPublisher({ target, stateFile, bridge, app = '', log = () => {}, onActivity = () => {}, settleMs = SETTLE_MS, retryMs = RETRY_MS, timers = { setTimeout, clearTimeout } } = {}) {
  if (!target || !stateFile || !bridge) throw new Error('Scrolls on the web needs its folder, its state file and its bridge.');
  let timer = null;
  let running = null;
  let again = false;
  let disposed = false;
  let failures = 0;
  let runError = null;
  let indexError = null;
  const fileErrors = new Map();
  const activity = () => { try { onActivity(); } catch {} };
  const report = (error) => log(`Scrolls on the web: ${error?.message ?? error}`);

  function readState() {
    try {
      const state = JSON.parse(fsSync.readFileSync(stateFile, 'utf8'));
      if (state && typeof state === 'object' && state.records && typeof state.records === 'object') {
        if (!state.removing || typeof state.removing !== 'object') state.removing = {};
        return state;
      }
    } catch {}
    return { appleId: null, records: {}, removing: {}, index: null, published: null };
  }
  async function writeState(state) {
    await fs.mkdir(path.dirname(stateFile), { recursive: true });
    const temporary = `${stateFile}.${crypto.randomUUID()}.tmp`;
    await fs.writeFile(temporary, `${JSON.stringify(state)}\n`);
    await fs.rename(temporary, stateFile);
  }

  function schedule(ms) {
    if (disposed) return;
    timers.clearTimeout(timer);
    timer = timers.setTimeout(() => { timer = null; void publish(); }, ms);
    timer?.unref?.();
    activity();
  }

  /** The record for one copy: its facts as fields, its bytes as one asset or as ordered parts. */
  function recordFor(file, bytes) {
    const hash = crypto.createHash('sha256').update(bytes).digest('hex');
    const record = {
      recordType: FILE_TYPE,
      recordName: recordName(file.rel),
      fields: { path: file.rel, bytes: file.size, modified: file.mtime, sha256: hash, format: FORMAT },
    };
    if (bytes.length <= ASSET_BYTES) record.file = { bytes, name: path.posix.basename(file.rel) };
    else {
      record.parts = [];
      for (let offset = 0; offset < bytes.length; offset += ASSET_BYTES) record.parts.push({ bytes: bytes.subarray(offset, offset + ASSET_BYTES), name: `part-${record.parts.length}` });
    }
    return record;
  }

  async function run() {
    const appleId = await bridge.appleId();
    activity();
    if (!appleId) return { signedIn: false, uploaded: 0, removed: 0, failed: 0 };
    let state = readState();
    if (state.appleId !== appleId) {   // another Apple ID: its database has none of these
      fileErrors.clear();
      indexError = null;
      state = { appleId, records: {}, removing: {}, index: null, published: null };
      await writeState(state);
    }
    if (!fsSync.existsSync(target)) return { signedIn: true, uploaded: 0, removed: 0, failed: 0 };
    const placeholders = new Set();
    const files = await listFiles(target, { onPlaceholder: (rel) => placeholders.add(rel) });
    const present = new Set(files.map((file) => file.rel));
    for (const rel of fileErrors.keys()) if (!present.has(rel)) fileErrors.delete(rel);
    let uploaded = 0;
    let removed = 0;
    let failed = 0;
    for (const file of files) {
      if (disposed) break;
      const known = state.records[file.rel];
      if (known && known.size === file.size && known.mtime === file.mtime) continue;
      if (file.size > FILE_LIMIT) { fileErrors.set(file.rel, 'This file exceeds the web viewer’s size limit.'); report(`${file.rel}: too large for the web`); continue; }
      try {
        const bytes = await fs.readFile(file.abs);
        const after = await fs.stat(file.abs);
        if (bytes.length !== file.size || Math.round(after.mtimeMs) !== file.mtime) throw new Error('The file changed while it was being read.');
        const record = recordFor(file, bytes);
        await bridge.save(record, appleId);
        state.records[file.rel] = { name: record.recordName, size: file.size, mtime: file.mtime };
        delete state.removing[file.rel];   // back before its record was deleted: the record just saved stays
        fileErrors.delete(file.rel);
        uploaded++;
        await writeState(state);
      } catch (error) {
        failed++;
        fileErrors.set(file.rel, String(error?.message ?? error));
        report(`${file.rel}: ${error?.message ?? error}`);
      }
      activity();
    }
    // A copy iCloud keeps only as a placeholder is not here to list, but it is not gone. A gone copy leaves the index first and
    // its record is deleted after the index is saved, so the web never lists a record that is no longer there.
    for (const rel of Object.keys(state.records)) {
      if (present.has(rel) || placeholders.has(rel)) continue;
      state.removing[rel] = state.records[rel].name;
      delete state.records[rel];
    }
    const entries = Object.entries(state.records).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([rel, record]) => [rel, record.name, record.size, record.mtime]);
    const index = JSON.stringify({ format: FORMAT, files: entries });
    const digest = crypto.createHash('sha256').update(index).digest('hex');
    if (digest !== state.index && !disposed) {
      try {
        await bridge.save({ recordType: INDEX_TYPE, recordName: INDEX_NAME, fields: { files: index, written: Date.now(), app: String(app) } }, appleId);
        state.index = digest;
        state.published = Date.now();
        indexError = null;
      } catch (error) { failed++; indexError = String(error?.message ?? error); report(error); }
    }
    const gone = Object.keys(state.removing);
    if (gone.length && digest === state.index && !disposed) {
      try {
        await bridge.remove(gone.map((rel) => state.removing[rel]), appleId);
        for (const rel of gone) delete state.removing[rel];
        removed = gone.length;
      } catch (error) { failed++; report(error); }
    }
    await writeState(state);
    if (uploaded || removed) log(`Scrolls on the web: ${uploaded} sent, ${removed} removed${failed ? `, ${failed} failed` : ''}`);
    return { signedIn: true, uploaded, removed, failed };
  }

  /** Publish now (one run at a time; a change during a run publishes again after it). A failed run retries a few times. */
  function publish() {
    if (disposed) return Promise.resolve({ signedIn: false, uploaded: 0, removed: 0, failed: 0 });
    if (running) { again = true; return running; }
    timers.clearTimeout(timer);
    timer = null;
    runError = null;
    running = run()
      .catch((error) => { runError = String(error?.message ?? error); report(error); return { signedIn: false, uploaded: 0, removed: 0, failed: 1 }; })
      .then((result) => {
        if (result.failed) { if (++failures <= RETRIES) schedule(retryMs); } else failures = 0;
        return result;
      })
      .finally(() => { running = null; if (again) { again = false; schedule(settleMs); } activity(); });
    activity();
    return running;
  }

  /** The copies changed: publish once they settle. */
  const changed = () => { failures = 0; schedule(settleMs); };

  /** What the window says: how many Scrolls and Grids are on the web, and when the list was last sent. */
  function summary() {
    const state = readState();
    const rels = state.index ? Object.keys(state.records) : [];
    return {
      appleId: state.appleId,
      scrolls: rels.filter((rel) => rel.startsWith('Scrolls/')).length,
      grids: rels.filter((rel) => rel.startsWith('Grids/')).length,
      published: state.published,
      error: runError || indexError || (fileErrors.size ? 'Some scrolls could not be sent to iCloud.' : null),
    };
  }

  /** Signed out: forget what was sent, so the next Apple ID gets everything. */
  async function forget() {
    fileErrors.clear();
    runError = indexError = null;
    await running;
    await writeState({ appleId: null, records: {}, removing: {}, index: null, published: null });
    activity();
  }

  /** Was an Apple ID signed in when this computer last published? (Then publish at start and on change without being asked.) */
  const wasSignedIn = () => Boolean(readState().appleId);

  return {
    changed, publish, summary, forget, wasSignedIn,
    busy: () => Boolean(running || timer),
    dispose: () => { disposed = true; timers.clearTimeout(timer); timer = null; },
  };
}

module.exports = { createWebPublisher, listFiles, placeholderPath, recordName, isScrollPath, CLOUD, FILE_TYPE, INDEX_TYPE, INDEX_NAME, FORMAT, ASSET_BYTES };
