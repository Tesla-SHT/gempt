import test from 'node:test';
import assert from 'node:assert/strict';
import { shouldSkipMagpieSelfReload } from '../scripts/sync-local.mjs';

test('shouldSkipMagpieSelfReload guards against reloading Magpie inside a GemPT worker', () => {
  assert.equal(shouldSkipMagpieSelfReload({}), false);
  assert.equal(shouldSkipMagpieSelfReload({ GEMPT_RUN_ID: '5b561b1135354fe2bde975fa4df85358' }), true);
  assert.equal(shouldSkipMagpieSelfReload({ GEMPT_WORKER_CONTEXT: '{"run_id":"abc"}' }), true);
  assert.equal(shouldSkipMagpieSelfReload({ GEMPT_RUN_ID: '   ', GEMPT_WORKER_CONTEXT: '' }), false);
  assert.equal(shouldSkipMagpieSelfReload({ GEMPT_RUN_ID: '5b561b1135354fe2bde975fa4df85358', GEMPT_ALLOW_SELF_RELOAD: '1' }), false);
});
