'use strict';

// iCloud sync in the desktop app (Mac and Windows alike): src/core/icloud-sync.mjs over this computer's writing folder
// (src/main/icloud-sync-host.cjs) and the signed-in Apple ID's private CloudKit database, reached through the iCloud Sync window
// (src/main/icloud-web-bridge.cjs). Nothing happens until an Apple ID signs in there; from then on it syncs soon after launch,
// a few seconds after writing settles, every few minutes, and again after a failure until it catches up. Signing out stops it;
// what each Apple ID last agreed with iCloud is kept, so signing back in carries on without sending or fetching anything twice.
// Any Electron host of ScrollMind's document store can run it (MindSuite Desktop included): it needs the store, the data folder
// and somewhere to tell the page what changed.

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createSyncHost, digest, codec, jsonStore, deviceName } = require('./icloud-sync-host.cjs');

const START_MS = 20000;

/** Record names 2.3.0's Scrolls on the Web published from this computer, which sync replaces. */
function legacyRecords(file) {
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { appleId: state?.appleId ?? null, names: Object.values(state?.records || {}).map((record) => record?.name).concat(Object.values(state?.removing || {})).filter((name) => typeof name === 'string' && /^smf-[0-9a-f]{40}$/.test(name)) };
  } catch { return { appleId: null, names: [] }; }
}

// `holdShown`: see createSyncHost (src/main/icloud-sync-host.cjs); an app with a window passes it so the document on screen is
// never changed behind it.
function createSyncService({ dataDirectory, getStore, config, icon, log = () => {}, onChanged = () => {}, openReader = () => {}, holdShown = null, cloud: givenCloud = null, startMs = START_MS, settleMs, intervalMs, retryMs }) {
  const appDirectory = path.join(dataDirectory, 'App');
  const stateFile = path.join(appDirectory, 'icloud-sync-state.json');
  const legacyFile = path.join(appDirectory, 'icloud-web-state.json');
  const store = jsonStore(stateFile);
  let bridge = null;
  let lastResult = null;
  let disposed = false;
  const legacy = legacyRecords(legacyFile);

  const getBridge = () => bridge ??= require('./icloud-web-bridge.cjs').createWebBridge({
    config, icon, log, openReader, summary,
    syncNow: () => { void ready.then(() => { if (!disposed) scheduler.start(0); }); },
    onState: (state, before) => {
      void ready.then(() => {
        if (disposed) return;
        if (!before) { if (state.signedIn && !scheduler.active()) scheduler.start(0); return; }
        if (state.signedIn && !before.signedIn) scheduler.start(0);
        else if (!state.signedIn && before.signedIn) void signOut();
      });
    },
  });
  const cloud = givenCloud ?? require('./icloud-web-bridge.cjs').cloudFromBridge({ appleId: () => getBridge().appleId(), call: (...args) => getBridge().call(...args), remove: (...args) => getBridge().remove(...args) });
  const host = createSyncHost({ dataDirectory, getStore, log, holdShown, onNotify: (what) => { try { onChanged(what); } catch (error) { log(`iCloud sync: ${error?.message ?? error}`); } } });

  let engine = null;
  let scheduler = null;
  const ready = (async () => {
    const { createSync, createSyncScheduler } = await import(pathToFileURL(path.join(__dirname, '../core/icloud-sync.mjs')).href);
    const { validateSnapshot } = await import(pathToFileURL(path.join(__dirname, '../core/model.mjs')).href);
    engine = createSync({ host, cloud, store, digest, codec, validate: validateSnapshot, device: deviceName(), log: (line) => log(`iCloud sync: ${line}`), legacyRemove: legacy.names });
    scheduler = createSyncScheduler({
      run: () => engine.run(), startMs, ...(settleMs ? { settleMs } : {}), ...(intervalMs ? { intervalMs } : {}), ...(retryMs ? { retryMs } : {}),
      log: (line) => log(`iCloud sync: ${line}`),
      onResult: (result) => {
        lastResult = result;
        if (result?.signedIn && !result.errors?.length && legacy.names.length) { fs.rmSync(legacyFile, { force: true }); legacy.names = []; }
        if (result?.sent || result?.received || result?.removed) log(`iCloud sync: ${result.sent} sent, ${result.received} received, ${result.removed} removed${result.conflicts?.length ? `, ${result.conflicts.length} kept both` : ''}`);
        bridge?.sendSummary();
      },
    });
  })();

  async function summary() {
    await ready;
    const value = await engine.summary();
    const errors = lastResult?.errors || [];
    // A missing schema is said in one plain sentence; anything else that failed is in the log.
    const error = lastResult?.signedIn === false || !errors.length ? null : lastResult.schema || errors.length === 1 ? errors[0] : `${errors[0]} (and ${errors.length - 1} more)`;
    return { ...value, error };
  }

  async function signOut() {
    await ready;
    await scheduler.stop();
    await engine.signOut();
    lastResult = null;
    bridge?.sendSummary();
  }

  /** Was an Apple ID signed in when this computer last synced (or, before 2.4, published)? Then sync from launch unasked. */
  async function wasSignedIn() {
    await ready;
    return Boolean(await engine.wasSignedIn() || legacy.appleId);
  }

  return {
    ready,
    /** Launch: sync soon if this computer was signed in. */
    async startup() { await ready; if (!disposed && (givenCloud || await wasSignedIn())) scheduler.start(); },
    /** Writing changed: sync once it settles. */
    changed() { if (scheduler?.active()) scheduler.changed(); },
    /** Sync now (tests, and Sync now in the window). */
    async now() { await ready; if (!scheduler.active()) scheduler.start(startMs); return scheduler.now(); },
    /** The iCloud Sync window: sign in or out, see what synced. */
    show() { if (givenCloud) { void this.now(); return; } getBridge().show(); },
    summary,
    signOut,
    async dispose() { disposed = true; await ready.catch(() => {}); await scheduler?.stop(); bridge?.dispose(); bridge = null; },
  };
}

module.exports = { createSyncService, legacyRecords };
