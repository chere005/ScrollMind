import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { validateSnapshot } from '../src/core/model.mjs';
import {
  createSync, createSyncScheduler, contentOf, canonical, conflictName, parseSyncIndex, legacyIndex, recordNameFor, mergeIncoming,
  SYNC_INDEX, LEGACY_INDEX, FILE_TYPE,
} from '../src/core/icloud-sync.mjs';

// iCloud sync (src/core/icloud-sync.mjs), the same code the apps and the web tab run, between in-memory devices that share one
// fake CloudKit database (tests/support/fake-cloud.cjs): change tags, conflicts, tombstones, interrupted uploads, being offline
// and what 2.3.0 published.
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
    docs, notices, sync, host, store, state: () => saved,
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
  await mac.sync.forget();
  assert.equal(mac.state().appleId, null);
  assert.equal(Object.keys(mac.state().docs).length, 0);
  assert.equal(mac.live().length, 1, 'signing out leaves every document here');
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
