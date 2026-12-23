#!/usr/bin/env node
// Builds the Wacom side-button helper (tools/pen/scroll-pen.swift) into build/bin/scroll-pen on a Mac.
// The helper ships inside the macOS app; other platforms have nothing to build.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = path.join(root, 'tools', 'pen', 'scroll-pen.swift');
const output = path.join(root, 'build', 'bin', 'scroll-pen');

export function buildPenHelper(destination = output) {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const fresh = fs.existsSync(destination) && fs.statSync(destination).mtimeMs >= fs.statSync(source).mtimeMs;
  const arches = ['arm64', 'x86_64'];
  if (fresh) {
    const present = execFileSync('lipo', ['-archs', destination], { encoding: 'utf8' }).trim().split(/\s+/);
    if (arches.every(arch => present.includes(arch))) return destination;
  }
  const stage = fs.mkdtempSync(path.join(path.dirname(destination), '.pen-'));
  try {
    // Use the SDK for the selected Xcode, even if standalone developer tools are newer.
    const sdk = execFileSync('xcrun', ['--sdk', 'macosx', '--show-sdk-path'], { encoding: 'utf8' }).trim();
    const slices = arches.map(arch => {
      const out = path.join(stage, arch);
      execFileSync('xcrun', ['--sdk', 'macosx', 'swiftc', '-sdk', sdk, '-O', '-target', arch + '-apple-macos13.0', '-o', out, source], { stdio: 'inherit' });
      return out;
    });
    const universal = path.join(stage, 'scroll-pen');
    execFileSync('lipo', ['-create', ...slices, '-output', universal]);
    // One at a time: lipo in Xcode 27.3 takes a second architecture for another file.
    for (const arch of arches) execFileSync('lipo', [universal, '-verify_arch', arch]);
    fs.renameSync(universal, destination);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
  return destination;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.platform !== 'darwin') { console.log('The pen helper is built only on macOS.'); process.exit(0); }
  try { console.log(`Pen helper ready: ${buildPenHelper()}`); } catch (error) { console.error(`The pen helper did not build: ${error.message}`); process.exit(1); }
}
