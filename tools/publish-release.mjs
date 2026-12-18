#!/usr/bin/env node
// Publish a ScrollMind release without ever leaving a half-attached one visible.
//
//   node tools/publish-release.mjs vX.Y.Z            upload the macOS files to the tag's DRAFT release, wait for the
//                                                    Windows installer the windows-installer workflow attaches, check
//                                                    every file, then publish it as Latest
//   node tools/publish-release.mjs vX.Y.Z --check    change nothing: report what is attached and what is missing
//   --wait MINUTES   keep looking for the Windows files this long (default 0: stop at once)
//   --mac-only       publish without the Windows installer (the owner wants it on every release: say why in the reply)
//
// The guard: the release stays a draft, and the command exits 1, unless the zip, its .sha256 and latest-mac.yml (and,
// unless --mac-only, the installer, its .sha256 and latest.yml) are all attached with their real sizes and the feeds
// describe exactly those files. The zip must also be the one Apple accepted, the stapled ticket verified, and built from
// the tagged commit's files. Before publishing, the bytes GitHub holds are hashed and must be the local, verified macOS
// files, and the Windows installer must be the one its .sha256 and latest.yml name.
// The macOS files go up zip first and latest-mac.yml last (replacing any stale copy on the DRAFT); a published release's
// assets are never overwritten.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { missingAssets, parseFeed, parseSha256Line, releaseNotes, requiredAssets, verifyFeed, verifyNotarizationRecord } from './release-assets.mjs';

const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const runDirectly = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

function run(executable, args, { cwd, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (data) => { stdout += data; });
    child.stderr.on('data', (data) => { stderr += data; });
    child.once('error', reject);
    child.once('close', (code) => (code === 0 ? resolve(stdout) : reject(new Error(`${executable} ${args[0] ?? ''} failed (${code}): ${stderr.trim().split('\n')[0]}`))));
    child.stdin.end(input ?? '');
  });
}

/** The GitHub side, through the gh CLI. Tests replace it with an in-memory release. */
export function ghBackend(repo, { gh = (args, options) => run('gh', args, options) } = {}) {
  return {
    async findRelease(tag) {
      const rows = (await gh(['api', `repos/${repo}/releases?per_page=100`, '--paginate', '--jq', `.[] | select(.tag_name == ${JSON.stringify(tag)}) | {draft, assets: [.assets[] | {name, size, state}]}`]))
        .split('\n').filter(Boolean).map((line) => JSON.parse(line));
      if (rows.length > 1) throw new Error(`${rows.length} releases exist for ${tag}; delete all but one on the Releases page.`);
      return rows[0] ?? null;
    },
    createDraft: (tag, title, notes) => gh(['release', 'create', tag, '--repo', repo, '--draft', '--verify-tag', '--title', title, '--notes-file', '-'], { input: notes }),
    // Only ever called on a draft: --clobber replaces a stale or half-uploaded asset of an earlier attempt.
    upload: (tag, file) => gh(['release', 'upload', tag, '--repo', repo, '--clobber', file]),
    readAsset: (tag, name) => gh(['release', 'download', tag, '--repo', repo, '--pattern', name, '--output', '-']),
    /** The SHA-256 (hex) and SHA-512 (base64) of the bytes GitHub holds for one asset. */
    async hashAsset(tag, name) {
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'scrollmind-asset-'));
      try {
        await gh(['release', 'download', tag, '--repo', repo, '--pattern', name, '--dir', directory]);
        const bytes = await fs.readFile(path.join(directory, name));
        return { sha256: sha('sha256', bytes, 'hex'), sha512: sha('sha512', bytes, 'base64'), size: bytes.length };
      } finally { await fs.rm(directory, { recursive: true, force: true }); }
    },
    publish: (tag) => gh(['release', 'edit', tag, '--repo', repo, '--draft=false', '--latest']),
  };
}

const sha = (algorithm, bytes, encoding) => createHash(algorithm).update(bytes).digest(encoding);

export function parseArguments(argv) {
  const options = { tag: null, check: false, macOnly: false, wait: 0 };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--check') options.check = true;
    else if (argument === '--mac-only') options.macOnly = true;
    else if (argument === '--wait') {
      options.wait = Number(argv[++index]);
      if (!Number.isFinite(options.wait) || options.wait < 0) throw new Error('--wait takes a number of minutes.');
    } else if (/^v\d+\.\d+\.\d+$/.test(argument) && !options.tag) options.tag = argument;
    else throw new Error(`Unknown argument: ${argument}`);
  }
  if (!options.tag) throw new Error('Name the release tag, for example: node tools/publish-release.mjs v2.1.0');
  return options;
}

/** The macOS files in dist: they must be the notarized archive, its checksum, and a feed for those bytes. */
async function readLocalMac({ root, version, tree }) {
  const dist = path.join(root, 'dist');
  const zipName = `ScrollMind-${version}-universal.zip`;
  const zip = await fs.readFile(path.join(dist, zipName)).catch(() => null);
  if (!zip) throw new Error(`dist/${zipName} is missing. Run npm run release:mac.`);
  const zipSha256 = sha('sha256', zip, 'hex');
  const checksumText = await fs.readFile(path.join(dist, `${zipName}.sha256`), 'utf8').catch(() => '');
  const checksum = parseSha256Line(checksumText);
  if (checksum?.name !== zipName || checksum.sha256 !== zipSha256) throw new Error(`dist/${zipName}.sha256 does not match the archive.`);
  const feed = await fs.readFile(path.join(dist, 'latest-mac.yml'), 'utf8').catch(() => '');
  const zipSha512 = sha('sha512', zip, 'base64');
  verifyFeed(feed, { version, file: zipName, sha512: zipSha512, size: zip.length });
  const record = JSON.parse(await fs.readFile(path.join(dist, `ScrollMind-${version}-universal-notarization.json`), 'utf8').catch(() => 'null'));
  verifyNotarizationRecord(record, { version, zipName, zipSha256, tree });
  return {
    dist, zipName, files: [zipName, `${zipName}.sha256`, 'latest-mac.yml'], zipSha256, zipSha512, size: zip.length,
    text: { [`${zipName}.sha256`]: checksumText, 'latest-mac.yml': feed },
  };
}

/**
 * Once everything is attached, the bytes GitHub holds must be the files that were verified: the macOS zip, checksum and feed
 * must equal the local ones (Apple accepted exactly that zip), and the Windows installer must be the file its .sha256 and
 * latest.yml describe. A stale or replaced asset of an earlier attempt is refused here, never published.
 */
async function verifyRemoteFiles(backend, tag, version, assets, mac, { windows }) {
  const size = (name) => assets.find((asset) => asset.name === name)?.size;
  const zip = await backend.hashAsset(tag, mac.zipName);
  if (zip.sha256 !== mac.zipSha256 || zip.sha512 !== mac.zipSha512) throw new Error(`${mac.zipName} on the release is not the notarized archive in dist.`);
  for (const [name, text] of Object.entries(mac.text)) {
    if ((await backend.readAsset(tag, name)) !== text) throw new Error(`${name} on the release is not the file in dist.`);
  }
  if (!windows) return;
  const installer = `ScrollMind-Setup-${version}.exe`;
  const remote = await backend.hashAsset(tag, installer);
  if (remote.size !== size(installer)) throw new Error(`${installer} on the release changed while it was checked.`);
  const checksum = parseSha256Line(await backend.readAsset(tag, `${installer}.sha256`));
  if (checksum?.name !== installer || checksum.sha256 !== remote.sha256) throw new Error(`${installer}.sha256 on the release does not match the installer.`);
  let feed;
  try { feed = parseFeed(await backend.readAsset(tag, 'latest.yml')); } catch { feed = null; }
  if (!feed || feed.file !== installer || feed.size !== size(installer) || feed.sha512 !== remote.sha512) throw new Error(`latest.yml on the release does not describe ${installer}.`);
  if (feed.version !== version) throw new Error(`latest.yml on the release is not for ${version}.`);
}

export async function publishRelease(argv, {
  root = defaultRoot, backend, git = (args) => run('git', args, { cwd: root }), log = console.log, sleep = delay, now = Date.now,
} = {}) {
  const options = parseArguments(argv);
  const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  const version = options.tag.slice(1);
  if (version !== pkg.version) throw new Error(`The tag is ${options.tag} but package.json says ${pkg.version}.`);
  const feed = pkg.build?.publish?.find?.((entry) => entry.provider === 'github');
  if (!backend && !feed) throw new Error('build.publish must name the GitHub release feed.');
  backend ??= ghBackend(`${feed.owner}/${feed.repo}`);
  const required = requiredAssets(version, { windows: !options.macOnly });
  const wanted = [...required.mac, ...required.win];

  let release = await backend.findRelease(options.tag);
  const describe = () => (release ? missingAssets(release.assets, wanted) : wanted);

  if (options.check) {
    const missing = describe();
    log(release ? `${options.tag} is ${release.draft ? 'a draft' : 'published'}.` : `${options.tag} has no release yet.`);
    if (missing.length) { log(`Missing: ${missing.join(', ')}`); return { ok: false, missing }; }
    log('Every file is attached.');
    return { ok: true, missing: [] };
  }
  if (release && !release.draft) {
    const missing = describe();
    if (missing.length) throw new Error(`${options.tag} is already published and lacks ${missing.join(', ')}. A published release is never overwritten; ship the next minor.`);
    log(`${options.tag} is already published with every file.`);
    return { ok: true, missing: [] };
  }

  // The tag must be the commit in this checkout: the files in dist were built here.
  const tagged = (await git(['rev-parse', `refs/tags/${options.tag}^{commit}`])).trim();
  const head = (await git(['rev-parse', 'HEAD'])).trim();
  if (tagged !== head) throw new Error(`${options.tag} is not the commit checked out here, so dist was not built from it.`);

  const tree = (await git(['rev-parse', `refs/tags/${options.tag}^{tree}`])).trim();
  const mac = await readLocalMac({ root, version, tree });
  if (!release) {
    const annotation = await git(['for-each-ref', `refs/tags/${options.tag}`, '--format=%(contents)']);
    const commitMessage = await git(['log', '-1', '--format=%B', `${options.tag}^{commit}`]);
    try { await backend.createDraft(options.tag, `ScrollMind ${version}`, releaseNotes({ version, annotation, commitMessage })); } catch (error) {
      release = await backend.findRelease(options.tag); // the Windows workflow may have created the draft a moment ago
      if (!release) throw error;
    }
    // GitHub's release list can lag a just-created draft by a few seconds: look again before giving up.
    for (let attempt = 0; attempt < 10; attempt += 1) {
      if (attempt) await sleep(3_000);
      release = await backend.findRelease(options.tag);
      if (release?.draft) break;
    }
    if (!release?.draft) throw new Error(`The draft release for ${options.tag} could not be created.`);
  }

  // Zip first, checksum next, the feed last. The release is a draft, so a copy an earlier attempt left there is replaced
  // by the verified file in dist (never trusted by its name or size).
  for (const name of mac.files) {
    await backend.upload(options.tag, path.join(mac.dist, name));
    log(`Uploaded ${name}`);
  }

  const deadline = now() + options.wait * 60_000;
  for (;;) {
    release = await backend.findRelease(options.tag);
    const missing = describe();
    if (!missing.length) break;
    if (now() >= deadline) {
      log(`${options.tag} stays a draft. Missing: ${missing.join(', ')}`);
      throw new Error(`Not published: ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not attached.`);
    }
    log(`Waiting for ${missing.join(', ')}`);
    await sleep(30_000);
  }

  await verifyRemoteFiles(backend, options.tag, version, release.assets, mac, { windows: !options.macOnly });
  await backend.publish(options.tag);
  const after = await backend.findRelease(options.tag);
  const stillMissing = after ? missingAssets(after.assets, wanted) : wanted;
  if (!after || after.draft || stillMissing.length) throw new Error(`${options.tag} did not publish cleanly${stillMissing.length ? `; missing ${stillMissing.join(', ')}` : ''}.`);
  log(`${options.tag} is published with ${wanted.length} files.`);
  return { ok: true, missing: [] };
}

if (runDirectly) {
  await publishRelease(process.argv.slice(2)).catch((error) => { console.error(error.message); process.exitCode = 1; });
}
