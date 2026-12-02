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
const { legacyRecords, createSyncService } = require('../src/main/icloud-sync-service.cjs');
const { createFakeCloud } = require('./support/fake-cloud.cjs');

const stroke = (id, x = 0) => ({ id, color: '#243743', width: 3, points: [{ x, y: 0, p: 0.5 }, { x: x + 4, y: 3, p: 0.5 }] });

/** One computer: a writing folder opened by the real document store, and the sync over it. */
async function computer(t, cloud, name, { legacyRemove = [], holdShown = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `scrollmind-sync-${name}-`));
  const store = createDocumentWorkspaces(root, { validate: validateSnapshot });
  t.after(async () => { await store.close().catch(() => {}); fs.rmSync(root, { recursive: true, force: true }); });
  await store.load();
  const notices = [];
  const host = createSyncHost({ dataDirectory: root, getStore: () => store, onNotify: (what) => notices.push(what), holdShown });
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

test('the sign-in page is ScrollMind\'s own, with only the container settings put in, Apple\'s button only in a hidden holder, and Apple\'s hosts recognised (never opened there)', () => {
  const html = pageHTML(CLOUD);
  assert.ok(html.includes('"container":"iCloud.com.seancheren.acctmind"'));
  assert.ok(html.includes('https://cdn.apple-cloudkit.com/ck/2/cloudkit.js'));
  assert.ok(!html.includes('/*PAGE*/') && !html.includes('/*CONFIG*/'));
  assert.ok(html.includes('newRecordsBatch') && html.includes('scrollmindWeb') && html.includes('fetchRecords'), 'the page script is inlined');
  assert.ok(!/notepad|notemind/i.test(html), 'nothing of NoteMind is left in the page');
  assert.equal((html.match(/<script/g) || []).length, 3);
  for (const ok of ['https://idmsa.apple.com/IDMSWebAuth/auth', 'https://appleid.apple.com/x', 'https://api.apple-cloudkit.com/']) assert.ok(isApple(new URL(ok)), ok);
  for (const bad of ['https://apple.com.example.com/', 'https://notapple.com/', 'https://seancheren.com/']) assert.ok(!isApple(new URL(bad)), bad);
  assert.match(html, /<div id="scrollmind-web-apple" hidden aria-hidden="true"><div id="scrollmind-web-apple-in"><\/div><div id="scrollmind-web-apple-out"><\/div><\/div>/, 'Apple\'s buttons are drawn where nobody sees them');
  assert.match(html, /<button type="button" id="scrollmind-web-sign-in" class="primary" hidden>Sign in with Apple ID…<\/button>/);
  assert.equal(CLOUD.site, 'https://seancheren.com');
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
  // A call for the Apple ID a pass began with, made after another signed in, is refused before it reaches the page.
  const before = calls.length;
  await assert.rejects(cloud.save({ recordName: 'smf-a', fields: {}, assets: {} }, { mode: 'replace', tag: 't1', appleId: '_apple-b' }), (error) => error.code === 'AUTH');
  await assert.rejects(cloud.fetch(['smf-a'], ['name'], { appleId: '_apple-b' }), (error) => error.code === 'AUTH');
  await assert.rejects(cloud.remove(['smf-a'], { appleId: '_apple-b' }), (error) => error.code === 'AUTH');
  assert.equal(calls.length, before);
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

test('a Scroll iCloud Drive moved out of this Mac (Optimize Storage) is not a deletion, and a damaged workspace list stops the pass', async (t) => {
  const cloud = createFakeCloud();
  const mac = await computer(t, cloud, 'Mac');
  const pc = await computer(t, cloud, 'PC');
  await mac.store.save(validateSnapshot({ version: 1, strokes: [stroke('m1')], markers: [], settings: {} }));
  const id = await mac.store.sync.add('scroll', { name: 'Away', document: validateSnapshot({ version: 1, strokes: [stroke('a1')], markers: [], settings: {} }) });
  await mac.sync.run();
  await pc.sync.run();
  const file = mac.store.sync.fileOf('scroll', id);
  fs.renameSync(file, path.join(path.dirname(file), '.scroll.sm.icloud'));
  assert.equal((await mac.host.list()).find((doc) => doc.key === `scroll:${id}`).unavailable, true);
  const quiet = await mac.sync.run();
  assert.deepEqual(quiet.errors, []);
  await pc.sync.run();
  assert.ok(pc.store.workspaceState().scrolls.some((scroll) => scroll.name === 'Away'), 'still on the other computer');
  fs.renameSync(path.join(path.dirname(file), '.scroll.sm.icloud'), file);
  // A workspace list that cannot be read: the pass fails, nothing is sent as deleted.
  const manifest = path.join(mac.root, 'workspace.json');
  const good = fs.readFileSync(manifest);
  fs.writeFileSync(manifest, '{ not json');
  await assert.rejects(mac.sync.run(), /unreadable/);
  fs.writeFileSync(manifest, JSON.stringify({ version: 99, scrolls: [] }));
  await assert.rejects(mac.sync.run(), /newer ScrollMind/);
  fs.writeFileSync(manifest, good);
  await mac.sync.run();
  await pc.sync.run();
  assert.ok(pc.store.workspaceState().scrolls.some((scroll) => scroll.name === 'Away'));
  assert.ok(JSON.parse(cloud.record(SYNC_INDEX).fields.entries).files.every((entry) => !entry.deleted), 'nothing was ever sent as deleted');
});

test('every write through the store moves the fingerprint, even one the file system clock cannot see; scrolling does not stop another version coming in', async (t) => {
  const cloud = createFakeCloud();
  const mac = await computer(t, cloud, 'Mac');
  const id = await mac.store.sync.add('scroll', { name: 'Other', document: validateSnapshot({ version: 1, strokes: [stroke('o1')], markers: [], settings: {} }) });
  const key = `scroll:${id}`;
  const before = await mac.host.fingerprint(key);
  // The same bytes again with the file's times put back: only the store's own count can tell.
  const file = mac.store.sync.fileOf('scroll', id);
  const stat = fs.statSync(file);
  await mac.store.sync.replace('scroll', id, validateSnapshot({ version: 1, strokes: [stroke('o1')], markers: [], settings: {} }));
  fs.utimesSync(file, stat.atime, stat.mtime);
  assert.notEqual(await mac.host.fingerprint(key), before);
  // Only the view moved since the sync read it: another version still goes in, with the view as it is now.
  await mac.store.save(validateSnapshot({ version: 1, strokes: [stroke('m1')], markers: [], settings: {}, view: { offsetY: 0 } }));
  const read = await mac.host.read('scroll:main');
  const looked = await mac.host.fingerprint('scroll:main');
  await mac.store.saveChanges({ view: { offsetY: 700 } });
  const incoming = validateSnapshot({ version: 1, strokes: [stroke('m1'), stroke('p1', 40)], markers: [], settings: {}, view: { offsetY: 0 } });
  const { contentOf, canonical, mergeIncoming } = await import('../src/core/icloud-sync.mjs');
  const hash = (snapshot) => canonical(contentOf(snapshot));
  await mac.host.replace('scroll:main', { snapshot: incoming, name: 'Scroll 1' }, { fingerprint: looked, unchanged: async (current) => hash(current) === hash(read), merge: (current) => mergeIncoming(incoming, current) });
  const now = await mac.store.getSnapshot();
  assert.deepEqual(now.strokes.map((s) => s.id), ['m1', 'p1']);
  assert.equal(now.view.offsetY, 700);
  // Writing since is refused.
  const looked2 = await mac.host.fingerprint('scroll:main');
  const read2 = await mac.host.read('scroll:main');
  await mac.store.saveChanges({ upserts: [stroke('late', 90)] });
  await assert.rejects(mac.host.replace('scroll:main', { snapshot: incoming, name: 'Scroll 1' }, { fingerprint: looked2, unchanged: async (current) => hash(current) === hash(read2) }), (error) => error.code === 'LOCAL_CHANGED');
  assert.deepEqual((await mac.store.getSnapshot()).strokes.map((s) => s.id), ['m1', 'p1', 'late']);
});

test('the document on screen changes only while its window holds it, and the window gets the new version to show', async (t) => {
  const cloud = createFakeCloud();
  const holds = [];
  let answer = true;
  const holdShown = async (key) => {
    holds.push(['hold', key]);
    if (!answer) throw Object.assign(new Error('busy'), { code: 'LOCAL_CHANGED' });
    return async (update) => holds.push(['release', update && { key: update.key, strokes: update.document?.strokes.map((s) => s.id), removed: update.removed, generation: update.workspace?.generation }]);
  };
  const mac = await computer(t, cloud, 'Mac', { holdShown });
  const pc = await computer(t, cloud, 'PC');
  await mac.store.save(validateSnapshot({ version: 1, strokes: [stroke('m1')], markers: [], settings: {} }));
  await mac.sync.run();
  await pc.sync.run();
  const pcCopy = pc.store.workspaceState().scrolls.find((scroll) => scroll.name === 'Scroll 1' && scroll.id !== 'main') ?? pc.store.workspaceState().scrolls.find((scroll) => !scroll.open);
  await pc.store.sync.replace('scroll', pcCopy.id, validateSnapshot({ version: 1, strokes: [stroke('m1'), stroke('p1', 30)], markers: [], settings: {} }));
  await pc.sync.run();
  // Refused by the window (writing under way): nothing changes, and it is an error to retry later.
  answer = false;
  const busy = await mac.sync.run();
  assert.equal(busy.errors.length, 1);
  assert.deepEqual((await mac.store.getSnapshot()).strokes.map((s) => s.id), ['m1']);
  answer = true;
  await mac.sync.run();
  assert.deepEqual((await mac.store.getSnapshot()).strokes.map((s) => s.id), ['m1', 'p1']);
  assert.deepEqual(holds.at(-1), ['release', { key: 'scroll:main', strokes: ['m1', 'p1'], removed: undefined, generation: 1 }]);
  assert.equal(mac.store.workspaceState().generation, 1);
  // Without a hold, the store refuses to change the shown document.
  await assert.rejects(mac.store.sync.replace('scroll', 'main', validateSnapshot({ version: 1, strokes: [], markers: [], settings: {} }), { guardShown: true }), (error) => error.code === 'LOCAL_CHANGED');
  // Removed elsewhere: held, removed, released so the window moves off it.
  await pc.store.sync.remove('scroll', pcCopy.id);
  await pc.sync.run();
  await mac.sync.run();
  assert.equal(holds.at(-1)[1].removed, true);
});

/** WCAG contrast of two #rrggbb colours. */
function contrast(one, two) {
  const lum = (hex) => {
    const [r, g, b] = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [hi, lo] = [lum(one), lum(two)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

test('the sync window\'s main button (Sync now, Sign in with Apple ID…) is readable in light and dark', () => {
  const html = fs.readFileSync(new URL('../src/main/icloud-web.html', import.meta.url), 'utf8');
  const css = /<style>([\s\S]*?)<\/style>/.exec(html)[1];
  const vars = (block) => Object.fromEntries([...block.matchAll(/--([\w-]+):(#[0-9a-f]{6})/gi)].map(([, name, value]) => [name, value.toLowerCase()]));
  const light = vars(/^:root\{([^}]*)\}/m.exec(css)[1]);
  const dark = { ...light, ...vars(/@media \(prefers-color-scheme:dark\)\{:root\{([^}]*)\}/.exec(css)[1]) };
  // Every rule for the main button takes its text colour from --on-accent, so no later rule puts white back on light cyan.
  const rules = [...css.matchAll(/button\.primary\{([^}]*)\}/g)].map(([, body]) => body);
  assert.ok(rules.length >= 1);
  for (const body of rules) if (/(^|;)color:/.test(body)) assert.match(body, /(^|;)color:var\(--on-accent\)/);
  assert.match(rules.at(-1), /background:var\(--accent\)/);
  assert.ok(contrast(light['on-accent'], light.accent) >= 3, 'light: white on the deeper cyan');
  assert.ok(contrast(dark['on-accent'], dark.accent) >= 4.5, 'dark: dark text on the light cyan');
  assert.ok(contrast('#ffffff', dark.accent) < 3, 'white on the dark-mode cyan would be the bug');
});

test('a missing CloudKit record type shows one plain sentence in the sync window; the raw refusal is only in the log, and nothing here changes', async (t) => {
  const cloud = createFakeCloud({ missingTypes: ['ScrollMindFile', 'ScrollMindSync', 'ScrollMindIndex'] });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scrollmind-sync-schema-'));
  const store = createDocumentWorkspaces(root, { validate: validateSnapshot });
  const lines = [];
  const service = createSyncService({ dataDirectory: root, getStore: () => store, cloud, log: (line) => lines.push(line), startMs: 0, intervalMs: 60_000, retryMs: 50 });
  t.after(async () => { await service.dispose(); await store.close().catch(() => {}); fs.rmSync(root, { recursive: true, force: true }); });
  await store.load();
  await store.save(validateSnapshot({ version: 1, strokes: [stroke('w1')], markers: [], settings: { paper: 'dots' } }));
  await store.renameScroll('main', 'Windows sync test');
  await store.switchWorkspace('grid');
  await store.save(validateSnapshot({ version: 1, strokes: [stroke('g1')], markers: [], settings: { mode: 'grid' } }));
  const before = JSON.stringify(store.workspaceState());
  const result = await service.now();
  assert.equal(result.schema, true);
  const shown = (await service.summary()).error;
  assert.equal(shown, "ScrollMind's storage in iCloud is not set up yet (iCloud has no “ScrollMindFile”). Nothing was changed here or in iCloud; sync starts once it is set up.");
  assert.doesNotMatch(shown, /NOT_FOUND|record_type|and \d+ more/);
  assert.ok(lines.some((line) => /NOT_FOUND: could not find record_type with name 'ScrollMindFile'/.test(line)), 'the detail is kept in the log');
  assert.equal(cloud.calls.save.length, 0);
  assert.equal(cloud.calls.remove.length, 0);
  assert.equal(JSON.stringify(store.workspaceState()), before);
  assert.deepEqual((await store.sync.read('scroll', 'main')).strokes.map((s) => s.id), ['w1']);
  assert.deepEqual((await store.sync.read('grid', 'main')).strokes.map((s) => s.id), ['g1']);
});
