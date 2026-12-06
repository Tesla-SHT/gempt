import { userInfo } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMagpieReloadEnv, shouldSkipMagpieSelfReload } from '../scripts/sync-local.mjs';

test('buildMagpieReloadEnv uses the real home for isolated worker sandboxes', () => {
  const env = buildMagpieReloadEnv({ HOME: '/home/test/.cache/gempt-worker/step-home' });
  assert.equal(env.HOME, userInfo().homedir);
  assert.equal(env.USERPROFILE, userInfo().homedir);
});

test('shouldSkipMagpieSelfReload guards against reloading Magpie inside a GemPT worker', () => {
  assert.equal(shouldSkipMagpieSelfReload({}), false);
  assert.equal(shouldSkipMagpieSelfReload({ GEMPT_RUN_ID: '5b561b1135354fe2bde975fa4df85358' }), true);
  assert.equal(shouldSkipMagpieSelfReload({ GEMPT_WORKER_CONTEXT: '{"run_id":"abc"}' }), true);
  assert.equal(shouldSkipMagpieSelfReload({ GEMPT_RUN_ID: '   ', GEMPT_WORKER_CONTEXT: '' }), false);
  assert.equal(shouldSkipMagpieSelfReload({ GEMPT_RUN_ID: '5b561b1135354fe2bde975fa4df85358', GEMPT_ALLOW_SELF_RELOAD: '1' }), false);
});
