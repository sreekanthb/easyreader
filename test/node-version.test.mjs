import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { nodeProblem } from '../server/node-version.mjs';

test('only Node.js versions without known critical holes are accepted', () => {
  for (const version of ['24.24.0', '24.30.1', '26.15.1', '26.16.0', '27.0.0-alpha.0.4.0', '27.0.0', '28.1.0']) {
    assert.equal(nodeProblem(version), null, version);
  }
  for (const version of ['18.20.0', '22.24.0', '24.23.9', '25.9.0', '26.2.0', '26.15.0']) {
    assert.match(nodeProblem(version), new RegExp(`Node\\.js ${version}\\.\n`), version);
  }
  assert.match(nodeProblem('26.2.0'), /critical security hole/);
  assert.match(nodeProblem('27.0.0-alpha.0.3.0'), /critical security hole/);
  assert.doesNotMatch(nodeProblem('22.24.0'), /security hole/);
  const { engines } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(engines.node, '^24.24.0 || >=26.15.1', 'the check and package.json change together');
});
