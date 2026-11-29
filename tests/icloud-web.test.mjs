import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { validateSnapshot } from '../src/core/model.mjs';
import { readScrollMindFile } from '../src/core/sm-file.mjs';

// Scrolls on the web (src/main/icloud-web.cjs): the iCloud Drive/ScrollMind copies mirrored into CloudKit records, against a
// temporary folder and a bridge that stands in for CloudKit. The last case runs the real Copy to iCloud Drive in front of it.
const require = createRequire(import.meta.url);
const { createWebPublisher, listFiles, recordName, isScrollPath, CLOUD, FILE_TYPE, INDEX_TYPE, INDEX_NAME, ASSET_BYTES } = require('../src/main/icloud-web.cjs');
const { pageHTML, isApple, uploadAsset } = require('../src/main/icloud-web-bridge.cjs');
const { createWorkspace } = require('../src/main/workspace.cjs');
const { createICloudCopy } = require('../src/main/icloud-copy.cjs');

function fakeCloud() {
  const cloud = { appleId: '_apple-a', records: new Map(), saves: [], removes: [], fail: null };
  cloud.bridge = {
    appleId: async () => cloud.appleId,
    save: async (record) => {
      if (cloud.fail?.(record)) throw new Error('QUOTA_EXCEEDED: no room');
      cloud.saves.push(record);
      cloud.records.set(record.recordName, { ...record, file: record.file ? { name: record.file.name, bytes: Buffer.from(record.file.bytes) } : null });
    },
    remove: async (names) => { cloud.removes.push(names); for (const name of names) cloud.records.delete(name); },
  };
  return cloud;
}
function fakeTimers() {
  const timers = [];
  return { timers, setTimeout: (fn) => { const timer = { fn, unref() {} }; timers.push(timer); return timer; }, clearTimeout: (timer) => { const i = timers.indexOf(timer); if (i >= 0) timers.splice(i, 1); } };
}
function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scrollmind-icloud-web-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = path.join(root, 'iCloud Drive', 'ScrollMind'), stateFile = path.join(root, 'data', 'icloud-web-state.json');
  fs.mkdirSync(target, { recursive: true });
  const cloud = fakeCloud(), fake = fakeTimers(), logs = [];
  const publisher = createWebPublisher({ target, stateFile, bridge: cloud.bridge, app: '9.9.0', log: (line) => logs.push(line), timers: fake });
  const write = (rel, content = 'x', time) => {
    const file = path.join(target, ...rel.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    if (time) fs.utimesSync(file, time, time);
    return file;
  };
  const index = () => JSON.parse(cloud.records.get(INDEX_NAME).fields.files);
  return { root, target, stateFile, cloud, publisher, write, timers: fake.timers, logs, index };
}

test('the container and web token are the ones NoteMind uses, and the sign-in page has the seancheren.com origin the token allows', () => {
  assert.equal(CLOUD.container, 'iCloud.com.seancheren.acctmind');
  assert.equal(CLOUD.environment, 'development');
  assert.equal(CLOUD.apiToken, '61dc739a9fdb70f28ea080bc17c5ef420164be6e50ccd77ed4e791d714bd364f', 'the token NoteMind and the site\'s tab use');
  assert.equal(new URL(CLOUD.page).origin, 'https://seancheren.com');
  assert.equal(FILE_TYPE, 'ScrollMindFile');
  assert.equal(INDEX_TYPE, 'ScrollMindIndex');
});

test('only Scrolls/<name>.sm and Grids/<name>.sm are published; hidden, unfinished, deeper and other files are not', async (t) => {
  const s = setup(t);
  for (const rel of ['Scrolls/A.sm', 'Grids/G.sm', 'Scrolls/Mine.txt', 'Scrolls/.A.sm.0f8f.tmp', 'Scrolls/sub/Deep.sm', 'Other/X.sm', 'Top.sm', 'Scrolls/B.sm.icloud']) s.write(rel);
  s.write('Grids/.H.sm.icloud'); s.write('Scrolls/.Notes.txt.icloud');
  const placeholders = [];
  assert.deepEqual((await listFiles(s.target, { onPlaceholder: (rel) => placeholders.push(rel) })).map((file) => file.rel), ['Grids/G.sm', 'Scrolls/A.sm']);
  assert.deepEqual(placeholders, ['Grids/H.sm'], 'an iCloud placeholder names the copy it stands for; one for another kind of file is ignored');
  assert.ok(isScrollPath('Scrolls/a.SM') && !isScrollPath('Scrolls/.a.sm') && !isScrollPath('Grids/a/b.sm'));
  assert.match(recordName('Scrolls/A.sm'), /^smf-[0-9a-f]{40}$/);
});

test('every copy becomes one record with its bytes and facts; an index names them all', async (t) => {
  const s = setup(t), time = new Date('2026-11-20T10:00:00Z');
  s.write('Scrolls/Ideas.sm', 'ideas bytes', time);
  s.write('Grids/Grid.sm', 'grid bytes');
  assert.deepEqual(await s.publisher.publish(), { signedIn: true, uploaded: 2, removed: 0, failed: 0 });
  const ideas = s.cloud.records.get(recordName('Scrolls/Ideas.sm'));
  assert.equal(ideas.recordType, FILE_TYPE);
  assert.equal(ideas.file.bytes.toString(), 'ideas bytes');
  assert.equal(ideas.file.name, 'Ideas.sm');
  assert.deepEqual(ideas.fields, { path: 'Scrolls/Ideas.sm', bytes: 11, modified: time.getTime(), sha256: crypto.createHash('sha256').update('ideas bytes').digest('hex'), format: 1 });
  assert.deepEqual(s.index(), { format: 1, files: [['Grids/Grid.sm', recordName('Grids/Grid.sm'), 10, s.index().files[0][3]], ['Scrolls/Ideas.sm', recordName('Scrolls/Ideas.sm'), 11, time.getTime()]] });
  const head = s.cloud.records.get(INDEX_NAME);
  assert.equal(head.recordType, INDEX_TYPE);
  assert.equal(head.fields.app, '9.9.0');
  assert.equal(typeof head.fields.written, 'number');
  const summary = s.publisher.summary();
  assert.equal(summary.scrolls, 1);
  assert.equal(summary.grids, 1);
  assert.equal(summary.error, null);
});

test('only what changed is sent again; what is gone is deleted; nothing changed sends nothing', async (t) => {
  const s = setup(t);
  s.write('Scrolls/A.sm', 'a'); s.write('Scrolls/B.sm', 'b');
  await s.publisher.publish();
  s.cloud.saves.length = 0;
  assert.deepEqual(await s.publisher.publish(), { signedIn: true, uploaded: 0, removed: 0, failed: 0 });
  assert.equal(s.cloud.saves.length, 0, 'nothing changed: not even the index is sent');
  s.write('Scrolls/A.sm', 'a2', new Date(Date.now() + 5000));
  fs.rmSync(path.join(s.target, 'Scrolls', 'B.sm'));
  assert.deepEqual(await s.publisher.publish(), { signedIn: true, uploaded: 1, removed: 1, failed: 0 });
  assert.equal(s.cloud.records.get(recordName('Scrolls/A.sm')).file.bytes.toString(), 'a2');
  assert.deepEqual(s.cloud.removes, [[recordName('Scrolls/B.sm')]]);
  assert.deepEqual(s.index().files.map((entry) => entry[0]), ['Scrolls/A.sm']);
});

test('signed out, nothing is sent; another Apple ID gets everything again; signing out forgets what was sent', async (t) => {
  const s = setup(t);
  s.write('Scrolls/A.sm', 'a');
  s.cloud.appleId = null;
  assert.deepEqual(await s.publisher.publish(), { signedIn: false, uploaded: 0, removed: 0, failed: 0 });
  assert.equal(s.cloud.saves.length, 0);
  assert.equal(s.publisher.wasSignedIn(), false);
  s.cloud.appleId = '_apple-a';
  await s.publisher.publish();
  assert.equal(s.publisher.wasSignedIn(), true, 'a computer that published publishes again at start and on change');
  s.cloud.appleId = '_apple-b'; s.cloud.saves.length = 0;
  await s.publisher.publish();
  assert.deepEqual(s.cloud.saves.map((record) => record.recordName).sort(), [INDEX_NAME, recordName('Scrolls/A.sm')].sort(), 'a different Apple ID has none of them yet');
  await s.publisher.forget();
  assert.equal(s.publisher.wasSignedIn(), false);
});

test('a copy iCloud refuses is logged and tried again later, a few times; the others still go', async (t) => {
  const s = setup(t);
  s.write('Scrolls/Big.sm', 'big'); s.write('Scrolls/Small.sm', 's');
  s.cloud.fail = (record) => record.recordName === recordName('Scrolls/Big.sm');
  const result = await s.publisher.publish();
  assert.equal(result.uploaded, 1); assert.equal(result.failed, 1);
  assert.ok(s.logs.some((line) => line.includes('Big.sm') && line.includes('QUOTA_EXCEEDED')), s.logs.join('\n'));
  assert.deepEqual(s.index().files.map((entry) => entry[0]), ['Scrolls/Small.sm'], 'the index names only what iCloud has');
  assert.equal(s.publisher.summary().error, 'Some scrolls could not be sent to iCloud.');
  assert.equal(s.timers.length, 1, 'a retry is waiting');
  s.cloud.fail = null;
  s.timers.shift();
  await s.publisher.publish();
  assert.deepEqual(s.index().files.map((entry) => entry[0]), ['Scrolls/Big.sm', 'Scrolls/Small.sm']);
  s.cloud.fail = () => true;
  s.write('Scrolls/Big.sm', 'bigger', new Date(Date.now() + 5000));
  let runs = 0;
  for (; runs < 10; runs++) { await s.publisher.publish(); if (!s.timers.length) break; s.timers.shift(); }
  assert.equal(runs, 5, 'five retries after the first failure, then it waits for the next change');
});

test('changes settle before publishing, and a change during a run publishes again after it', async (t) => {
  const s = setup(t);
  s.write('Scrolls/A.sm', 'a');
  s.publisher.changed(); s.publisher.changed();
  assert.equal(s.timers.length, 1);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const save = s.cloud.bridge.save;
  s.cloud.bridge.save = async (record) => { await gate; return save(record); };
  const first = s.publisher.publish();
  const second = s.publisher.publish();
  assert.equal(first, second, 'one run at a time');
  release(); await first;
  assert.equal(s.timers.length, 1, 'the change that arrived during the run is published after it settles');
});

test('a large copy uploads in ordered parts, and is listed only once the index is saved', async (t) => {
  const s = setup(t);
  const bytes = Buffer.concat([Buffer.alloc(ASSET_BYTES, 0x41), Buffer.from('last part')]);
  s.write('Scrolls/Large.sm', bytes);
  s.cloud.fail = (record) => record.recordName === INDEX_NAME;
  assert.equal((await s.publisher.publish()).failed, 1);
  const file = s.cloud.saves.find((record) => record.recordName === recordName('Scrolls/Large.sm'));
  assert.equal(file.file, undefined);
  assert.deepEqual(file.parts.map((part) => [part.name, part.bytes.length]), [['part-0', ASSET_BYTES], ['part-1', 9]]);
  assert.deepEqual(Buffer.concat(file.parts.map((part) => part.bytes)), bytes);
  assert.equal(s.publisher.summary().scrolls, 0, 'not on the web until the index names it');
  s.cloud.fail = null;
  assert.equal((await s.publisher.publish()).uploaded, 0, 'the file is not sent twice');
  assert.equal(s.publisher.summary().scrolls, 1);
});

test('while iCloud holds a copy only as a placeholder, what was published stays published', async (t) => {
  const s = setup(t);
  const file = s.write('Scrolls/Keep.sm', 'abc');
  await s.publisher.publish();
  fs.renameSync(file, path.join(s.target, 'Scrolls', '.Keep.sm.icloud'));
  await s.publisher.publish();
  assert.deepEqual(s.index().files.map((entry) => entry[0]), ['Scrolls/Keep.sm']);
  assert.equal(s.cloud.removes.length, 0);
});

test('a placeholder keeps only its own copy: another copy deleted meanwhile still leaves the web', async (t) => {
  const s = setup(t);
  const a = s.write('Scrolls/A.sm', 'a');
  s.write('Scrolls/B.sm', 'b');
  await s.publisher.publish();
  fs.renameSync(a, path.join(s.target, 'Scrolls', '.A.sm.icloud'));
  fs.rmSync(path.join(s.target, 'Scrolls', 'B.sm'));
  assert.deepEqual(await s.publisher.publish(), { signedIn: true, uploaded: 0, removed: 1, failed: 0 });
  assert.deepEqual(s.cloud.removes, [[recordName('Scrolls/B.sm')]]);
  assert.ok(s.cloud.records.has(recordName('Scrolls/A.sm')));
  assert.deepEqual(s.index().files.map((entry) => entry[0]), ['Scrolls/A.sm']);
});

test('a gone copy leaves the index before its record is deleted; a failed index save keeps the record until the index is saved', async (t) => {
  const s = setup(t);
  s.write('Scrolls/A.sm', 'a'); s.write('Scrolls/B.sm', 'b');
  await s.publisher.publish();
  fs.rmSync(path.join(s.target, 'Scrolls', 'B.sm'));
  s.cloud.fail = (record) => record.recordName === INDEX_NAME;
  assert.deepEqual(await s.publisher.publish(), { signedIn: true, uploaded: 0, removed: 0, failed: 1 });
  assert.equal(s.cloud.removes.length, 0, 'the old index still lists B, so B\'s record stays');
  assert.deepEqual(s.index().files.map((entry) => entry[0]), ['Scrolls/A.sm', 'Scrolls/B.sm']);
  s.cloud.fail = null;
  const order = [];
  const { save, remove } = s.cloud.bridge;
  s.cloud.bridge.save = async (record) => { order.push(record.recordName); return save(record); };
  s.cloud.bridge.remove = async (names) => { order.push('remove'); return remove(names); };
  assert.deepEqual(await s.publisher.publish(), { signedIn: true, uploaded: 0, removed: 1, failed: 0 });
  assert.deepEqual(order, [INDEX_NAME, 'remove']);
  assert.deepEqual(s.index().files.map((entry) => entry[0]), ['Scrolls/A.sm']);
  assert.ok(!s.cloud.records.has(recordName('Scrolls/B.sm')));
});

test('a deleted copy that comes back before its record is deleted keeps the record it is saved as again', async (t) => {
  const s = setup(t);
  s.write('Scrolls/A.sm', 'a'); s.write('Scrolls/B.sm', 'b');
  await s.publisher.publish();
  fs.rmSync(path.join(s.target, 'Scrolls', 'B.sm'));
  s.cloud.fail = (record) => record.recordName === INDEX_NAME;
  await s.publisher.publish();
  s.cloud.fail = null;
  s.write('Scrolls/B.sm', 'b again');
  assert.deepEqual(await s.publisher.publish(), { signedIn: true, uploaded: 1, removed: 0, failed: 0 });
  assert.equal(s.cloud.removes.length, 0);
  assert.equal(s.cloud.records.get(recordName('Scrolls/B.sm')).file.bytes.toString(), 'b again');
});

test('the sign-in page is ScrollMind\'s own, with only the container settings put in, and the sign-in window only goes to Apple', () => {
  const html = pageHTML(CLOUD);
  assert.ok(html.includes('"container":"iCloud.com.seancheren.acctmind"'));
  assert.ok(html.includes('https://cdn.apple-cloudkit.com/ck/2/cloudkit.js'));
  assert.ok(!html.includes('/*PAGE*/') && !html.includes('/*CONFIG*/'));
  assert.ok(html.includes('newRecordsBatch') && html.includes('scrollmindWeb'), 'the page script is inlined');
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

test('a save reaches the web: Copy to iCloud Drive tells the publisher, and the published bytes open in the reader as the same writing', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scrollmind-icloud-web-e2e-'));
  const data = path.join(root, 'ScrollMind'), cloudRoot = path.join(root, 'iCloud Drive'), target = path.join(cloudRoot, 'ScrollMind');
  fs.mkdirSync(path.join(data, 'App'), { recursive: true });
  fs.mkdirSync(cloudRoot, { recursive: true });
  fs.writeFileSync(path.join(data, 'App', 'icloud-copy.json'), JSON.stringify({ enabled: true }));
  const scrolls = createWorkspace(data, { validate: validateSnapshot });
  t.after(async () => { await scrolls.close().catch(() => {}); fs.rmSync(root, { recursive: true, force: true }); });
  const cloud = fakeCloud(), webTimers = fakeTimers(), copyTimers = fakeTimers();
  const publisher = createWebPublisher({ target, stateFile: path.join(data, 'App', 'icloud-web-state.json'), bridge: cloud.bridge, timers: webTimers });
  const copy = createICloudCopy({ dataDirectory: data, target, iCloudRoot: cloudRoot, prefsFile: path.join(data, 'App', 'icloud-copy.json'), stateFile: path.join(data, 'App', 'icloud-copy-state.json'), onChange: () => publisher.changed(), timers: copyTimers });
  const stroke = (id) => ({ id, color: '#243743', width: 3, points: [{ x: 0, y: 0, p: 0.5 }, { x: 4, y: 3, p: 0.5 }] });
  await scrolls.load();
  await scrolls.save(validateSnapshot({ version: 1, strokes: [stroke('s1'), stroke('s2')], markers: [], settings: {} }));
  const name = scrolls.workspaceState().scrolls.find((scroll) => scroll.id === 'main').name;
  assert.equal(webTimers.timers.length, 0);
  await copy.sync();
  assert.equal(webTimers.timers.length, 1, 'a new copy schedules a publish once it settles');
  webTimers.timers.shift();
  await publisher.publish();
  const record = cloud.records.get(recordName(`Scrolls/${name}.sm`));
  const opened = readScrollMindFile(new Uint8Array(record.file.bytes));
  assert.equal(opened.kind, 'scroll');
  assert.deepEqual(opened.snapshot.strokes.map((item) => item.id), ['s1', 's2']);
  assert.equal(record.fields.sha256, crypto.createHash('sha256').update(record.file.bytes).digest('hex'));
  await copy.sync();
  assert.equal(webTimers.timers.length, 0, 'nothing copied, nothing to publish');
});
