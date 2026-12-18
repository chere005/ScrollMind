import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPackage, uncache } from '@electron/asar';
import packageNotices from '../tools/package-notices.cjs';
import { archive } from '../tools/release-mac.mjs';

const read = name => readFile(new URL('../' + name, import.meta.url), 'utf8');
const pkg = JSON.parse(await read('package.json'));
const license = await read('LICENSE.txt');

test('the app and installer ship the same 0BSD terms', async () => {
  assert.equal(pkg.license, '0BSD');
  assert.equal(JSON.parse(await read('package-lock.json')).packages[''].license, pkg.license);
  assert.match(license, /BSD Zero Clause License \(0BSD\)/);
  assert.doesNotMatch(await read('COPYRIGHT.txt'), /all rights reserved/i);
  const name = pkg.build.nsis.license;
  assert.equal(name, 'LICENSE.txt');
  for (const files of [pkg.build.mac.extraResources, pkg.build.win.extraFiles]) {
    assert.ok(files.some(file => file.from === name && file.to === name));
  }
});

for (const platform of ['win32', 'darwin']) {
  test(`${platform} packaging checks the app terms and keeps dependency notices`, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'scrollmind-license-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const appOutDir = join(dir, 'out');
    const resources = join(appOutDir, 'resources');
    const notices = platform === 'darwin' ? resources : appOutDir;
    await mkdir(resources, { recursive: true });
    await mkdir(join(notices, 'Installer Licenses'));
    await writeFile(join(notices, 'Installer Licenses', 'README.txt'), 'Installer notices');
    for (const file of ['COPYRIGHT.txt', 'LICENSE.electron.txt', 'LICENSES.chromium.html']) {
      await writeFile(join(notices, file), 'Bundled notice');
    }
    const source = join(dir, 'app');
    const archive = join(resources, 'app.asar');
    const dep = join(source, 'node_modules', 'electron-updater');
    await mkdir(dep, { recursive: true });
    await writeFile(join(dep, 'package.json'), JSON.stringify({ name: 'electron-updater', version: '1', license: 'MIT' }));
    await writeFile(join(dep, 'LICENSE'), 'Dependency terms');
    await writeFile(join(source, 'package.json'), JSON.stringify({ main: 'src/main/main.cjs' }));
    await mkdir(join(source, 'src', 'core'), { recursive: true });
    await writeFile(join(source, 'src', 'core', 'palette-data.mjs'), 'export default {};');
    await createPackage(source, archive);
    const check = () => packageNotices({ appOutDir, electronPlatformName: platform, packager: { getResourcesDir: () => resources } });
    await assert.rejects(check(), /LICENSE\.txt/);
    await writeFile(join(notices, 'LICENSE.txt'), 'stale');
    await assert.rejects(check(), /must match/);
    await writeFile(join(notices, 'LICENSE.txt'), license);
    await assert.rejects(check(), /Missing packaged runtime file: .*main\.cjs/);
    uncache(archive);
    await mkdir(join(source, 'src', 'main'), { recursive: true });
    await writeFile(join(source, 'src', 'main', 'main.cjs'), 'module.exports = {};');
    await createPackage(source, archive);
    await check();
    const text = await readFile(join(notices, 'THIRD-PARTY-NOTICES.txt'), 'utf8');
    assert.match(text, /Dependency terms/);
    assert.equal(text.includes('Installer Licenses'), platform === 'win32');
  });
}

test('a Mac ZIP includes the same terms beside and inside the app', { skip: process.platform !== 'darwin' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'scrollmind-archive-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const app = join(dir, 'ScrollMind.app');
  const resources = join(app, 'Contents', 'Resources');
  const zip = join(dir, 'release.zip');
  await mkdir(resources, { recursive: true });
  await writeFile(join(resources, 'LICENSE.txt'), license);
  await archive(zip, app);
  await writeFile(join(resources, 'LICENSE.txt'), 'stale');
  await assert.rejects(archive(zip, app), /must match/);
  for (const path of ['LICENSE.txt', 'ScrollMind.app/Contents/Resources/LICENSE.txt']) {
    assert.equal(execFileSync('unzip', ['-p', zip, path], { encoding: 'utf8' }), license);
  }
});
