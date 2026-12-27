// One ddev config or start at a time on the machine, and waits that ask the site again rather than sleep (#20).
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';

const PKG = fs.existsSync(path.join(__dirname, '..', 'package.json')) ? path.join(__dirname, '..') : path.join(__dirname, '..', '..');
const FUNCTIONS = path.join(PKG, 'scripts', 'functions', 'fun-wekan.sh');

/** Run bash with the plugin's functions sourced and `ddev` replaced by a recorder of its command lines. */
function bash(script: string, env: Record<string, string> = {}) {
  const fake = 'ddev() { echo "ddev $*" >> "${DDEV_LOG:-/dev/null}" ; return 0 ; }';
  const clean = { ...process.env } as Record<string, string>;
  delete clean.DDEV_ROUTER_LOCK_HELD;
  return spawnSync('bash', ['-c', `${fake}\nsource ${FUNCTIONS}\n${script}`], { encoding: 'utf8', env: { ...clean, ...env } });
}

function root() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wekan-lock-'));
}

test('a ddev command runs holding the machine\'s ddev lock, and says so to the ddev it starts', () => {
  const r = root();
  const out = bash('wekan_ddev_locked bash -c \'flock -n "${WORKSPACE_ROOT}/.ddev-router.lock" true && echo free || echo held ; echo "held=${DDEV_ROUTER_LOCK_HELD:-}"\'', { WORKSPACE_ROOT: r });
  assert.strictEqual(out.status, 0, out.stderr);
  assert.match(out.stdout, /^held\nheld=1$/m, 'the lock is held while the command runs, and the command knows');
  assert.ok(fs.existsSync(path.join(r, '.ddev-router.lock')), 'the lock file of the dashboard and the core\'s ddev wrapper');
  const after = spawnSync('flock', ['-n', path.join(r, '.ddev-router.lock'), 'true']);
  assert.strictEqual(after.status, 0, 'the lock is free again afterwards');
});

test('a ddev command waits for a lock another holds, for the time the settings give, and fails after it', () => {
  const r = root();
  const lock = path.join(r, 'other.lock');
  const out = bash(`exec 8>> "${lock}" ; flock -x 8 ; wekan_ddev_locked echo ran ; echo "rc=$?"`, { WORKSPACE_ROOT: r, WORKSPACE_DDEV_LOCK: lock, plugin_wekan_lock_wait: '1' });
  assert.match(out.stdout, /Waiting for another ddev config or start/);
  assert.match(out.stdout, /was not free after 1 s\.\nrc=1/);
  assert.doesNotMatch(out.stdout, /^ran$/m, 'the command did not run');
});

test('a caller that holds the lock already is not made to wait for itself', () => {
  const r = root();
  const lock = path.join(r, '.ddev-router.lock');
  const out = bash(`exec 8>> "${lock}" ; flock -x 8 ; wekan_ddev_locked echo ran`, { WORKSPACE_ROOT: r, DDEV_ROUTER_LOCK_HELD: '1', plugin_wekan_lock_wait: '1' });
  assert.strictEqual(out.status, 0, out.stderr);
  assert.strictEqual(out.stdout.trim(), 'ran');
});

test('every ddev config, start, restart and delete of the builder and its tools goes through the lock, and nothing sleeps', () => {
  for (const dir of ['scripts', 'commands']) {
    for (const f of fs.readdirSync(path.join(PKG, dir), { recursive: true }) as string[]) {
      const file = path.join(PKG, dir, f);
      if (!f.endsWith('.sh') || !fs.statSync(file).isFile()) continue;
      const src = fs.readFileSync(file, 'utf8');
      for (const [i, line] of src.split('\n').entries()) {
        if (/^\s*#/.test(line)) continue;
        // The one sleep left is inside MongoDB's own container, where it starts its replica set (not the builder's wait).
        if (!/mongod --storageEngine/.test(line)) assert.doesNotMatch(line, /\bsleep\b/, `${dir}/${f}:${i + 1} sleeps`);
        if (/(^|[;&|(]\s*|\s)(ddev (config|start|restart|delete)\b|ddev_up |drop_database\b)/.test(line) && !/echo |\(ddev start in |^\s*function /.test(line)) {
          assert.match(line, /wekan_ddev_locked (ddev |ddev_up |drop_database\b)/, `${dir}/${f}:${i + 1} runs ddev without the lock`);
        }
      }
    }
  }
});

test('the builder waits for the site with curl asking again, for the time the settings give', () => {
  const r = root();
  const log = path.join(r, 'ddev.log');
  const out = bash('wekan_wait', { WORKSPACE_ROOT: r, DDEV_LOG: log, plugin_wekan_wait: '7' });
  assert.strictEqual(out.status, 0, out.stderr);
  assert.match(fs.readFileSync(log, 'utf8'), /^ddev exec curl -fsS -o \/dev\/null --retry 7 --retry-delay 3 --retry-all-errors --retry-max-time 7 -m 15 http:\/\/wekan:8080\/sign-in$/m);
});

test('the default accounts are listed without their password', () => {
  const src = fs.readFileSync(FUNCTIONS, 'utf8');
  assert.doesNotMatch(src, /echo "[^"]*password: \$\{!user_password\}/i, 'no password in the build log');
});
