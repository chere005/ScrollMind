// Fails when the window draws a rounded corner that looks pixelated at any display scale from 100% to 300%.
//   npm run test:round               every scale and window width (several minutes)
//   npm run test:round -- --quick    fewer, for use while working
// The scenes are in tools/round-check.config.mjs; AgentSuite's tools/round-check measures them in headless Chromium.
//   ROUND_CHECK             path to its web.mjs (default ~/GIT/AgentSuite/tools/round-check/web.mjs)
//   ROUND_CHECK_PLAYWRIGHT  a folder whose Playwright has its Chromium installed (default: this project)
//   ROUND_CHECK_OUT         where pictures of failing corners go (default: test-results/round)
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const tool = process.env.ROUND_CHECK || join(homedir(), 'GIT/AgentSuite/tools/round-check/web.mjs');
if (!existsSync(tool)) {
  console.error(`test:round: nothing was checked: ${tool} is missing. Update AgentSuite or set ROUND_CHECK.`);
  process.exit(1);
}
const { status } = spawnSync(process.execPath, [tool, '--config', join(root, 'tools/round-check.config.mjs'),
  '--playwright', process.env.ROUND_CHECK_PLAYWRIGHT || root, '--out', process.env.ROUND_CHECK_OUT || join(root, 'test-results/round'),
  ...process.argv.slice(2)], { stdio: 'inherit' });
if (status) console.error('test:round failed. If Chromium is missing, run: npx playwright install chromium');
process.exit(status ?? 1);
