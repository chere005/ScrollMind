#!/usr/bin/env node
// Windows auto-update, end to end, on a real Windows machine. Run by .github/workflows/windows-update-test.yml on
// windows-latest. It installs, updates and uninstalls ScrollMind for the current user: never run it on a PC someone uses.
//
//   node tools/windows-update-test.mjs --from <published ScrollMind-Setup-x.y.z.exe> --latest <version> --feed <dir> --expect <version>
//
// --from    the installer of a published release; every check starts from a fresh silent install of it.
// --latest  the version of the latest published release on GitHub.
// --feed    what a release holds for a newer version, built on the runner and never published: its installer, .sha256 and
//           latest.yml.
// --expect  the version in --feed.
//
//   github   the installed app, unchanged, asks the real GitHub feed in its automatic check 20 s after starting: it is up
//            to date when --from is the latest release, and otherwise it updates itself to --latest from GitHub;
//   restart  pointed at a loopback server holding --feed, it offers --expect, downloads it on "Download" and, on "Restart
//            to Update", saves, installs it and starts again as --expect;
//   later    the same, but "Later": the update installs when ScrollMind quits, and the next start reports --expect.
//
// The loopback address goes into the installed resources\app-update.yml, the file electron-updater reads its feed from.
// Nothing in the app is changed or stubbed except dialog.showMessageBox, which answers the way a person would.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const NAME = 'ScrollMind';
const MARK = 'SCROLLMIND-UPDATE-TEST ';

export function options(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i].replace(/^--/, '');
    if (!['from', 'latest', 'feed', 'expect'].includes(key) || argv[i + 1] === undefined) throw Error(`unknown or empty option ${argv[i]}`);
    out[key] = argv[i + 1];
  }
  for (const key of ['from', 'latest', 'feed', 'expect']) if (!out[key]) throw Error(`--${key} is required`);
  return out;
}

const target = path.join(process.env.LOCALAPPDATA || '', 'Programs', NAME);
const exe = path.join(target, `${NAME}.exe`);
const feedConfig = path.join(target, 'resources', 'app-update.yml');
const lines = [];
const say = (line) => { console.log(line); lines.push(line); };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(what, test, ms, every = 1000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await test();
    if (value) return value;
    if (Date.now() > end) throw Error(`timed out after ${Math.round(ms / 1000)} s waiting for ${what}`);
    await sleep(every);
  }
}

function run(file, args) {
  const result = spawnSync(file, args, { stdio: 'inherit', windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error(`${path.basename(file)} ${args.join(' ')} exited with ${result.status}`);
}

function processes() {
  const result = spawnSync('tasklist', ['/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true });
  return (result.stdout || '').split(/\r?\n/).map((line) => /^"([^"]+)"/.exec(line)?.[1]).filter(Boolean);
}
const appRunning = () => processes().some((name) => name.toLowerCase() === `${NAME.toLowerCase()}.exe`);
// The ScrollMind installers (a published one, or the update electron-updater starts) and NSIS's uninstaller copies.
const installerRunning = () => processes().some((name) => /^scrollmind-setup-.*\.exe$|^installer\.exe$|^un_a\.exe$|^au_\.exe$/i.test(name));

async function stopApp() {
  spawnSync('taskkill', ['/IM', `${NAME}.exe`, '/F', '/T'], { stdio: 'ignore', windowsHide: true });
  await until(`${NAME} to stop`, () => !appRunning(), 30_000);
}

function installedVersion() {
  try {
    const asar = require('@electron/asar');
    return JSON.parse(asar.extractFile(path.join(target, 'resources', 'app.asar'), 'package.json').toString('utf8')).version;
  } catch { return null; }
}

let cacheDir = null;
async function freshInstall(installer) {
  await stopApp();
  const uninstaller = path.join(target, `Uninstall ${NAME}.exe`);
  if (fs.existsSync(uninstaller)) {
    run(uninstaller, ['/S']);
    await until('the uninstall', () => !fs.existsSync(exe), 120_000);
  }
  if (cacheDir) fs.rmSync(cacheDir, { recursive: true, force: true }); // a pending download from the last check
  run(installer, ['/S']);
  await until('the install', () => fs.existsSync(exe) && fs.existsSync(feedConfig) && installedVersion(), 120_000);
  await until('the installer to finish', () => !installerRunning(), 60_000);
  await stopApp();
  const dirName = /^updaterCacheDirName:\s*(\S+)\s*$/m.exec(fs.readFileSync(feedConfig, 'utf8'))?.[1];
  if (dirName) cacheDir = path.join(process.env.LOCALAPPDATA, dirName);
  return installedVersion();
}

function pointAt(url) {
  const keep = fs.readFileSync(feedConfig, 'utf8').split(/\r?\n/).filter((line) => /^updaterCacheDirName:/.test(line));
  fs.writeFileSync(feedConfig, ['provider: generic', `url: ${url}`, ...keep, ''].join('\n'));
}

/** A static server for the feed folder (ScrollMind turns differential downloads off, so whole files only). */
export function serve(dir) {
  const requests = [];
  const server = http.createServer((request, response) => {
    const name = decodeURIComponent(new URL(request.url, 'http://loopback').pathname.slice(1));
    const file = path.join(dir, name);
    if (!name || name !== path.basename(name) || !fs.existsSync(file)) {
      requests.push(`${request.method} /${name} 404`);
      response.writeHead(404).end();
      return;
    }
    requests.push(`${request.method} /${name} 200`);
    response.writeHead(200, { 'Content-Length': fs.statSync(file).size });
    if (request.method === 'HEAD') response.end(); else fs.createReadStream(file).pipe(response);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}/`, requests, close: () => server.close() })));
}

/** Starts the installed app with every message box answered: the first button, or "Later" for the restart prompt when asked. */
async function launch(label, { later = false } = {}) {
  const { _electron: electron } = await import('@playwright/test');
  const app = await electron.launch({ executablePath: exe, args: [], timeout: 120_000 });
  const child = app.process();
  let exited = false;
  child.once('exit', () => { exited = true; });
  const prompts = new Map();
  const record = (entry) => {
    if (prompts.has(entry.n)) return;
    prompts.set(entry.n, entry);
    say(`    [${label}] "${entry.message}"${entry.detail ? ` (${entry.detail.replace(/\s+/g, ' ')})` : ''} -> ${entry.buttons[entry.response]}`);
  };
  let pending = '';
  child.stderr?.on('data', (data) => {
    pending += data.toString();
    const parts = pending.split(/\r?\n/);
    pending = parts.pop();
    for (const line of parts) if (line.startsWith(MARK)) try { record(JSON.parse(line.slice(MARK.length))); } catch {}
  });
  await app.evaluate(({ dialog }, { later, mark }) => {
    const seen = globalThis.__updateTestPrompts = [];
    const answer = (args) => {
      const options = args.find((arg) => arg && typeof arg === 'object' && 'message' in arg) || {};
      const buttons = Array.isArray(options.buttons) && options.buttons.length ? options.buttons.map(String) : ['OK'];
      let response = 0;
      if (later && buttons.some((button) => /restart/i.test(button))) response = Math.max(0, buttons.findIndex((button) => /later/i.test(button)));
      const entry = { n: seen.length, message: String(options.message ?? ''), detail: String(options.detail ?? ''), buttons, response };
      seen.push(entry);
      try { process.stderr.write(mark + JSON.stringify(entry) + '\n'); } catch {}
      return response;
    };
    dialog.showMessageBox = async (...args) => ({ response: answer(args), checkboxChecked: false });
    dialog.showMessageBoxSync = (...args) => answer(args);
  }, { later, mark: MARK });
  const logs = await app.evaluate(({ app }) => app.getPath('logs'));
  const poll = async () => {
    if (!exited) try { for (const entry of await app.evaluate(() => globalThis.__updateTestPrompts)) record(entry); } catch {}
    return [...prompts.values()];
  };
  const updateLog = () => { try { return fs.readFileSync(path.join(logs, 'update.log'), 'utf8'); } catch { return ''; } };
  return { app, poll, updateLog, exited: () => exited };
}

async function quit(session) {
  await session.app.evaluate(({ app }) => { setTimeout(() => app.quit(), 0); }).catch(() => {});
  await until(`${NAME} to quit`, async () => { await session.poll(); return session.exited(); }, 120_000);
}

async function versionOnStart(label) {
  await stopApp();
  const session = await launch(label);
  const version = await session.app.evaluate(({ app }) => app.getVersion());
  await quit(session);
  return version;
}

function showLog(session, since) {
  for (const line of session.updateLog().slice(since).split(/\r?\n/).filter(Boolean)) say(`    update.log: ${line}`);
}

/** Answers the offer, waits for the download and the restart prompt, and checks the app that comes back. */
async function expectUpdate(session, version, { later = false } = {}) {
  const since = session.updateLog().length;
  try {
    await until('the restart prompt', async () => (await session.poll()).find((p) => p.buttons.some((b) => /restart/i.test(b))), 300_000);
    if (later) {
      await sleep(3000);
      await quit(session);
    } else {
      await until(`${NAME} to save, quit and install`, async () => { await session.poll(); return session.exited(); }, 180_000);
    }
  } finally {
    showLog(session, since);
  }
  await until(`the installed app to become ${version} (it is ${installedVersion()})`, () => installedVersion() === version, 180_000);
  await until('the update installer to finish', () => !installerRunning(), 120_000);
  if (!later) await until(`${NAME} to start again after the update`, () => appRunning(), 120_000);
  else if (appRunning()) say('    note: ScrollMind is running after an install on quit (it was not asked to start)');
  const reported = await versionOnStart('after');
  if (reported !== version) throw Error(`the app reports ${reported} after the update, not ${version}`);
  say(`    the app now reports ${reported}`);
}

async function githubCheck(from, latest) {
  const installed = await freshInstall(from);
  say(`github: installed ${installed}; the latest release is ${latest}; waiting for the automatic check against GitHub`);
  const session = await launch('github');
  if (installed === latest) {
    const since = session.updateLog().length;
    const seen = await until('the automatic check to finish', () => {
      const text = session.updateLog().slice(since);
      return /up to date at|check failed|error/i.test(text) && text;
    }, 180_000);
    showLog(session, since);
    if (!new RegExp(`up to date at ${latest.replace(/\./g, '\\.')}`).test(seen) || /check failed/.test(seen)) throw Error('the GitHub check did not end up to date');
    const prompts = await session.poll();
    if (prompts.length) throw Error(`an up-to-date check showed "${prompts[0].message}"`);
    await quit(session);
  } else {
    await until('the offer of the latest release', async () => (await session.poll()).find((p) => p.message.includes(`${latest} is available`)), 180_000);
    await expectUpdate(session, latest);
  }
  say('github: passed');
}

async function loopbackUpdate(name, from, feed, version, later) {
  const installed = await freshInstall(from);
  pointAt(feed.url);
  say(`${name}: installed ${installed}, feed ${feed.url} offers ${version}; waiting for the automatic check`);
  const session = await launch(name, { later });
  await until(`the offer of ${version}`, async () => (await session.poll()).find((p) => p.message.includes(`${version} is available`)), 180_000);
  await expectUpdate(session, version, { later });
  say(`${name}: passed`);
}

async function main() {
  if (process.platform !== 'win32') throw Error('This test installs ScrollMind on Windows; run it on windows-latest.');
  const { from, latest, feed: feedDir, expect } = options(process.argv.slice(2));
  const feed = await serve(path.resolve(feedDir));
  const results = [];
  for (const [name, check] of [
    ['github', () => githubCheck(path.resolve(from), latest)],
    ['restart', () => loopbackUpdate('restart', path.resolve(from), feed, expect, false)],
    ['later', () => loopbackUpdate('later', path.resolve(from), feed, expect, true)],
  ]) {
    try { await check(); results.push([name, 'passed']); } catch (error) { say(`${name}: FAILED: ${error.message}`); results.push([name, `failed: ${error.message}`]); }
  }
  feed.close();
  await stopApp().catch(() => {});
  say('feed requests:');
  for (const line of feed.requests) say(`    ${line}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, ['## ScrollMind Windows update test', '', '| Check | Result |', '| --- | --- |',
      ...results.map(([name, result]) => `| ${name} | ${result.replace(/\|/g, '/')} |`), '', '```', ...lines, '```', ''].join('\n'));
  }
  if (results.some(([, result]) => result !== 'passed')) process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(`windows-update-test: ${error.stack || error.message}`); process.exit(1); });
}
