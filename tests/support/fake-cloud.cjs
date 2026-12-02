'use strict';
// A stand-in for one Apple ID's private CloudKit database, for tests: records with change tags (a save naming a stale tag is refused
// as CloudKit refuses it), assets fetched by URL, and switches for being offline or failing a chosen save part-way. Kept in memory, or
// in a folder (cloud.json) so two app runs in the UI tests share one "iCloud". `missingTypes` stands for a development schema without
// a record type: a save of one is refused the way CloudKit refuses it (NOT_FOUND: could not find record_type).
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function createFakeCloud({ dir = null, appleId = '_apple-a', ignoreOffline = false, missingTypes = [] } = {}) {
  const file = dir && path.join(dir, 'cloud.json');
  // One database per Apple ID, as CloudKit's private databases are; `records` is the signed-in one's.
  const shape = (db) => { db.databases ??= {}; Object.defineProperty(db, 'records', { get: () => (db.databases[db.appleId ?? ''] ??= {}), enumerable: false, configurable: true }); return db; };
  let memory = shape({ appleId, databases: {} });
  const load = () => {
    if (!file) return memory;
    try { return shape(JSON.parse(fs.readFileSync(file, 'utf8'))); } catch { return shape({ appleId, databases: {} }); }
  };
  const store = (db) => {
    if (!file) { memory = db; return; }
    fs.mkdirSync(dir, { recursive: true });
    const temporary = `${file}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(db));
    fs.renameSync(temporary, file);
  };
  const cloud = {
    offline: false,
    failSave: null,         // (record, options) => true: the save fails before CloudKit takes it (an interrupted upload)
    beforeSave: null,       // (record, options) => void: runs first, e.g. another device saving in between
    missingTypes: new Set(missingTypes),   // record types the schema does not have (clear it to "set the schema up")
    calls: { fetch: 0, save: [], remove: [], download: 0 },
    db: () => load(),
    get appleIdValue() { return load().appleId; },
    setAppleId(value) { const db = load(); db.appleId = value; store(db); },
    record: (name) => load().records[name] ?? null,
  };
  // A file named `offline` in the folder takes every app sharing it offline (a device made with ignoreOffline stays on).
  const network = () => { if (cloud.offline || (dir && !ignoreOffline && fs.existsSync(path.join(dir, 'offline')))) throw Object.assign(new Error('The Internet connection appears to be offline.'), { code: 'NETWORK_ERROR' }); };
  const ck = (code, message) => Object.assign(new Error(`${code}: ${message}`), { code, conflict: code === 'CONFLICT' || code === 'EXISTS' });
  // A call made for one Apple ID while another is signed in is refused, as the sign-in page refuses it.
  const signedAs = (options) => { if (options?.appleId !== undefined && options.appleId !== load().appleId) throw Object.assign(new Error('The Apple ID changed. Sign in again to continue.'), { code: 'AUTH' }); };
  const toBytes = (value) => Buffer.from(value.buffer ? Buffer.from(value.buffer, value.byteOffset, value.byteLength) : value);

  cloud.appleId = async () => { network(); return load().appleId; };
  cloud.fetch = async (names, _keys, options) => {
    network();
    signedAs(options);
    cloud.calls.fetch++;
    const db = load();
    const out = new Map();
    for (const name of names) {
      const record = db.records[name];
      if (!record) continue;
      const assets = {};
      for (const [field, parts] of Object.entries(record.assets || {})) assets[field] = parts.map((_, index) => `https://fake.icloud-content.com/${name}/${field}/${index}/${record.tag}`);
      out.set(name, { name, tag: record.tag, fields: structuredClone(record.fields), assets });
    }
    return out;
  };
  cloud.download = async (urls) => {
    network();
    cloud.calls.download++;
    const db = load();
    const chunks = urls.map((url) => {
      const [, name, field, index, tag] = new URL(url).pathname.split('/');
      const record = db.records[name];
      if (!record || record.tag !== tag) throw new Error('The asset address has expired.');
      return Buffer.from(record.assets[field][Number(index)], 'base64');
    });
    return new Uint8Array(Buffer.concat(chunks));
  };
  cloud.save = async (record, { mode = 'create', tag = null, ...options } = {}) => {
    network();
    await cloud.beforeSave?.(record, { mode, tag });
    signedAs(options);
    if (cloud.failSave?.(record, { mode, tag })) throw new Error('The network connection was lost.');
    if (cloud.missingTypes.has(record.recordType)) throw ck('NOT_FOUND', `could not find record_type with name '${record.recordType}'`);
    const db = load();
    const there = db.records[record.recordName];
    if (mode === 'create' && there) throw ck('EXISTS', 'record already exists');
    if ((mode === 'replace' || mode === 'update') && !there) throw ck('NOT_FOUND', 'record not found');
    if ((mode === 'replace' || mode === 'update') && there.tag !== tag) throw ck('CONFLICT', 'the record changed');
    const assets = {};
    for (const [field, value] of Object.entries(record.assets || {})) assets[field] = value.items.map((item) => toBytes(item.bytes).toString('base64'));
    const next = mode === 'update'
      ? { recordType: there.recordType, fields: { ...there.fields, ...structuredClone(record.fields) }, assets: { ...there.assets, ...assets } }
      : { recordType: record.recordType, fields: structuredClone(record.fields), assets };
    next.tag = crypto.randomUUID().slice(0, 8);
    db.records[record.recordName] = next;
    store(db);
    cloud.calls.save.push({ name: record.recordName, mode, fields: record.fields });
    return next.tag;
  };
  cloud.remove = async (names, options) => {
    network();
    signedAs(options);
    const db = load();
    for (const name of names) delete db.records[name];
    store(db);
    cloud.calls.remove.push([...names]);
  };
  /** Another device's hand on the database: write fields straight in (a new tag), as a 2.3.0 Mac or a damaged client might. */
  cloud.put = (name, recordType, fields, assets = {}) => {
    const db = load();
    db.records[name] = { recordType, fields, assets: Object.fromEntries(Object.entries(assets).map(([field, parts]) => [field, parts.map((part) => Buffer.from(part).toString('base64'))])), tag: crypto.randomUUID().slice(0, 8) };
    store(db);
  };
  return cloud;
}

module.exports = { createFakeCloud };
