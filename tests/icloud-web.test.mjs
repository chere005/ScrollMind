import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { validateSnapshot } from '../src/core/model.mjs';
import { readScrollMindFile } from '../src/core/sm-file.mjs';
import { createSync, LEGACY_INDEX, SYNC_INDEX } from '../src/core/icloud-sync.mjs';

// iCloud sync on the desktop: the CloudKit settings and sign-in page (src/main/icloud-web*.cjs), the bridge's CloudKit calls, and
// src/core/icloud-sync.mjs over real writing folders (src/main/icloud-sync-host.cjs + the document store), two "computers"
// sharing one fake CloudKit database (tests/support/fake-cloud.cjs).
const require = createRequire(import.meta.url);
const { CLOUD, FILE_TYPE, INDEX_TYPE, recordName } = require('../src/main/icloud-web.cjs');
const { pageHTML, isApple, uploadAsset, downloadAsset, cloudFromBridge } = require('../src/main/icloud-web-bridge.cjs');
const { createDocumentWorkspaces } = require('../src/main/documents.cjs');
const { createSyncHost, digest, codec, jsonStore } = require('../src/main/icloud-sync-host.cjs');
const { legacyRecords } = require('../src/main/icloud-sync-service.cjs');
const { createFakeCloud } = require('./support/fake-cloud.cjs');

const stroke = (id, x = 0) => ({ id, color: '#243743', width: 3, points: [{ x, y: 0, p: 0.5 }, { x: x + 4, y: 3, p: 0.5 }] });

/** One computer: a writing folder opened by the real document store, and the sync over it. */
async function computer(t, cloud, name, { legacyRemove = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `scrollmind-sync-${name}-`));
  const store = createDocumentWorkspaces(root, { validate: validateSnapshot });
  t.after(async () => { await store.close().catch(() => {}); fs.rmSync(root, { recursive: true, force: true }); });
  await store.load();
  const notices = [];
  const host = createSyncHost({ dataDirectory: root, getStore: () => store, onNotify: (what) => notices.push(what) });
  const sync = createSync({ host, cloud, store: jsonStore(path.join(root, 'App', 'icloud-sync-state.json')), digest, codec, validate: validateSnapshot, device: name, legacyRemove });
  return { root, store, host, sync, notices };
}

test('the container and web token are the ones NoteMind uses, and the sign-in page has the seancheren.com origin the token allows', () => {
  assert.equal(CLOUD.container, 'iCloud.com.seancheren.acctmind');
  assert.equal(CLOUD.environment, 'development');
  assert.equal(CLOUD.apiToken, '61dc739a9fdb70f28ea080bc17c5ef420164be6e50ccd77ed4e791d714bd364f', 'the token NoteMind and the site\'s tab use');
  assert.equal(new URL(CLOUD.page).origin, 'https://seancheren.com');
  assert.equal(FILE_TYPE, 'ScrollMindFile');
  assert.equal(INDEX_TYPE, 'ScrollMindIndex');
});

test('the sign-in page is ScrollMind\'s own, with only the container settings put in, and the sign-in window only goes to Apple', () => {
  const html = pageHTML(CLOUD);
  assert.ok(html.includes('"container":"iCloud.com.seancheren.acctmind"'));
  assert.ok(html.includes('https://cdn.apple-cloudkit.com/ck/2/cloudkit.js'));
  assert.ok(!html.includes('/*PAGE*/') && !html.includes('/*CONFIG*/'));
  assert.ok(html.includes('newRecordsBatch') && html.includes('scrollmindWeb') && html.includes('fetchRecords'), 'the page script is inlined');
  assert.ok(!/notepad|notemind/i.test(html), 'nothing of NoteMind is left in the page');
  assert.equal((html.match(/<script/g) || []).length, 3);
  for (const ok of ['https://idmsa.apple.com/IDMSWebAuth/auth', 'https://appleid.apple.com/x', 'https://api.apple-cloudkit.com/']) assert.ok(isApple(new URL(ok)), ok);
  for (const bad of ['https://apple.com.example.com/', 'https://notapple.com/', 'https://seancheren.com/']) assert.ok(!isApple(new URL(bad)), bad);
});

test('an asset upload sends raw bytes to Apple\'s HTTPS endpoint and refuses redirects and foreign hosts', async () => {
  const bytes = Buffer.from([0, 255, 1]), asset = { receipt: 'asset-receipt', size: bytes.length }, address = 'https://cvws.icloud-content.com/upload';
  let calls = 0;
  const send = async (url, options) => {
    calls++;
    assert.equal(url, address);
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    assert.equal(options.body, bytes);
    return Response.json({ singleFile: asset });
  };
  assert.deepEqual(await uploadAsset(address, bytes, { send }), { singleFile: asset });
  for (const foreign of ['http://cvws.icloud-content.com/upload', 'https://cvws.icloud-content.com.example/upload', 'https://cvws.icloud-content.com:9000/upload', 'https://private@cvws.icloud-content.com/upload']) {
    await assert.rejects(uploadAsset(foreign, bytes, { send }), /unexpected file upload host/);
  }
  assert.equal(calls, 1);
});

test('an asset download comes only from Apple\'s content hosts over HTTPS, without credentials or redirects', async () => {
  let calls = 0;
  const send = async (url, options) => { calls++; assert.equal(options.redirect, 'error'); assert.equal(options.credentials, 'omit'); return new Response(new Uint8Array([1, 2, 3])); };
  assert.deepEqual([...await downloadAsset('https://cvws.icloud-content.com/B/abc/snapshot', { send })], [1, 2, 3]);
  for (const foreign of ['http://cvws.icloud-content.com/x', 'https://cvws.icloud-content.com.example/x', 'https://evil.example/x', 'https://cvws.icloud-content.com:444/x']) {
    await assert.rejects(downloadAsset(foreign, { send }), /unexpected download host/);
  }
  assert.equal(calls, 1);
});

test('the bridge carries the sync\'s reads and writes: records by name, tags back, conflicts as conflicts, downloads within the size', async () => {
  const calls = [];
  const bridge = {
    appleId: async () => '_apple-a',
    remove: async (names, id) => calls.push(['remove', names, id]),
    call: async (op, payload, record) => {
      calls.push([op, payload.mode ?? null, payload.tag ?? null, record?.recordName ?? null]);
      if (op === 'fetch') return { records: [{ name: 'smf-a', tag: 't1', fields: { name: 'A' }, assets: { snapshot: ['https://x.icloud-content.com/1'] } }] };
      if (payload.tag === 'stale') throw Object.assign(new Error('CONFLICT: changed'), { code: 'CONFLICT', conflict: true });
      return { tag: 't2' };
    },
  };
  const cloud = cloudFromBridge(bridge, { send: async () => new Response(new Uint8Array(10)) });
  const found = await cloud.fetch(['smf-a', 'smf-b'], ['name']);
  assert.deepEqual([...found.keys()], ['smf-a']);
  assert.equal(await cloud.save({ recordName: 'smf-a', fields: {}, assets: {} }, { mode: 'replace', tag: 't1' }), 't2');
  await assert.rejects(cloud.save({ recordName: 'smf-a', fields: {}, assets: {} }, { mode: 'replace', tag: 'stale' }), (error) => error.conflict === true);
  await assert.rejects(cloud.download(['https://x.icloud-content.com/1'], 4), /more than the document holds/);
  assert.equal((await cloud.download(['https://x.icloud-content.com/1'], 10)).length, 10);
  await cloud.remove(['smf-a']);
  assert.deepEqual(calls.map(([op, mode]) => (op === 'remove' ? [op] : [op, mode])), [['fetch', null], ['save', 'replace'], ['save', 'replace'], ['remove']]);
});

test('two computers keep the same Scrolls and Grids: new, written, renamed, deleted into the recoverable archive, and a conflict keeps both', async (t) => {
  const cloud = createFakeCloud();
  const mac = await computer(t, cloud, 'Mac');
  const pc = await computer(t, cloud, 'PC');
  await mac.store.save(validateSnapshot({ version: 1, strokes: [stroke('m1')], markers: [], settings: { paper: 'dots' }, view: { offsetY: 40 } }));
  await mac.store.renameScroll('main', 'Ideas');
  await mac.store.switchWorkspace('grid');
  await mac.store.save(validateSnapshot({ version: 1, strokes: [stroke('g1')], markers: [], settings: { mode: 'grid' } }));
  assert.equal((await mac.sync.run()).sent, 2);
  const arrived = await pc.sync.run();
  assert.equal(arrived.received, 2);
  assert.deepEqual(arrived.errors, []);
  // Arrivals are closed documents of their own kind: nothing jumps in front of the PC's own writing.
  const pcIdeas = pc.store.workspaceState().scrolls.find((scroll) => scroll.name === 'Ideas');
  assert.equal(pcIdeas.open, false);
  assert.deepEqual((await pc.store.sync.read('scroll', pcIdeas.id)).strokes.map((s) => s.id), ['m1']);
  assert.equal((await pc.store.sync.read('scroll', pcIdeas.id)).settings.paper, 'dots');
  const pcGrid = (await pc.host.list()).find((doc) => doc.kind === 'grid' && doc.key !== 'grid:main');
  assert.deepEqual((await pc.host.read(pcGrid.key)).strokes.map((s) => s.id), ['g1']);
  // Written on the PC (its active Scroll is another one, so this goes through the store's own queue) comes back to the Mac's open one.
  await pc.store.sync.replace('scroll', pcIdeas.id, validateSnapshot({ version: 1, strokes: [stroke('m1'), stroke('p1', 30)], markers: [], settings: { paper: 'dots' } }));
  await pc.sync.run();
  await mac.store.switchWorkspace('scroll');
  await mac.sync.run();
  assert.deepEqual((await mac.store.getSnapshot()).strokes.map((s) => s.id), ['m1', 'p1']);
  assert.equal((await mac.store.getSnapshot()).view.offsetY, 40, 'the Mac keeps its own view');
  assert.deepEqual(mac.notices.at(-1).changed, ['scroll:main']);
  // Renamed on the Mac.
  await mac.store.renameScroll('main', 'Better ideas');
  await mac.sync.run();
  await pc.sync.run();
  assert.ok(pc.store.workspaceState().scrolls.some((scroll) => scroll.name === 'Better ideas'));
  // Both write at once: the PC keeps its own and gains the Mac's beside it.
  await mac.store.saveChanges({ upserts: [stroke('m2', 60)] });
  await pc.store.sync.replace('scroll', pcIdeas.id, validateSnapshot({ version: 1, strokes: [stroke('m1'), stroke('p1', 30), stroke('p2', 90)], markers: [], settings: { paper: 'dots' } }));
  await mac.sync.run();
  const clash = await pc.sync.run();
  assert.equal(clash.conflicts.length, 1);
  assert.match(clash.conflicts[0].copy, /^Better ideas \(from Mac, /);
  const copy = pc.store.workspaceState().scrolls.find((scroll) => scroll.name === clash.conflicts[0].copy);
  assert.deepEqual((await pc.store.sync.read('scroll', copy.id)).strokes.map((s) => s.id), ['m1', 'p1', 'm2']);
  await mac.sync.run();
  assert.deepEqual((await mac.store.getSnapshot()).strokes.map((s) => s.id), ['m1', 'p1', 'p2']);
  assert.ok(mac.store.workspaceState().scrolls.some((scroll) => scroll.name === clash.conflicts[0].copy));
  // Deleted on the PC: the Mac moves it to Deleted Scrolls, recoverable, and shows another.
  await pc.store.sync.remove('scroll', pcIdeas.id);
  await pc.sync.run();
  const gone = await mac.sync.run();
  assert.equal(gone.removed, 1);
  assert.ok(!mac.store.workspaceState().scrolls.some((scroll) => scroll.name === 'Better ideas'));
  assert.equal(fs.readdirSync(path.join(mac.root, 'Deleted Scrolls')).length, 1);
});

test('another version is not put into a document written to since the sync looked at it', async (t) => {
  const cloud = createFakeCloud();
  const mac = await computer(t, cloud, 'Mac');
  await mac.store.save(validateSnapshot({ version: 1, strokes: [stroke('m1')], markers: [], settings: {} }));
  const before = await mac.host.fingerprint('scroll:main');
  await mac.store.saveChanges({ upserts: [stroke('late', 50)] });
  await assert.rejects(mac.host.replace('scroll:main', { snapshot: validateSnapshot({ version: 1, strokes: [], markers: [], settings: {} }), name: 'Scroll 1' }, { fingerprint: before }), (error) => error.code === 'LOCAL_CHANGED');
  assert.deepEqual((await mac.store.getSnapshot()).strokes.map((s) => s.id), ['m1', 'late']);
});

test('the desktop attaches a .sm the 2.3.0 reader opens, lists it the 2.3.0 way, and retires what 2.3.0 published from this computer', async (t) => {
  const cloud = createFakeCloud();
  const old = recordName('Scrolls/Scroll 1.sm');
  cloud.put(old, FILE_TYPE, { path: 'Scrolls/Scroll 1.sm', bytes: 1, modified: 1, sha256: 'x', format: 1 }, { file: [Buffer.from('x')] });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scrollmind-legacy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'icloud-web-state.json'), JSON.stringify({ appleId: '_apple-a', records: { 'Scrolls/Scroll 1.sm': { name: old, size: 1, mtime: 1 } }, removing: {} }));
  const legacy = legacyRecords(path.join(root, 'icloud-web-state.json'));
  assert.deepEqual(legacy, { appleId: '_apple-a', names: [old] });
  const mac = await computer(t, cloud, 'Mac', { legacyRemove: legacy.names });
  await mac.store.save(validateSnapshot({ version: 1, strokes: [stroke('s1'), stroke('s2')], markers: [], settings: {} }));
  await mac.sync.run();
  assert.equal(cloud.record(old), null);
  const list = JSON.parse(cloud.record(LEGACY_INDEX).fields.files);
  assert.equal(cloud.record(LEGACY_INDEX).recordType, INDEX_TYPE);
  assert.deepEqual(list.files.map(([rel]) => rel), ['Scrolls/Scroll 1.sm']);
  const record = cloud.record(list.files[0][1]);
  const bytes = Buffer.from(record.assets.file[0], 'base64');
  assert.equal(record.fields.sha256, crypto.createHash('sha256').update(bytes).digest('hex'));
  const opened = readScrollMindFile(new Uint8Array(bytes));
  assert.equal(opened.kind, 'scroll');
  assert.deepEqual(opened.snapshot.strokes.map((s) => s.id), ['s1', 's2']);
  assert.ok(cloud.record(SYNC_INDEX));
});
