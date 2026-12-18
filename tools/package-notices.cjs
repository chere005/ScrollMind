const { readFile, writeFile } = require('node:fs/promises');
const path = require('node:path');
const asar = require('@electron/asar');

module.exports = async function packageNotices({ appOutDir, electronPlatformName, packager }) {
  const resources = packager.getResourcesDir(appOutDir);
  const noticesDirectory = electronPlatformName === 'darwin' ? resources : appOutDir;
  const license = await readFile(path.join(__dirname, '../LICENSE.txt'), 'utf8');
  if (!license.trim() || await readFile(path.join(noticesDirectory, 'LICENSE.txt'), 'utf8') !== license) {
    throw new Error('The packaged license must match LICENSE.txt.');
  }
  for (const filename of ['COPYRIGHT.txt', 'LICENSE.electron.txt', 'LICENSES.chromium.html']) {
    if (!(await readFile(path.join(noticesDirectory, filename))).length) {
      throw new Error(`Packaged license is empty: ${filename}`);
    }
  }

  const archive = path.join(resources, 'app.asar');
  const files = asar.listPackage(archive).map(file => file.slice(1));
  // Both architectures share the same JS. The universal app must retain its complete archive.
  for (const file of ['package.json', 'src/core/palette-data.mjs', 'src/main/main.cjs', 'node_modules/electron-updater/package.json']) {
    const entry = path.normalize(file);
    if (!files.includes(entry) || !asar.extractFile(archive, entry).length) throw new Error(`Missing packaged runtime file: ${entry}`);
  }
  const manifests = files.filter(file => /^(?:node_modules\/(?:@[^/]+\/)?[^/]+\/)+package\.json$/.test(file.split(path.sep).join('/')));
  const notices = ['ScrollMind dependency notices', 'The Electron and Chromium licenses are provided alongside this file.'];
  if (electronPlatformName === 'win32') {
    await readFile(path.join(noticesDirectory, 'Installer Licenses', 'README.txt'));
    notices.push('The Windows installer notices are in the Installer Licenses folder.');
  }

  for (const manifest of manifests.sort()) {
    const { name, version, license } = JSON.parse(asar.extractFile(archive, manifest).toString('utf8'));
    const directory = path.dirname(manifest);
    const licenseFiles = files.filter(file => path.dirname(file) === directory && /^(?:licen[cs]e|notice|copying)(?:$|[._-])/i.test(path.basename(file))).sort();
    const heading = `${name} ${version}${license ? ` (${license})` : ''}`;
    const sections = licenseFiles.map(file => `${path.basename(file)}\n\n${asar.extractFile(archive, file).toString('utf8').trimEnd()}`);
    // lazy-val's npm release declares MIT but omits the license file.
    if (!sections.length && name === 'lazy-val' && version === '1.0.5' && license === 'MIT') {
      sections.push((await readFile(path.join(__dirname, '../licenses/lazy-val-1.0.5-MIT.txt'), 'utf8')).trimEnd());
    }
    if (!sections.length) throw new Error(`No packaged license for ${name} ${version}`);
    notices.push([heading, ...sections].join('\n\n'));
  }

  await writeFile(path.join(noticesDirectory, 'THIRD-PARTY-NOTICES.txt'), `${notices.join('\n\n')}\n`);
};
