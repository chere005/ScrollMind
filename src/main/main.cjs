'use strict';

const { app, BrowserWindow, Menu, ipcMain, screen, clipboard, shell, dialog, session } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');
const { createDocumentWorkspaces } = require('./documents.cjs');
const { createDocumentIO } = require('./document-io.cjs');
const { findScrollArgument, commandForInput } = require('./launch-args.cjs');
const { updateEligibility, loopbackFeed, macDeveloperId, updatesMenuPlace, createUpdater } = require('./updater.cjs');
const { helperPath, createNativePen, pagePoint } = require('./native-pen.cjs');
const { penAccessPrompt } = require('./pen-access.cjs');
const { createICloudCopy, iCloudDriveRoot } = require('./icloud-copy.cjs');
const { CLOUD } = require('./icloud-web.cjs');
const { createSyncService } = require('./icloud-sync-service.cjs');

app.setName('ScrollMind');
if (process.platform === 'win32') app.setAppUserModelId('com.seancheren.scrollmind');
const testing = process.env.SCROLLMIND_TEST === '1' || process.argv.includes('--smoke-test');
if (testing && process.platform === 'darwin') app.setActivationPolicy('accessory');
// Hidden Electron windows on Windows render ~1 frame/s, which starves synthetic mouse input in UI tests.
if (testing && process.platform === 'win32') app.commandLine.appendSwitch('disable-frame-rate-limit');
const dataDirectory = process.env.SCROLLMIND_DATA_DIR || path.join(app.getPath('documents'), 'ScrollMind');
app.setPath('userData', path.join(dataDirectory, 'App'));
app.setAppLogsPath(path.join(dataDirectory, 'Logs'));
// Copy to iCloud Drive (src/main/icloud-copy.cjs). A test run, or one with its own writing folder, never reaches the real iCloud
// Drive: only SCROLLMIND_ICLOUD_DIR gives it a place to copy to.
const windowIcon = (() => { const file = path.join(__dirname, '../../build/icon.png'); return require('node:fs').existsSync(file) ? file : undefined; })();
const icloudCopy = (() => {
  const given = process.env.SCROLLMIND_ICLOUD_DIR;
  const root = given ? path.dirname(path.resolve(given)) : testing || process.env.SCROLLMIND_DATA_DIR ? null : iCloudDriveRoot(app.getPath('home'));
  return createICloudCopy({
    dataDirectory, target: given ? path.resolve(given) : root && path.join(root, 'ScrollMind'), iCloudRoot: root,
    prefsFile: path.join(dataDirectory, 'App', 'icloud-copy.json'), stateFile: path.join(dataDirectory, 'App', 'icloud-copy-state.json'),
    log: (line) => logTo('icloud-copy.log')('info', line),
  });
})();
// iCloud sync (src/main/icloud-sync-service.cjs, src/core/icloud-sync.mjs): every Scroll and Grid kept the same on each computer
// and the web through the private iCloud database of the Apple ID signed in under File > Sync with iCloud (or the sidebar's
// iCloud sync…), on the Mac and on Windows alike. Nothing happens until an Apple ID signs in there. A test run reaches no iCloud:
// only SCROLLMIND_FAKE_CLOUD (a folder standing in for one Apple ID's database) gives it one.
// The window holds the document on screen while iCloud sync replaces or removes it (src/main/icloud-sync-host.cjs): it saves what
// it has, takes no edits, and on release shows the new version in place (or moves off a removed one). A window not yet listening
// has nothing on screen to keep.
const syncHolds = new Map();
let syncListener = null;
let syncHoldSeq = 0;
ipcMain.on('sync:listening', (event) => { if (window && !window.isDestroyed() && event.sender === window.webContents) syncListener = event.sender; });
ipcMain.on('sync:held', (event, value) => {
  const id = value?.id;
  const waiting = syncHolds.get(id);
  if (!waiting || event.sender !== syncListener) return;
  syncHolds.delete(id);
  waiting(value.ok === true);
});
async function holdShown(key) {
  const contents = window && !window.isDestroyed() ? window.webContents : null;
  if (!contents || syncListener !== contents || contents.isLoading()) return async () => {};
  const id = ++syncHoldSeq;
  const ok = await new Promise((resolve) => {
    syncHolds.set(id, resolve);
    setTimeout(() => { if (syncHolds.delete(id)) resolve(false); }, 15_000).unref?.();
    contents.send('sync:hold', { id, key });
  });
  if (!ok) throw Object.assign(new Error('This document is open and being written in; iCloud brings the other version in when writing pauses.'), { code: 'LOCAL_CHANGED' });
  return async (update) => { if (!contents.isDestroyed()) contents.send('sync:release', { id, ...(update || {}) }); };
}
const icloudSync = (() => {
  const log = (line) => logTo('icloud-sync.log')('info', line);
  const fake = testing && process.env.SCROLLMIND_FAKE_CLOUD;
  if (testing && !fake) return { available: false, changed() {}, show() {}, async startup() {}, async dispose() {} };
  const cloud = fake ? require(path.join(__dirname, '../../tests/support/fake-cloud.cjs')).createFakeCloud({ dir: path.resolve(fake) }) : null;
  const service = createSyncService({
    dataDirectory, getStore: () => store, config: CLOUD, icon: windowIcon, log, cloud, holdShown,
    ...(fake ? { startMs: 300, settleMs: 500, intervalMs: 60_000, retryMs: 700 } : {}),
    openReader: () => { void shell.openExternal('https://seancheren.com/MindSuite/#scrollmind').catch(() => {}); },
    onChanged: (what) => {
      icloudCopy.changed();
      if (window && !window.isDestroyed()) window.webContents.send('sync:changed', what);
    },
  });
  return { available: true, ...service, show: () => service.show() };
})();
/** The IPC calls that change writing; each brings the iCloud copies up to date once writing settles. */
const WRITING_CHANGES = new Set(['notebook:save', 'scroll:save-changes', 'scroll:open', 'workspace:new', 'workspace:rename', 'workspace:delete', 'workspace:close', 'workspace:select']);

let window;
let store;
let documents;
const pendingOpenPaths = [];
if (process.platform === 'win32') { const file = findScrollArgument(process.argv); if (file) pendingOpenPaths.push(file); }
let closing = false;
let allowClose = false;
let testClipboard = '';
let rendererReady = false;
let pendingClose = false;
let updates = null;
let updatesOffReason = 'Updates are not available.';
let installAfterClose = false;

function logTo(name) {
  return (level, text) => {
    const file = path.join(app.getPath('logs'), name);
    fs.mkdir(path.dirname(file), { recursive: true })
      .then(async () => {
        if ((await fs.stat(file).catch(() => null))?.size > 256 * 1024) await fs.rename(file, file.replace(/\.log$/, '.old.log'));
        await fs.appendFile(file, `${new Date().toISOString()} ${level} ${String(text).slice(0, 500)}\n`);
      })
      .catch(() => {});
  };
}
const logUpdate = logTo('update.log');
const logPen = logTo('pen.log');

// The Wacom One 12's side buttons, read from the display itself so the driver's button assignments cannot hide them.
let nativePen = null;
function forwardNativePen(state) {
  if (!window || window.isDestroyed()) return;
  // The display says where its pen is in its own panel; the page needs that as a point in this window.
  let point = null;
  if (Number.isFinite(state?.x) && Number.isFinite(state?.y)) {
    const display = screen.getAllDisplays().find((candidate) => /wacom/i.test(candidate.label)) ?? screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    point = pagePoint(state, display, window.getContentBounds(), window.webContents.getZoomFactor());
  }
  window.webContents.send('pen:native', point ? { ...state, ...point } : state);
}
ipcMain.on('pen:log', (_event, text) => logPen('page', String(text).slice(0, 240)));
function startNativePen() {
  // Tests drive the same path by hand: app.evaluate(() => globalThis.scrollmindNativePen({ lower, upper, tip, range })).
  if (testing) { globalThis.scrollmindNativePen = forwardNativePen; return; }
  const file = helperPath({ packaged: app.isPackaged, resourcesPath: process.resourcesPath, root: path.join(__dirname, '..', '..'), platform: process.platform });
  if (!file) return;
  let asked = false;
  nativePen = createNativePen({
    file, onState: forwardNativePen, log: (text) => logPen('info', text),
    // A pen display is there but macOS is holding back its reports: say so once, plainly, and point at the switch.
    onAccess: (status) => { if (!asked && penAccessPrompt(status)) { asked = true; setTimeout(() => { void showPenAccess(); }, 1500); } },
  });
  nativePen.start();
}

async function showPenAccess() {
  const status = nativePen?.status() ?? { access: null, opened: false };
  const prompt = penAccessPrompt(status, { manual: true });
  const options = { type: 'info', message: prompt.message, detail: prompt.detail, buttons: prompt.buttons, defaultId: 0, cancelId: prompt.buttons.length - 1, noLink: true };
  const { response } = window && !window.isDestroyed() ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options);
  if (prompt.opensSettings && response === 0) {
    await nativePen?.requestAccess();
    await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent');
  }
}

function startUpdates() {
  const feed = testing ? loopbackFeed(process.env.SCROLLMIND_UPDATE_FEED) : null;
  const bundle = path.resolve(path.dirname(process.execPath), '..', '..');
  const eligible = updateEligibility({
    platform: process.platform, packaged: app.isPackaged, testing, feedOverride: Boolean(feed),
    hasFeedFile: app.isPackaged && require('node:fs').existsSync(path.join(process.resourcesPath, 'app-update.yml')),
    bundle, developerId: process.platform === 'darwin' && app.isPackaged && macDeveloperId(bundle),
  });
  if (!eligible.ok) { updatesOffReason = eligible.why; return; }
  try {
    const { autoUpdater } = require('electron-updater');
    if (feed) { autoUpdater.forceDevUpdateConfig = true; autoUpdater.setFeedURL({ provider: 'generic', url: feed }); }
    updates = createUpdater({
      autoUpdater, dialog, getWindow: () => window, version: app.getVersion(), log: logUpdate,
      // The restart goes through the normal close so the final save and store.close() finish before the install.
      install: () => { installAfterClose = true; requestClose(); },
    });
    updates.start();
  } catch (error) {
    updatesOffReason = 'The updater could not start.';
    logUpdate('error', `the updater did not start: ${error?.message ?? error}`);
  }
}

async function checkForUpdates() {
  if (updates) return updates.check({ manual: true });
  const options = { type: 'info', message: 'Updates are off for this copy', detail: updatesOffReason, buttons: ['OK'], noLink: true };
  return window && !window.isDestroyed() ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options);
}

function send(command) {
  if (window && !window.isDestroyed()) window.webContents.send('app:command', command);
}

function isFullscreen() {
  return window && (window.isFullScreen() || (process.platform === 'darwin' && window.isSimpleFullScreen()));
}

function setFullscreen(value) {
  if (!window || window.isDestroyed()) return;
  if (process.platform === 'darwin') window.setSimpleFullScreen(value);
  else window.setFullScreen(value);
}

function requestClose() {
  if (!window || window.isDestroyed()) return app.quit();
  if (!rendererReady) { pendingClose = true; return; }
  if (closing || allowClose) return;
  closing = true;
  window.webContents.send('app:before-close');
}

function preferredDisplay() {
  const displays = screen.getAllDisplays();
  return displays.find((display) => /wacom|cintiq|dtk|dth/i.test(display.label || ''))
    || displays.find((display) => !display.internal)
    || screen.getPrimaryDisplay();
}

function createMenu() {
  // Windows has a frameless window with no menu bar; shortcuts are handled by before-input-event instead.
  if (process.platform === 'win32') return Menu.setApplicationMenu(null);
  const action = (label, command, options = {}) => ({ label, click: () => send(command), ...options });
  const template = [
    ...(process.platform === 'darwin' ? [{ label: 'ScrollMind', submenu: [
      { role: 'about' },
      { label: 'Check for Updates…', click: () => { void checkForUpdates(); } },
      { label: 'Pen Display Buttons…', click: () => { void showPenAccess(); } },
      { type: 'separator' },
      { role: 'hide' },
      { role: 'hideOthers' },
      { role: 'unhide' },
      { type: 'separator' },
      { label: 'Quit ScrollMind', accelerator: 'Cmd+Q', click: requestClose },
    ] }] : []),
    { label: 'File', submenu: [
      action('New', 'new-scroll'),
      action('Open…', 'open-sm'),
      { label: 'Export', submenu: [action('ScrollMind (.sm)…', 'export-sm'), action('SVG (.svg)…', 'export-svg'), action('PDF (.pdf)…', 'export-pdf')] },
      { id: 'icloud-copy', label: 'Copy to iCloud Drive', type: 'checkbox', checked: icloudCopy.isEnabled(), visible: icloudCopy.isAvailable(), click: (item) => { void icloudCopy.setEnabled(item.checked); } },
      { label: 'Sync with iCloud…', visible: icloudSync.available, click: () => icloudSync.show() },
      { type: 'separator' },
      { label: 'Open Writing Folder', click: async () => { await fs.mkdir(dataDirectory, { recursive: true }); await shell.openPath(dataDirectory); } },
      { type: 'separator' },
      action('Close Document', 'close-scroll', { accelerator: 'CmdOrCtrl+W' }),
      action('Delete Document', 'delete-scroll'),
      ...(process.platform !== 'darwin' ? [{ label: 'Quit', accelerator: 'Alt+F4', click: requestClose }] : []),
    ] },
    { label: 'Edit', submenu: [
      action('Undo', 'undo'), action('Redo', 'redo'), { type: 'separator' },
      action('Cut', 'cut'), action('Copy', 'copy'), action('Paste', 'paste'),
      action('Select All', 'select-all'), action('Delete Selection', 'delete'),
      { type: 'separator' }, action('Clear Current Document', 'clear-scroll'),
    ] },
    { label: 'View', submenu: [
      action('Pen', 'tool-pen'), action('Eraser', 'tool-eraser'), action('Fill', 'tool-fill'),
      action('Rectangle Selection', 'tool-select'), action('Hand', 'tool-hand'),
      { type: 'separator' },
      action('Zoom In', 'zoom-in'), action('Zoom Out', 'zoom-out'), action('Actual Size', 'zoom-reset'),
      { type: 'separator' },
      action('Show / Hide Toolbar', 'toggle-toolbar'), action('Go to Start', 'home'),
      action('Show / Hide Sidebar', 'toggle-sidebar'),
      action('Scrolls', 'view-scroll'), action('Grids', 'view-grid'),
      action('Add Section', 'add-section'), action('Add Marker', 'add-marker'), action('Add Page Break', 'add-page-break'),
      { label: 'Toggle Full Screen', click: () => setFullscreen(!isFullscreen()) },
    ] },
    { label: 'Help', submenu: [
      action('Controls & Wacom Buttons', 'help'),
      ...(updatesMenuPlace(process.platform) === 'help' ? [{ type: 'separator' }, { label: 'Check for Updates…', click: () => { void checkForUpdates(); } }] : []),
    ] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function installHandlers() {
  function handle(channel, callback) {
    ipcMain.handle(channel, (event, ...args) => {
      if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) {
        throw new Error('This action is unavailable.');
      }
      const result = callback(...args);
      if (WRITING_CHANGES.has(channel)) Promise.resolve(result).then(() => { icloudCopy.changed(); icloudSync.changed(); }, () => {});
      return result;
    });
  }
  handle('notebook:load', () => store.load());
  handle('notebook:save', (document) => store.save(document));
  handle('scroll:save-changes', (changes) => {
    if (changes.scrollId && changes.scrollId !== store.workspaceState().activeId) throw new Error('The active scroll changed before saving.');
    return store.saveChanges(changes);
  });
  handle('workspace:state', () => store.workspaceState());
  handle('workspace:switch', kind => store.switchWorkspace(kind));
  handle('workspace:new', (options) => store.newScroll(options));
  handle('workspace:select', (id) => store.selectScroll(id));
  handle('workspace:close', (id) => store.closeScroll(id));
  handle('workspace:delete', (id) => store.deleteScroll(id));
  handle('workspace:rename', (id, name) => store.renameScroll(id, name));
  handle('scroll:export', (format, options) => documents.exportDocument(format, options));
  handle('scroll:open', () => {
    const file = pendingOpenPaths.shift();
    return documents.openDocument(file);
  });
  handle('clipboard:read', () => testing ? testClipboard : clipboard.readText());
  handle('clipboard:write', (text) => {
    if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > 32 * 1024 * 1024) throw new Error('The selection is too large to copy.');
    if (testing) testClipboard = text;
    else clipboard.writeText(text);
  });
  handle('window:toggle-fullscreen', () => setFullscreen(!isFullscreen()));
  handle('window:leave-fullscreen', () => setFullscreen(false));
  handle('app:quit', requestClose);
  handle('app:check-updates', () => { void checkForUpdates(); });
  handle('window:ready-to-close', async (result) => {
    if (!closing) return;
    if (result?.error) {
      closing = false;
      installAfterClose = false;
      if (!testing) await dialog.showMessageBox(window, { type: 'error', title: 'Writing has not been saved', message: 'ScrollMind is staying open to protect your writing.', detail: String(result.error), buttons: ['Keep Writing'] });
      return false;
    }
    await store.flush();
    await store.close();
    await icloudCopy.flush().catch(() => {});
    allowClose = true;
    if (installAfterClose && updates) {
      setImmediate(() => {
        try { updates.quitAndInstall(); }
        catch (error) { logUpdate('error', `install failed: ${error?.message ?? error}`); window?.close(); }
      });
      return true;
    }
    window.close();
    return true;
  });
  handle('notebook:open-folder', async () => {
    await fs.mkdir(dataDirectory, { recursive: true });
    const error = await shell.openPath(dataDirectory);
    if (error) throw new Error(error);
  });
  handle('app:info', () => ({ version: app.getVersion(), dataPath: store.filePath, testMode: testing, standalone: true, updatesInSidebar: updatesMenuPlace(process.platform) === 'sidebar', webSync: icloudSync.available, sync: icloudSync.available }));
  handle('web:show', () => icloudSync.show());
  handle('display:list', () => {
    const current = screen.getDisplayMatching(window.getBounds());
    return screen.getAllDisplays().map((display) => ({ id: display.id, label: display.label || `Display ${display.id}`, selected: display.id === current.id }));
  });
  handle('display:move', async (id) => {
    const display = screen.getAllDisplays().find((candidate) => candidate.id === Number(id));
    if (!display) throw new Error('That display is no longer connected.');
    setFullscreen(false);
    window.setBounds(display.bounds);
    if (!testing) setFullscreen(true);
  });
}


async function createWindow() {
  const { validateSnapshot } = await import('../core/model.mjs');
  store = createDocumentWorkspaces(dataDirectory, { validate: validateSnapshot });
  documents = createDocumentIO({ getStore: () => store, getWindow: () => window, dataDirectory, testing });
  const display = preferredDisplay();
  window = new BrowserWindow({
    ...(testing ? { width: 1280, height: 800 } : display.bounds),
    title: 'ScrollMind',
    ...(process.platform === 'win32' && windowIcon ? { icon: windowIcon } : {}),
    show: false,
    focusable: !testing,
    frame: false,
    roundedCorners: false,
    fullscreen: false,
    backgroundColor: '#f9f8f4',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      backgroundThrottling: false,
    },
  });
  if (process.platform === 'win32') {
    window.webContents.on('before-input-event', (event, input) => {
      const command = commandForInput(input);
      if (!command) return;
      event.preventDefault();
      if (command === 'quit') requestClose(); else send(command);
    });
    // Windows does not emit before-quit on shutdown, restart or log-off. Hold the session end until the final save and store.close() finish.
    window.on('query-session-end', (event) => {
      if (allowClose) return;
      event.preventDefault();
      requestClose();
    });
    // Last chance if the user chooses to shut down anyway; only synchronous work counts.
    window.on('session-end', () => {
      if (allowClose) return;
      try { Promise.resolve(store?.flush()).catch(() => {}); store?.close(); } catch {}
    });
  }
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.webContents.on('will-attach-webview', (event) => event.preventDefault());
  window.webContents.on('did-finish-load', () => {
    rendererReady = true;
    if (pendingClose) { pendingClose = false; setImmediate(requestClose); }
    for (let index = 0; index < pendingOpenPaths.length; index++) setImmediate(() => send('open-sm'));
  });
  window.webContents.on('render-process-gone', async (_event, details) => {
    if (allowClose || !window || window.isDestroyed()) return;
    closing = false;
    rendererReady = false;
    pendingClose = false;
    if (testing) { allowClose = true; window.close(); return; }
    const { response } = await dialog.showMessageBox(window, {
      type: 'error',
      title: 'Reopen your writing',
      message: 'The drawing window stopped responding.',
      detail: `Your saved writing is safe. Reopen it to continue. (${details.reason})`,
      buttons: ['Reopen Saved Writing', 'Quit'],
      defaultId: 0,
      cancelId: 1,
    });
    if (!window || window.isDestroyed()) return;
    if (response === 0) window.webContents.reload();
    else { allowClose = true; window.close(); }
  });
  window.on('close', (event) => {
    if (!allowClose) { event.preventDefault(); requestClose(); }
  });
  window.on('closed', () => { window = null; app.quit(); });
  window.once('ready-to-show', () => {
    if (!testing) { window.show(); setFullscreen(true); }
  });
  installHandlers();
  createMenu();
  startUpdates();
  startNativePen();
  setTimeout(() => { void icloudCopy.sync(); }, 20000).unref();
  void icloudSync.startup().catch((error) => logTo('icloud-sync.log')('error', error?.message ?? error));
  await window.loadFile(path.join(__dirname, '../renderer/index.html'));
}

const ownsInstance = testing || app.requestSingleInstanceLock();
app.on('open-file', (event, file) => {
  event.preventDefault();
  pendingOpenPaths.push(file);
  if (rendererReady) send('open-sm');
});
if (!ownsInstance) app.quit();
else {
  app.on('second-instance', (_event, argv, workingDirectory) => {
    const file = findScrollArgument(argv, workingDirectory);
    if (file) { pendingOpenPaths.push(file); if (rendererReady) send('open-sm'); }
    if (window) { if (window.isMinimized()) window.restore(); window.show(); window.focus(); }
  });
  app.on('before-quit', (event) => { if (window && !allowClose) { event.preventDefault(); requestClose(); } });
  app.on('will-quit', () => { nativePen?.stop(); void icloudSync.dispose(); });
  app.whenReady().then(async () => {
    session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
    // Pages may load nothing remote. Requests with no page behind them are the main process's own: the updater's feed and download.
    session.defaultSession.webRequest.onBeforeRequest((details, callback) => callback({ cancel: details.webContentsId != null && !details.url.startsWith('file:') && !details.url.startsWith('devtools:') && !details.url.startsWith('data:') }));
    await createWindow();
  }).catch((error) => { console.error(error); app.exit(1); });
  app.on('window-all-closed', () => app.quit());
}
