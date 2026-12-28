'use strict';
// Quiet time for Node: a pause of the machine for one test that measures time. All of it is quiet-time.sh, beside this
// file, whose header explains it; this only calls it. The origin is AgentSuite tools/quiet-time.cjs (exact copies elsewhere).
//
//   test('a block costs under 2 ms', t => quietTest(t, () => { ... }));   node:test: skipped with the reason when too busy
//   const { skip } = await quiet('name', fn);                             any other runner: report `skip` as a skip
//   await yieldToQuiet('round check');                                    a heavy job, before its next piece of work
//
// `fn` may run twice (once more when it failed while the machine was busy), so it makes what it needs itself.
// Where there is no POSIX shell the test just runs, as it would without this file.
const cp = require('node:child_process'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');

const SCRIPT = path.join(__dirname, 'quiet-time.sh'), WINDOWS = process.platform === 'win32';
const marker = () => process.env.MIND_QUIET_LOCK || (WINDOWS ? path.join(os.tmpdir(), 'mind-quiet.lock') : `/tmp/mind-quiet-${process.getuid()}.lock`);
const SHELL = WINDOWS ? ['C:\\Program Files\\Git\\bin\\sh.exe', 'C:\\Program Files (x86)\\Git\\bin\\sh.exe'].find((f) => fs.existsSync(f)) : '/bin/sh';

function call(...args) {
  if (!SHELL) return { status: 0, said: '' };
  const r = cp.spawnSync(SHELL, [SCRIPT, ...args], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
  if (r.error) return { status: 0, said: '' };
  return { status: r.status, said: (r.stdout || '').trim() };
}

/** Take quiet time in this process's name. Returns the reason to skip, or null. */
function begin(name) {
  const r = call('begin', String(process.pid), name);
  if (r.status === 77) return r.said.replace(/^SKIPPED /, '') || 'the machine is under heavy load';
  if (process.env.MIND_QUIET_IN === undefined) process.env.MIND_QUIET_IN = String(process.pid);
  return null;
}
function end() {
  call('end', String(process.pid));
  if (process.env.MIND_QUIET_IN === String(process.pid)) delete process.env.MIND_QUIET_IN;
}

/** Run fn in quiet time. Resolves to { skip: reason } when the machine never went quiet, else to { value }. */
async function quiet(name, fn) {
  const skip = begin(name);
  if (skip) return { skip };
  let failed;
  try { return { value: await fn() }; } catch (error) {
    if (call('busy').status !== 1) throw error;
    failed = error;
  } finally { end(); }
  console.error(`${name} failed, but the machine got busy while it ran. Running it once more`);
  if (begin(name)) throw failed;
  try { return { value: await fn() }; } finally { end(); }
}

/** The same for a node:test context: a machine that never went quiet makes it a skipped test, with the reason. */
async function quietTest(t, fn) {
  const { skip } = await quiet(t.name, fn);
  if (skip) t.skip(skip);
}

/** Wait while another process's timing test has quiet time. Costs one look at a file when none has. */
function yieldToQuiet(who = 'this job') {
  if (!SHELL || !fs.existsSync(marker())) return Promise.resolve();
  return new Promise((resolve) => {
    const child = cp.spawn(SHELL, [SCRIPT, 'yield', who], { stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true });
    child.on('error', () => resolve()); child.on('close', () => resolve());
  });
}

module.exports = { quiet, quietTest, yieldToQuiet };
