// The Electron binary tests launch. On macOS it is a copy of Electron.app marked LSUIElement (an agent app), so a test
// never puts an icon in the Dock or takes focus, even for the moment before app.dock.hide() runs. Made once per Electron
// version under node_modules/.cache; anywhere else, or if the copy cannot be made, the stock binary.
const cp = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

function electronBin() {
  const stock = require('electron');
  if (process.platform !== 'darwin') return stock;
  const app = stock.replace(/\/Contents\/MacOS\/[^/]+$/, '');
  if (!app.endsWith('.app')) return stock;
  const version = require('electron/package.json').version;
  const dir = path.resolve(__dirname, '../node_modules/.cache/scrollmind-test-electron', version);
  const copy = path.join(dir, 'Electron.app'), binary = path.join(copy, 'Contents/MacOS', path.basename(stock)), done = path.join(dir, 'ready');
  if (fs.existsSync(done) && fs.existsSync(binary)) return binary;
  try {
    fs.rmSync(dir, {recursive: true, force: true});
    fs.mkdirSync(dir, {recursive: true});
    cp.execFileSync('ditto', [app, copy]);
    const plist = path.join(copy, 'Contents/Info.plist');
    cp.execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Delete :LSUIElement', plist], {stdio: 'ignore'}).toString?.();
  } catch { /* no LSUIElement key yet */ }
  try {
    cp.execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Add :LSUIElement bool true', path.join(copy, 'Contents/Info.plist')]);
    cp.execFileSync('codesign', ['--force', '--deep', '--sign', '-', copy], {stdio: 'ignore'});
    fs.writeFileSync(done, '');
    return binary;
  } catch {
    return stock;
  }
}

module.exports = {electronBin};
if (require.main === module) process.stdout.write(electronBin());
