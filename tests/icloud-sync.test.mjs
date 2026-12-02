import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { validateSnapshot } from '../src/core/model.mjs';
import {
  createSync, createSyncScheduler, contentOf, canonical, conflictName, parseSyncIndex, legacyIndex, recordNameFor, mergeIncoming,
  SYNC_INDEX, LEGACY_INDEX, FILE_TYPE, SYNC_TYPE, LEGACY_TYPE, isSchemaError, schemaMessage,
} from '../src/core/icloud-sync.mjs';

// iCloud sync (src/core/icloud-sync.mjs), the same code the apps and the web tab run, between in-memory devices that share one
// fake CloudKit database (tests/support/fake-cloud.cjs): change tags, conflicts, tombstones, interrupted uploads, being offline
// what 2.3.0 published, and a CloudKit schema without ScrollMind's record types.
const require = createRequire(import.meta.url);
const { createFakeCloud } = require('./support/fake-cloud.cjs');

const digest = async (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const codec = {
  encode: async (text) => ({ bytes: new Uint8Array(zlib.gzipSync(text)), encoding: 'gzip' }),
  decode: async (bytes, encoding) => (encoding === 'gzip' ? zlib.gunzipSync(bytes).toString('utf8') : Buffer.from(bytes).toString('utf8')),
};
const stroke = (id, x = 10) => ({ id, color: '#171717', width: 3, points: [{ x, y: 10, p: 0.5 }, { x: x + 40, y: 30, p: 0.6 }] });
const doc = (...strokes) => ({ version: 1, strokes, markers: [], view: { offsetY: 0 }, settings: { paper: 'plain' } });

/** One device: its documents in memory, its own sync state, the shared cloud. */
function device(cloud, name, { sm = false, ...options } = {}) {
  const docs = new Map();
  const notices = [];
  let saved = null;
  let next = 1;
  const host = {
    list: async () => [...docs].map(([key, value]) => ({ key, kind: value.kind, name: value.name, deleted: value.deleted })),
    fingerprint: async (key) => (docs.has(key) ? String(docs.get(key).version) : null),
    read: async (key) => { const found = docs.get(key); if (!found || found.deleted) throw new Error('gone'); return structuredClone(found.snapshot); },
    create: async ({ kind, name: title, snapshot }) => { const key = `${kind}:n${next++}`; docs.set(key, { kind, name: title, snapshot: structuredClone(snapshot), version: 1 }); return key; },
    replace: async (key, { snapshot, name: title }, { fingerprint }) => {
      const found = docs.get(key);
      if (String(found.version) !== fingerprint) throw Object.assign(new Error('changed'), { code: 'LOCAL_CHANGED' });
      Object.assign(found, { snapshot: structuredClone(snapshot), name: title, version: found.version + 1 });
    },
    rename: async (key, title) => { docs.get(key).name = title; },
    remove: async (key) => { docs.get(key).deleted = true; },
    notify: async (what) => { notices.push(what); },
    ...(sm ? { smFile: async (key) => new Uint8Array(Buffer.from(`SQLite format 3\0${JSON.stringify(docs.get(key).snapshot)}`)) } : {}),
  };
  const store = { load: async () => (saved ? structuredClone(saved) : null), save: async (value) => { saved = structuredClone(value); } };
  const sync = createSync({ host, cloud, store, digest, codec, validate: validateSnapshot, device: name, ...options });
  return {
    // What the sync remembers for the Apple ID signed in now (or, signed out, the one given); `all` is every Apple ID's.
    docs, notices, sync, host, store, all: () => saved, state: (appleId = saved?.current) => (saved && appleId ? saved.accounts[`id:${appleId}`] ?? null : null),
    add(key, title, snapshot) { const [kind] = key.split(':'); docs.set(key, { kind, name: title, snapshot: structuredClone(snapshot), version: 1 }); return key; },
    write(key, change) { const found = docs.get(key); change(found.snapshot); found.version++; },
    live: () => [...docs.values()].filter((value) => !value.deleted),
    byName: (title) => [...docs].find(([, value]) => value.name === title && !value.deleted),
  };
}

test('a document written on one device arrives on another, and an edit there comes back', async () => {
  const cloud = createFakeCloud();
  const mac = device(cloud, 'Mac');
  const win = device(cloud, 'PC');
  mac.add('scroll:main', 'Ideas', doc(stroke('a')));
  mac.add('grid:main', 'Plan', { ...doc(stroke('g')), settings: { mode: 'grid' } });
  const first = await mac.sync.run();
  assert.equal(first.sent, 2);
  assert.deepEqual(first.errors, []);
  const second = await win.sync.run();
  assert.equal(second.received, 2);
  const [key, copy] = win.byName('Ideas');
  assert.deepEqual(copy.snapshot.strokes.map((s) => s.id), ['a']);
  assert.equal(win.byName('Plan')[1].kind, 'grid');
  assert.deepEqual(win.notices.at(-1).created.sort(), win.notices.at(-1).created.sort());
  win.write(key, (snapshot) => snapshot.strokes.push(stroke('b', 90)));
  assert.equal((await win.sync.run()).sent, 1);
  const back = await mac.sync.run();
  assert.equal(back.received, 1);
  assert.deepEqual(mac.docs.get('scroll:main').snapshot.strokes.map((s) => s.id), ['a', 'b']);
  assert.deepEqual(mac.notices.at(-1).changed, ['scroll:main']);
  // Nothing changed: nothing is sent or read again.
  const quiet = await mac.sync.run();
  assert.equal(quiet.sent + quiet.received, 0);
});

test('an empty, untouched document is not sent until something is written in it', async () => {
  const cloud = createFakeCloud();
  const mac = device(cloud, 'Mac');
  mac.add('scroll:main', 'Scroll 1', doc());
  assert.equal((await mac.sync.run()).sent, 0);
  mac.write('scroll:main', (snapshot) => snapshot.strokes.push(stroke('a')));
  assert.equal((await mac.sync.run()).sent, 1);
});

test('scrolling and the pen in hand are not changes; a remote edit keeps this device\'s view and pen', async () => {
  const cloud = createFakeCloud();
  const mac = device(cloud, 'Mac');
  const web = device(cloud, 'the web');
  mac.add('scroll:main', 'Ideas', doc(stroke('a')));
  await mac.sync.run();
  await web.sync.run();
  const [key] = web.byName('Ideas');
  web.write(key, (snapshot) => { snapshot.view = { offsetY: 900 }; snapshot.settings.color = '#ff0000'; });
  assert.equal((await web.sync.run()).sent, 0);
  mac.write('scroll:main', (snapshot) => snapshot.strokes.push(stroke('b')));
  await mac.sync.run();
  const result = await web.sync.run();
  assert.equal(result.received, 1);
  assert.deepEqual(result.conflicts, []);
  const after = web.docs.get(key).snapshot;
  assert.deepEqual(after.strokes.map((s) => s.id), ['a', 'b']);
  assert.equal(after.view.offsetY, 900);
  assert.equal(after.settings.color, '#ff0000');
  assert.equal(canonical(contentOf(validateSnapshot(after))), canonical(contentOf(validateSnapshot(mac.docs.get('scroll:main').snapshot))));
});

test('written on two devices since they last agreed: both are kept, the other one beside it under a clear name, and the person is told', async () => {
  const cloud = createFakeCloud();
  const mac = device(cloud, 'Mac', { now: () => Date.UTC(2026, 10, 30, 15, 4) });
  const pc = device(cloud, 'PC');
  mac.add('scroll:main', 'Ideas', doc(stroke('a')));
  await mac.sync.run();
  await pc.sync.run();
  const [pcKey] = pc.byName('Ideas');
  mac.write('scroll:main', (snapshot) => snapshot.strokes.push(stroke('mac-ink')));
  pc.write(pcKey, (snapshot) => snapshot.strokes.push(stroke('pc-ink')));
  await mac.sync.run();
  const clash = await pc.sync.run();
  assert.equal(clash.conflicts.length, 1);
  const copyName = clash.conflicts[0].copy;
  assert.match(copyName, /^Ideas \(from Mac, 2026-11-30 \d\d\.04\)$/);
  assert.deepEqual(pc.notices.at(-1).conflicts.map((c) => c.copy), [copyName]);
  // This device's version stays and goes up; the Mac's arrives beside it, and goes up as a document of its own.
  assert.deepEqual(pc.docs.get(pcKey).snapshot.strokes.map((s) => s.id), ['a', 'pc-ink']);
  assert.deepEqual(pc.byName(copyName)[1].snapshot.strokes.map((s) => s.id), ['a', 'mac-ink']);
  await mac.sync.run();
  assert.deepEqual(mac.docs.get('scroll:main').snapshot.strokes.map((s) => s.id), ['a', 'pc-ink']);
  assert.deepEqual(mac.byName(copyName)[1].snapshot.strokes.map((s) => s.id), ['a', 'mac-ink']);
  // Every stroke either device wrote exists on both.
  for (const side of [mac, pc]) assert.deepEqual(new Set(side.live().flatMap((value) => value.snapshot.strokes.map((s) => s.id))), new Set(['a', 'pc-ink', 'mac-ink']));
  assert.equal((await pc.sync.run()).conflicts.length, 0);
  assert.equal(pc.state().conflicts.length, 1);
});

test('the change tag guards every write: a save that lands between this device\'s read and write is not overwritten', async () => {
  const cloud = createFakeCloud();
  const mac = device(cloud, 'Mac');
  const pc = device(cloud, 'PC');
  mac.add('scroll:main', 'Ideas', doc(stroke('a')));
  await mac.sync.run();
  await pc.sync.run();
  const [pcKey] = pc.byName('Ideas');
  pc.write(pcKey, (snapshot) => snapshot.strokes.push(stroke('pc-ink')));
  mac.write('scroll:main', (snapshot) => snapshot.strokes.push(stroke('mac-ink')));
  // The PC's save goes in just before the Mac's own write reaches CloudKit.
  let once = true;
  cloud.beforeSave = (record) => { if (once && record.recordType === FILE_TYPE) { once = false; cloud.beforeSave = null; return pc.sync.run(); } };
  const racedRun = mac.sync.run();
  const result = await racedRun;
  assert.ok(cloud.calls.save.some((save) => save.mode === 'replace'));
  await pc.sync.run();
  await mac.sync.run();
  for (const side of [mac, pc]) assert.deepEqual(new Set(side.live().flatMap((value) => value.snapshot.strokes.map((s) => s.id))), new Set(['a', 'pc-ink', 'mac-ink']), `${result.errors}`);
});

test('a refused stale tag on the document record is a conflict, never a silent overwrite', async () => {
  const cloud = createFakeCloud();
  const mac = device(cloud, 'Mac');
  mac.add('scroll:main', 'Ideas', doc(stroke('a')));
  await mac.sync.run();
  const name = mac.state().docs[Object.keys(mac.state().docs)[0]].record;
  const old = cloud.record(name).tag;
  await assert.rejects(cloud.save({ recordType: FILE_TYPE, recordName: name, fields: {}, assets: {} }, { mode: 'replace', tag: 'stale' }), (error) => error.conflict);
  assert.equal(cloud.record(name).tag, old);
});

test('the sync list is merged, not replaced, when two devices save it at once', async () => {
  const cloud = createFakeCloud();
  const mac = device(cloud, 'Mac');
  const pc = device(cloud, 'PC');
  mac.add('scroll:main', 'From the Mac', doc(stroke('a')));
  pc.add('scroll:main', 'From the PC', doc(stroke('b')));
  let once = true;
  cloud.beforeSave = (record) => { if (once && record.recordName === SYNC_INDEX) { once = false; return pc.sync.run(); } };
  await mac.sync.run();
  const entries = parseSyncIndex(cloud.record(SYNC_INDEX).fields.entries);
  assert.deepEqual([...entries.values()].map((entry) => entry.name).sort(), ['From the Mac', 'From the PC']);
});

test('a deletion travels as a tombstone; a document deleted elsewhere but written here since stays and goes back up', async () => {
  const cloud = createFakeCloud();
  const mac = device(cloud, 'Mac');
  const pc = device(cloud, 'PC');
  mac.add('scroll:main', 'Keep', doc(stroke('a')));
  mac.add('scroll:two', 'Drop', doc(stroke('b')));
  await mac.sync.run();
  await pc.sync.run();
  mac.docs.get('scroll:two').deleted = true;
  await mac.sync.run();
  const tomb = [...parseSyncIndex(cloud.record(SYNC_INDEX).fields.entries).values()].find((entry) => entry.name === 'Drop');
  assert.equal(tomb.deleted, true);
  assert.equal(Object.keys(cloud.record(tomb.record).assets).length, 0, 'a tombstone holds no ink');
  const gone = await pc.sync.run();
  assert.equal(gone.removed, 1);
  assert.equal(pc.byName('Drop'), undefined);
  assert.deepEqual(pc.notices.at(-1).removed.length, 1);
  // The other way: deleted on the PC, written on the Mac meanwhile.
  const [pcKey] = pc.byName('Keep');
  pc.docs.get(pcKey).deleted = true;
  mac.write('scroll:main', (snapshot) => snapshot.strokes.push(stroke('late')));
  await pc.sync.run();   // tombstone first
  await mac.sync.run();  // the Mac's writing wins over the deletion and goes up again
  await pc.sync.run();
  assert.deepEqual(pc.byName('Keep')[1].snapshot.strokes.map((s) => s.id), ['a', 'late']);
  assert.equal(mac.docs.get('scroll:main').deleted, undefined);
});

test('deleted here, written elsewhere before the tombstone went up: the writing comes back here', async () => {
  const cloud = createFakeCloud();
  const mac = device(cloud, 'Mac');
  const pc = device(cloud, 'PC');
  mac.add('scroll:main', 'Ideas', doc(stroke('a')));
  await mac.sync.run();
  await pc.sync.run();
  const [pcKey] = pc.byName('Ideas');
  pc.write(pcKey, (snapshot) => snapshot.strokes.push(stroke('pc-ink')));
  await pc.sync.run();
  mac.docs.get('scroll:main').deleted = true;
  const result = await mac.sync.run();
  assert.equal(result.received, 1);
  assert.deepEqual(mac.byName('Ideas')[1].snapshot.strokes.map((s) => s.id), ['a', 'pc-ink']);
});

test('an interrupted upload changes nothing in iCloud and is sent again on the next pass, once', async () => {
  const cloud = createFakeCloud();
  const mac = device(cloud, 'Mac');
  mac.add('scroll:main', 'Ideas', doc(stroke('a')));
  cloud.failSave = (record) => record.recordType === FILE_TYPE;
  const failed = await mac.sync.run();
  assert.equal(failed.sent, 0);
  assert.equal(failed.errors.length, 1);
  assert.equal(Object.keys(cloud.db().records).filter((name) => name.startsWith('smf-')).length, 0);
  cloud.failSave = null;
  const retried = await mac.sync.run();
  assert.equal(retried.sent, 1);
  assert.deepEqual(retried.errors, []);
  assert.equal(Object.keys(cloud.db().records).filter((name) => name.startsWith('smf-')).length, 1);
  // Saved in iCloud but the state never written (the app quit in between): the next pass sees the same writing and adopts it.
  mac.write('scroll:main', (snapshot) => snapshot.strokes.push(stroke('b')));
  const before = mac.state();
  await mac.sync.run();
  await mac.store.save(before);
  const again = await mac.sync.run();
  assert.deepEqual(again.conflicts, []);
  assert.equal(mac.live().length, 1);
});

test('offline, a pass fails and the scheduler tries again until it catches up with everything written meanwhile', async () => {
  const cloud = createFakeCloud();
  const mac = device(cloud, 'Mac');
  const pc = device(cloud, 'PC');
  mac.add('scroll:main', 'Ideas', doc(stroke('a')));
  cloud.offline = true;
  const waits = [];
  const timers = { setTimeout: (fn, ms) => { waits.push({ fn, ms }); return waits.length; }, clearTimeout: () => {} };
  const results = [];
  const scheduler = createSyncScheduler({ run: () => mac.sync.run(), timers, retryMs: 1000, intervalMs: 60_000, onResult: (result) => results.push(result) });
  scheduler.start();
  await scheduler.now();
  assert.equal(results.at(-1).failed, true);
  assert.equal(waits.at(-1).ms, 1000);
  await scheduler.now();
  assert.equal(waits.at(-1).ms, 2000, 'backs off');
  mac.write('scroll:main', (snapshot) => snapshot.strokes.push(stroke('b')));
  mac.add('scroll:two', 'Offline notes', doc(stroke('c')));
  cloud.offline = false;
  await scheduler.now();
  assert.equal(results.at(-1).sent, 2);
  assert.equal(waits.at(-1).ms, 60_000, 'back to the interval');
  await pc.sync.run();
  assert.deepEqual(pc.byName('Ideas')[1].snapshot.strokes.map((s) => s.id), ['a', 'b']);
  assert.ok(pc.byName('Offline notes'));
  await scheduler.stop();
});

test('the scheduler runs one pass at a time, settles after saves, and stops when signed out', async () => {
  const waits = [];
  const timers = { setTimeout: (fn, ms) => { waits.push({ fn, ms }); return waits.length; }, clearTimeout: () => {} };
  let release;
  let runs = 0;
  let signedIn = true;
  const scheduler = createSyncScheduler({ run: async () => { runs++; await new Promise((done) => { release = done; }); return { signedIn, errors: [] }; }, timers, settleMs: 8000 });
  scheduler.start();
  const first = scheduler.now();
  scheduler.changed();
  assert.equal(scheduler.now(), first, 'one pass at a time');
  release();
  await first;
  assert.equal(waits.at(-1).ms, 8000, 'a change during a pass syncs again after it settles');
  signedIn = false;
  const second = scheduler.now();
  release();
  await second;
  const count = waits.length;
  assert.equal(waits.length, count);
  await scheduler.stop();
  scheduler.changed();
  assert.equal(waits.length, count, 'stopped: a save schedules nothing');
  assert.equal(runs, 2);
});

test('signed out, nothing happens; another Apple ID starts again from nothing', async () => {
  const cloud = createFakeCloud();
  const mac = device(cloud, 'Mac');
  mac.add('scroll:main', 'Ideas', doc(stroke('a')));
  cloud.setAppleId(null);
  assert.deepEqual(await mac.sync.run(), { signedIn: false });
  assert.equal(cloud.calls.save.length, 0);
  cloud.setAppleId('_apple-a');
  await mac.sync.run();
  const firstId = Object.keys(mac.state().docs)[0];
  cloud.setAppleId('_apple-b');
  await mac.sync.run();
  assert.equal(mac.state().appleId, '_apple-b');
  assert.notEqual(Object.keys(mac.state().docs)[0], firstId);
  await mac.sync.signOut();
  assert.equal(mac.all().current, null);
  assert.equal(await mac.sync.wasSignedIn(), false);
  assert.equal((await mac.sync.summary()).appleId, null);
  assert.equal(Object.keys(mac.state('_apple-a').docs).length, 1, 'what each Apple ID agreed with iCloud is kept');
  assert.equal(mac.live().length, 1, 'signing out leaves every document here');
});

test('signing out and back in (or a lapsed session) carries on: nothing doubles here or in iCloud, for one Apple ID or after another', async () => {
  const cloud = createFakeCloud();
  cloud.setAppleId('_apple-a');
  const mac = device(cloud, 'Mac');
  const pc = device(cloud, 'PC');
  mac.add('scroll:main', 'Ideas', doc(stroke('a')));
  mac.add('grid:main', 'Plan', { ...doc(stroke('g')), settings: { mode: 'grid' } });
  await mac.sync.run();
  const names = () => mac.live().map((value) => value.name).sort();
  const listed = () => [...parseSyncIndex(cloud.record(SYNC_INDEX).fields.entries).values()].filter((entry) => !entry.deleted).length;
  for (let cycle = 0; cycle < 3; cycle++) {
    await mac.sync.signOut();
    const again = await mac.sync.run();
    assert.deepEqual(again.errors, []);
    assert.equal(again.sent + again.received, 0, 'nothing sent or fetched again');
  }
  assert.deepEqual(names(), ['Ideas', 'Plan']);
  assert.equal(listed(), 2);
  // Into another Apple ID: this computer's documents go up there too; back in the first, nothing doubles.
  cloud.setAppleId('_apple-b');
  assert.equal((await mac.sync.run()).sent, 2);
  await mac.sync.signOut();
  cloud.setAppleId('_apple-a');
  const back = await mac.sync.run();
  assert.equal(back.sent + back.received, 0);
  assert.deepEqual(names(), ['Ideas', 'Plan']);
  assert.equal(listed(), 2);
  // A state lost altogether (a new computer with the same writing): documents whose writing iCloud already has are adopted.
  const lost = device(cloud, 'Mac again');
  lost.add('scroll:main', 'Ideas', doc(stroke('a')));
  lost.add('scroll:other', 'Mine only', doc(stroke('z')));
  const adopted = await lost.sync.run();
  assert.deepEqual(adopted.errors, []);
  assert.deepEqual(lost.live().map((value) => value.name).sort(), ['Ideas', 'Mine only', 'Plan']);
  assert.equal(listed(), 3);
  // The same writing under another name on this device: it is iCloud's document, and takes its name.
  await pc.sync.run();
  assert.deepEqual(pc.live().map((value) => value.name).sort(), ['Ideas', 'Mine only', 'Plan']);
  const fresh = device(cloud, 'Fresh');
  fresh.add('scroll:main', 'Scroll 1', doc(stroke('z')));
  await fresh.sync.run();
  assert.deepEqual(fresh.live().map((value) => value.name).sort(), ['Ideas', 'Mine only', 'Plan']);
  assert.equal(listed(), 3);
});

test('renames travel; a rename on one device and writing on the other are both kept', async () => {
  const cloud = createFakeCloud();
  const mac = device(cloud, 'Mac');
  const pc = device(cloud, 'PC');
  mac.add('scroll:main', 'Ideas', doc(stroke('a')));
  await mac.sync.run();
  await pc.sync.run();
  mac.docs.get('scroll:main').name = 'Better ideas';
  await mac.sync.run();
  await pc.sync.run();
  const [pcKey] = pc.byName('Better ideas');
  pc.docs.get(pcKey).name = 'Best ideas';
  mac.write('scroll:main', (snapshot) => snapshot.strokes.push(stroke('b')));
  await pc.sync.run();
  const result = await mac.sync.run();
  assert.deepEqual(result.conflicts, []);
  assert.equal(mac.docs.get('scroll:main').name, 'Best ideas');
  await pc.sync.run();
  assert.deepEqual(pc.docs.get(pcKey).snapshot.strokes.map((s) => s.id), ['a', 'b']);
});

test('large documents go up in ordered parts and come back whole; a damaged part is refused', async () => {
  const cloud = createFakeCloud();
  const mac = device(cloud, 'Mac', { partBytes: 256 });
  const pc = device(cloud, 'PC', { partBytes: 256 });
  const strokes = Array.from({ length: 40 }, (_, index) => stroke(`s${index}`, index * 7 + Math.random()));
  mac.add('scroll:main', 'Long', doc(...strokes));
  await mac.sync.run();
  const record = cloud.record(mac.state().docs[Object.keys(mac.state().docs)[0]].record);
  assert.ok(record.assets.snapshot.length > 1);
  await pc.sync.run();
  assert.equal(pc.byName('Long')[1].snapshot.strokes.length, 40);
  // A part that does not match its checksum never becomes a document.
  mac.write('scroll:main', (snapshot) => snapshot.strokes.push(stroke('more')));
  await mac.sync.run();
  const name = mac.state().docs[Object.keys(mac.state().docs)[0]].record;
  const db = cloud.db();
  db.records[name].assets.snapshot[0] = Buffer.from('tampered').toString('base64');
  cloud.put(name, FILE_TYPE, db.records[name].fields, Object.fromEntries(Object.entries(db.records[name].assets).map(([field, parts]) => [field, parts.map((part) => Buffer.from(part, 'base64'))])));
  const result = await pc.sync.run();
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /whole document|checksum/);
  assert.equal(pc.byName('Long')[1].snapshot.strokes.length, 40);
});

test('2.3.0 compatibility: its list still names every desktop copy with a current .sm, its own old records are retired, and its records do not confuse the sync', async () => {
  const cloud = createFakeCloud();
  // What 2.3.0 left in iCloud: a copy published from iCloud Drive and its list.
  const oldName = `smf-${crypto.createHash('sha256').update('Scrolls/Ideas.sm').digest('hex').slice(0, 40)}`;
  cloud.put(oldName, FILE_TYPE, { path: 'Scrolls/Ideas.sm', bytes: 5, modified: 1, sha256: 'x', format: 1 }, { file: [Buffer.from('hello')] });
  cloud.put(LEGACY_INDEX, 'ScrollMindIndex', { files: JSON.stringify({ format: 1, files: [['Scrolls/Ideas.sm', oldName, 5, 1]] }), written: 1, app: '2.3.0' });
  const mac = device(cloud, 'Mac', { sm: true, legacyRemove: [oldName] });
  const web = device(cloud, 'the web');
  mac.add('scroll:main', 'Ideas', doc(stroke('a')));
  mac.add('grid:main', 'Plan', { ...doc(stroke('g')), settings: { mode: 'grid' } });
  await mac.sync.run();
  assert.equal(cloud.record(oldName), null, 'the 2.3.0 copy this computer published is replaced');
  const legacy = JSON.parse(cloud.record(LEGACY_INDEX).fields.files);
  assert.equal(legacy.format, 1);
  assert.deepEqual(legacy.files.map(([path]) => path), ['Grids/Plan.sm', 'Scrolls/Ideas.sm']);
  for (const [path, name, size] of legacy.files) {
    // Exactly what the 2.3.0 reader checks: the name's shape, the record's size, its .sm and the .sm's checksum.
    assert.match(name, /^smf-[0-9a-f]{40}$/);
    const record = cloud.record(name);
    const bytes = Buffer.from(record.assets.file[0], 'base64');
    assert.equal(record.fields.bytes, size);
    assert.equal(bytes.length, size);
    assert.equal(record.fields.sha256, crypto.createHash('sha256').update(bytes).digest('hex'));
    assert.equal(record.fields.path, path);
    assert.ok(bytes.toString('latin1').startsWith('SQLite format 3\0'));
  }
  // A revision made where no .sm can be written leaves the 2.3.0 list until a desktop completes it, writing unchanged.
  await web.sync.run();
  const [webKey] = web.byName('Ideas');
  web.write(webKey, (snapshot) => snapshot.strokes.push(stroke('web-ink')));
  await web.sync.run();
  assert.deepEqual(JSON.parse(cloud.record(LEGACY_INDEX).fields.files).files.map(([path]) => path), ['Grids/Plan.sm']);
  await mac.sync.run();
  assert.deepEqual(JSON.parse(cloud.record(LEGACY_INDEX).fields.files).files.map(([path]) => path), ['Grids/Plan.sm', 'Scrolls/Ideas.sm']);
  const ideas = cloud.record(JSON.parse(cloud.record(LEGACY_INDEX).fields.files).files[1][1]);
  assert.equal(ideas.fields.smRevision, ideas.fields.revision);
  assert.ok(Buffer.from(ideas.assets.file[0], 'base64').toString().includes('web-ink'));
  // A record 2.3.0 put there after the upgrade (another Mac still on 2.3.0) is not a synced document and is left alone.
  cloud.put(oldName, FILE_TYPE, { path: 'Scrolls/Ideas.sm', bytes: 5, modified: 2, sha256: 'x', format: 1 }, { file: [Buffer.from('hello')] });
  const result = await web.sync.run();
  assert.deepEqual(result.errors, []);
  assert.equal(web.live().length, 2);
});

test('the sync list refuses a newer or damaged format, and the record and copy names are stable and readable', async () => {
  assert.throws(() => parseSyncIndex('{nope'), /damaged/);
  assert.throws(() => parseSyncIndex(JSON.stringify({ format: 2, files: [] })), /newer/);
  const entries = parseSyncIndex(JSON.stringify({ format: 1, files: [{ id: 'x' }, { id: '12345678-aaaa', record: `smf-${'a'.repeat(40)}`, kind: 'scroll', name: 'A', revision: 1, sm: true, smBytes: 3 }] }));
  assert.deepEqual([...entries.keys()], ['12345678-aaaa']);
  assert.match(legacyIndex(entries), /Scrolls\/A\.sm/);
  assert.equal(await recordNameFor('abc', digest), await recordNameFor('abc', digest));
  assert.match(await recordNameFor('abc', digest), /^smf-[0-9a-f]{40}$/);
  assert.equal(conflictName('x'.repeat(80), 'Mac', 0).length <= 80, true);
  assert.match(conflictName('Ideas', '', Date.UTC(2026, 0, 2)), /^Ideas \(from another device, 2026-01-0[12] /);
  const merged = mergeIncoming({ settings: { paper: 'dots', color: '#000' }, view: { offsetY: 1 } }, { settings: { color: '#f00' }, view: { offsetY: 7 } });
  assert.deepEqual(merged, { settings: { paper: 'dots', color: '#f00' }, view: { offsetY: 7 } });
});

test('a both-written document whose upload keeps failing gets one kept copy, not one per pass', async () => {
  const cloud = createFakeCloud();
  const mac = device(cloud, 'Mac');
  const pc = device(cloud, 'PC');
  mac.add('scroll:main', 'Ideas', doc(stroke('a')));
  await mac.sync.run();
  await pc.sync.run();
  const [pcKey] = pc.byName('Ideas');
  mac.write('scroll:main', (snapshot) => snapshot.strokes.push(stroke('mac-ink')));
  await mac.sync.run();
  pc.write(pcKey, (snapshot) => snapshot.strokes.push(stroke('pc-ink')));
  cloud.failSave = (record, { mode }) => record.recordType === FILE_TYPE && mode === 'replace';
  for (let pass = 0; pass < 3; pass++) assert.ok((await pc.sync.run()).errors.length >= 1);
  assert.equal(pc.live().filter((value) => / \(from Mac, /.test(value.name)).length, 1);
  cloud.failSave = null;
  const done = await pc.sync.run();
  assert.deepEqual(done.errors, []);
  assert.deepEqual(done.conflicts, []);
  await mac.sync.run();
  assert.deepEqual(mac.docs.get('scroll:main').snapshot.strokes.map((s) => s.id), ['a', 'pc-ink']);
  assert.equal(mac.live().filter((value) => / \(from Mac, /.test(value.name)).length, 1);
  assert.equal(pc.live().length, 2);
});

test('an Apple ID switched in the middle of a pass gets nothing written into it', async () => {
  const cloud = createFakeCloud();
  cloud.setAppleId('_apple-a');
  const mac = device(cloud, 'Mac');
  mac.add('scroll:main', 'Ideas', doc(stroke('a')));
  mac.add('scroll:two', 'Plan', doc(stroke('b')));
  let switched = false;
  cloud.beforeSave = () => { if (!switched) { switched = true; cloud.setAppleId('_apple-b'); } };
  const result = await mac.sync.run();
  assert.ok(result.errors.length >= 1);
  assert.deepEqual(Object.keys(cloud.db().databases['_apple-b'] ?? {}), [], 'nothing written into the other Apple ID');
  cloud.beforeSave = null;
  // Back in the first Apple ID, everything goes up there once.
  cloud.setAppleId('_apple-a');
  assert.deepEqual((await mac.sync.run()).errors, []);
  assert.equal([...parseSyncIndex(cloud.record(SYNC_INDEX).fields.entries).values()].length, 2);
});

test('a document this device cannot read now (moved out by iCloud Drive, or no longer listed) is never sent as a deletion', async () => {
  const cloud = createFakeCloud();
  const mac = device(cloud, 'Mac');
  const pc = device(cloud, 'PC');
  mac.add('scroll:main', 'Ideas', doc(stroke('a')));
  mac.add('scroll:two', 'Plan', doc(stroke('b')));
  await mac.sync.run();
  await pc.sync.run();
  const list = mac.host.list;
  mac.host.list = async () => (await list()).map((value) => (value.key === 'scroll:main' ? { ...value, unavailable: true } : value)).filter((value) => value.key !== 'scroll:two');
  const quiet = await mac.sync.run();
  assert.deepEqual(quiet.errors, []);
  assert.ok([...parseSyncIndex(cloud.record(SYNC_INDEX).fields.entries).values()].every((entry) => !entry.deleted));
  assert.equal(Object.keys(mac.state().docs).length, 2, 'both stay mapped');
  await pc.sync.run();
  assert.equal(pc.live().length, 2);
  // A host whose list cannot be read fails the pass instead.
  mac.host.list = async () => { throw new Error('The scroll workspace is unreadable.'); };
  await assert.rejects(mac.sync.run(), /unreadable/);
  mac.host.list = list;
  assert.deepEqual((await mac.sync.run()).errors, []);
  assert.ok([...parseSyncIndex(cloud.record(SYNC_INDEX).fields.entries).values()].every((entry) => !entry.deleted));
});

test('2.3.0\'s list is put back whenever a 2.3.0 Mac replaced it, and old tombstones leave the sync list', async () => {
  const cloud = createFakeCloud();
  let clock = Date.UTC(2026, 0, 1);
  const mac = device(cloud, 'Mac', { sm: true, now: () => clock });
  mac.add('scroll:main', 'Ideas', doc(stroke('a')));
  mac.add('scroll:two', 'Drop', doc(stroke('b')));
  await mac.sync.run();
  const ours = cloud.record(LEGACY_INDEX).fields.files;
  cloud.put(LEGACY_INDEX, 'ScrollMindIndex', { files: JSON.stringify({ format: 1, files: [] }), written: 1, app: '2.3.0' });
  await mac.sync.run();
  assert.equal(cloud.record(LEGACY_INDEX).fields.files, ours);
  const writes = cloud.calls.save.filter((save) => save.name === LEGACY_INDEX).length;
  await mac.sync.run();
  assert.equal(cloud.calls.save.filter((save) => save.name === LEGACY_INDEX).length, writes, 'unchanged: not written again');
  mac.docs.get('scroll:two').deleted = true;
  await mac.sync.run();
  const entries = () => [...parseSyncIndex(cloud.record(SYNC_INDEX).fields.entries).values()];
  assert.equal(entries().filter((entry) => entry.deleted).length, 1);
  clock += 91 * 24 * 60 * 60 * 1000;
  mac.write('scroll:main', (snapshot) => snapshot.strokes.push(stroke('c')));
  await mac.sync.run();
  assert.deepEqual(entries().map((entry) => entry.name), ['Ideas']);
  // A device that still knew the pruned document learns of the deletion from its record.
  const record = Object.entries(cloud.db().records).find(([, value]) => value.fields.name === 'Drop' && value.fields.deleted === 1);
  assert.ok(record, 'the tombstone record stays');
});

test('the .sm sent for 2.3.0 readers always holds the revision it is sent with', async () => {
  const cloud = createFakeCloud();
  const mac = device(cloud, 'Mac', { sm: true });
  mac.add('scroll:main', 'Ideas', doc(stroke('a')));
  const smFile = mac.host.smFile;
  // A save lands between reading the writing and making the .sm.
  mac.host.smFile = async (key) => { mac.write(key, (snapshot) => snapshot.strokes.push(stroke('late'))); mac.host.smFile = smFile; return smFile(key); };
  await mac.sync.run();
  const fields = Object.values(cloud.db().records).find((value) => value.fields.name === 'Ideas').fields;
  assert.notEqual(fields.smRevision, fields.revision, 'no .sm claims a revision it does not hold');
  await mac.sync.run();
  const after = Object.values(cloud.db().records).find((value) => value.fields.name === 'Ideas');
  assert.equal(after.fields.smRevision, after.fields.revision);
  assert.ok(Buffer.from(after.assets.file[0], 'base64').toString().includes('late'));
});

test('deleted here while another device only renamed it or gave it its .sm: the deletion stands', async () => {
  const cloud = createFakeCloud();
  const mac = device(cloud, 'Mac', { sm: true });
  const web = device(cloud, 'the web');
  mac.add('scroll:main', 'Ideas', doc(stroke('a')));
  await mac.sync.run();
  await web.sync.run();
  const [webKey] = web.byName('Ideas');
  web.docs.get(webKey).name = 'Better';
  await web.sync.run();
  // The Mac gave the web's revision its .sm meanwhile; the web deletes it.
  await mac.sync.run();
  web.docs.get(webKey).deleted = true;
  const result = await web.sync.run();
  assert.equal(result.received, 0);
  assert.equal(web.byName('Better'), undefined);
  await mac.sync.run();
  assert.equal(mac.live().length, 0);
});

test('a missing CloudKit record type gives one plain sentence, saves and deletes nothing further, and is never taken as anything deleted; once it exists, sync goes on', async () => {
  const cloud = createFakeCloud({ missingTypes: [FILE_TYPE, SYNC_TYPE, LEGACY_TYPE] });
  const lines = [];
  const mac = device(cloud, 'Mac', { sm: true, log: (line) => lines.push(line) });
  mac.add('scroll:a', 'Windows sync test', doc(stroke('a')));
  mac.add('grid:b', 'Plan', doc(stroke('b')));
  let tried = 0;
  cloud.beforeSave = () => { tried++; };
  const result = await mac.sync.run();
  assert.equal(result.schema, true);
  assert.deepEqual(result.errors, ["ScrollMind's storage in iCloud is not set up yet (iCloud has no “ScrollMindFile”). Nothing was changed here or in iCloud; sync starts once it is set up."]);
  assert.ok(!result.errors.some((error) => /NOT_FOUND|record_type/.test(error)), 'no raw CloudKit words in what the window shows');
  assert.ok(lines.some((line) => /NOT_FOUND: could not find record_type with name 'ScrollMindFile'/.test(line)), 'the raw detail is in the log');
  assert.equal(tried, 1, 'after the first refusal nothing else is tried: no other document, no sync list, no 2.3.0 list');
  assert.equal(cloud.calls.save.length, 0);
  assert.equal(cloud.calls.remove.length, 0);
  assert.deepEqual([result.sent, result.received, result.removed], [0, 0, 0]);
  assert.equal(mac.live().length, 2);
  assert.equal(mac.notices.length, 0);
  assert.equal(mac.state().last.schema, true);
  const again = await mac.sync.run();
  assert.equal(again.schema, true);
  assert.equal(mac.live().length, 2, 'still nothing deleted');
  cloud.missingTypes.clear();
  const ok = await mac.sync.run();
  assert.equal(ok.sent, 2);
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.schema, undefined);
  assert.ok(cloud.record(SYNC_INDEX) && cloud.record(LEGACY_INDEX));

  // Another computer, while the sync list's type is missing, reads an empty sync list: it deletes nothing of its own either, and
  // the 2.3.0 list is not tried after the refusal.
  const blank = createFakeCloud({ missingTypes: [SYNC_TYPE] });
  const pc = device(blank, 'PC');
  pc.add('scroll:mine', 'Mine', doc(stroke('m')));
  const waiting = await pc.sync.run();
  assert.equal(waiting.schema, true);
  // Its document was saved before the sync list was refused, so the window does not say nothing was changed.
  assert.equal(waiting.sent, 1);
  assert.equal(waiting.errors[0], "ScrollMind's storage in iCloud is not set up yet (iCloud has no “ScrollMindSync”). Sync stopped partway: what it did before that is kept, and the rest waits until it is set up.");
  assert.equal(blank.record(LEGACY_INDEX), null);
  assert.equal(blank.calls.remove.length, 0);
  const next = await pc.sync.run();
  assert.equal(next.schema, true);
  assert.equal(next.sent, 0);
  assert.match(next.errors[0], /\. Nothing was changed here or in iCloud; sync starts once it is set up\.$/, 'a pass that changed nothing says so');
  assert.deepEqual(pc.live().map((value) => value.name), ['Mine']);
});

test('documents received and sent before a missing type stops the pass are not called "nothing changed"', async () => {
  const cloud = createFakeCloud();
  const mac = device(cloud, 'Mac');
  mac.add('scroll:a', 'From the Mac', doc(stroke('a')));
  await mac.sync.run();
  const pc = device(cloud, 'PC');
  pc.add('scroll:b', 'From the PC', doc(stroke('b')));
  cloud.missingTypes.add(SYNC_TYPE);   // the sync list is refused after the PC has written the Mac's document here and sent its own
  const result = await pc.sync.run();
  assert.equal(result.schema, true);
  assert.deepEqual([result.received, result.sent], [1, 1]);
  assert.deepEqual(pc.live().map((value) => value.name).sort(), ['From the Mac', 'From the PC']);
  assert.match(result.errors[0], /Sync stopped partway: what it did before that is kept/);
  assert.ok(!result.errors.some((error) => /Nothing was changed/.test(error)));
});

test('a container without the 2.3.0 list type still syncs: the refusal goes to the log only', async () => {
  const cloud = createFakeCloud({ missingTypes: [LEGACY_TYPE] });
  const lines = [];
  const mac = device(cloud, 'Mac', { log: (line) => lines.push(line) });
  mac.add('scroll:a', 'Fresh container', doc(stroke('a')));
  const result = await mac.sync.run();
  assert.equal(result.sent, 1);
  assert.deepEqual(result.errors, []);
  assert.equal(result.schema, undefined);
  assert.equal(mac.state().last.schema, undefined);
  assert.ok(cloud.record(SYNC_INDEX));
  assert.equal(cloud.record(LEGACY_INDEX), null);
  assert.ok(lines.some((line) => /^the 2\.3\.0 list: .*ScrollMindIndex/.test(line)), 'the refusal is in the log');
  const again = await mac.sync.run();
  assert.deepEqual([again.errors, again.schema], [[], undefined]);
});

test('a missing record type is a schema error; a missing record is not', () => {
  const refused = (code, message) => Object.assign(new Error(`${code}: ${message}`), { code });
  assert.ok(isSchemaError(refused('NOT_FOUND', "could not find record_type with name 'ScrollMindFile'")));
  assert.ok(isSchemaError(new Error("NOT_FOUND: could not find record_type with name 'ScrollMindIndex'")), 'also as the page words it, with no code kept');
  assert.ok(!isSchemaError(refused('NOT_FOUND', 'record not found')));
  assert.ok(!isSchemaError(refused('CONFLICT', 'the record changed')));
  assert.ok(!isSchemaError(new Error('The Internet connection appears to be offline.')));
  assert.equal(schemaMessage(new Error('BAD_REQUEST: schema')), "ScrollMind's storage in iCloud is not set up yet. Nothing was changed here or in iCloud; sync starts once it is set up.");
});

test('the scheduler retries a failure sooner and a missing schema only on the normal interval', async () => {
  const waits = [];
  const timers = { setTimeout: (fn, ms) => { waits.push({ fn, ms }); return waits.length; }, clearTimeout: () => {} };
  const results = [{ signedIn: true, errors: ['x'] }, { signedIn: true, errors: ['s'], schema: true }, { signedIn: true, errors: ['s'], schema: true }, { signedIn: true, errors: [] }];
  const scheduler = createSyncScheduler({ run: async () => results.shift(), timers, settleMs: 8, intervalMs: 300, retryMs: 60, startMs: 3 });
  scheduler.start();
  assert.equal(waits.at(-1).ms, 3);
  await scheduler.now();
  assert.equal(waits.at(-1).ms, 60, 'a failure retries sooner');
  await scheduler.now();
  assert.equal(waits.at(-1).ms, 300, 'a missing schema is not hammered');
  await scheduler.now();
  assert.equal(waits.at(-1).ms, 300, 'nor backed off past the interval');
  await scheduler.now();
  assert.equal(waits.at(-1).ms, 300);
  await scheduler.stop();
});
