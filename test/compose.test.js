// docker-compose.hub.yml: the settings the go-live runbook relies on. No Docker needed.
//   npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const compose = readFileSync(new URL('../docker-compose.hub.yml', import.meta.url), 'utf8');
const service = name => {
  const m = compose.match(new RegExp(`^  ${name}:\\n((?:    .*\\n|\\s*\\n)+)`, 'm'));
  assert.ok(m, `service ${name} not found`);
  return m[1];
};

test('HUB_GATE comes from the environment, on by default, so HUB_GATE=0 in Dokploy returns to old mode', () => {
  assert.match(service('milestones-web'), /^      HUB_GATE: \$\{HUB_GATE:-1\}$/m);
  assert.doesNotMatch(compose, /HUB_GATE: "1"/);
});

test('HUB_PASS_SECRET goes to the gate only', () => {
  assert.match(service('hub-gate'), /HUB_PASS_SECRET: \$\{HUB_PASS_SECRET\}/);
  assert.doesNotMatch(service('milestones-web'), /HUB_PASS_SECRET/);
});
