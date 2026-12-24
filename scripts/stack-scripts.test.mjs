/**
 * What the stack scripts ask Docker to do.
 *
 * scripts/demo.sh used to run `docker compose down -v` against
 * docker-compose.yml under the deployment's own project name, with no
 * confirmation: `demo.sh down` deleted the production database volume, and the
 * backups with it (#847). These cases run the real scripts with a stub `docker`
 * that only records its arguments, and assert on what would have been executed.
 *
 * @author Luca Ostinelli
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

// One line per invocation, arguments separated by spaces. `compose version`
// must succeed: demo.sh checks for the plugin before doing anything. Only the
// call equal to `fail` reports an error.
const RECORDER = `#!/bin/sh
echo "docker $*" >> "$STUB_LOG"
[ "$*" != "$STUB_FAIL" ]
`;

function run(script, args, { fail = '' } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'stack-scripts-'));
  const bin = path.join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'docker'), RECORDER, { mode: 0o755 });
  const log = path.join(dir, 'calls.log');
  const result = spawnSync(path.join(root, script), args, {
    encoding: 'utf8',
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: dir, STUB_LOG: log, STUB_FAIL: fail },
  });
  const calls = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];
  return { ...result, calls };
}

/** The compose commands that act on a project (the plugin probe does not). */
const projectCalls = (calls) => calls.filter((call) => call.startsWith('docker compose ') && call !== 'docker compose version');

test('demo.sh down removes the demo project and nothing else (#847)', () => {
  const { status, calls, stderr } = run('scripts/demo.sh', ['down']);
  assert.equal(status, 0, stderr);
  const down = calls.filter((call) => / down( |$)/.test(call));
  assert.equal(down.length, 1, calls.join('\n'));
  assert.match(down[0], /-p staffscheduler-demo /);
  // Every compose call the script makes is scoped to the demo project; one
  // without -p would resolve to the deployment's default project.
  for (const call of projectCalls(calls)) assert.match(call, /-p staffscheduler-demo /, call);
});

for (const command of ['up', 'reset']) {
  test(`demo.sh ${command} seeds inside the demo project, not from the host (#762)`, () => {
    // MySQL is not published to the host, so a host-side npm script cannot reach it.
    const { status, calls, stderr } = run('scripts/demo.sh', [command]);
    assert.equal(status, 0, stderr);
    const seeds = calls.filter((call) => call.endsWith(' seed npm run db:seed:demo'));
    assert.equal(seeds.length, 1, calls.join('\n'));
    assert.match(seeds[0], /-p staffscheduler-demo .* run --rm /);
  });
}

test('rolling-deploy.sh starts no replica when the migration fails (#1018)', () => {
  const migrate = 'compose run --rm --no-deps migrate';
  const { status, calls } = run('ops/deploy/rolling-deploy.sh', [], { fail: migrate });
  assert.notEqual(status, 0);
  assert.equal(calls.at(-1), `docker ${migrate}`, calls.join('\n'));
});
