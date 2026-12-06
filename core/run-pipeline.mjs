import { recordFailure, recordSuccess } from './runners/circuit-breaker.mjs';
import { TurnInterrupted } from './runners/journal.mjs';

const recordedOutcomes = new Set();
const MAX_RECORDED_OUTCOMES = 1024;

function runnerKey(runnerId) {
  return String(runnerId || '').trim().toLowerCase();
}

export function isInterruptedError(error) {
  return error instanceof TurnInterrupted || error?.name === 'TurnInterrupted'
    || error?.code === 'TURN_INTERRUPTED';
}

export function recordRunOutcome(runnerId, {
  runId = '', turnId = '', error = null, interrupted = false,
} = {}) {
  const key = runnerKey(runnerId);
  if (!key) return null;
  // Execution and worker persistence report the same run; charge it only once.
  const identity = runId ? String(runId) : '';
  if (identity && recordedOutcomes.has(identity)) return null;
  if (identity) {
    recordedOutcomes.add(identity);
    if (recordedOutcomes.size > MAX_RECORDED_OUTCOMES) {
      recordedOutcomes.delete(recordedOutcomes.values().next().value);
    }
  }
  const healthyInterruption = interrupted || isInterruptedError(error);
  // Cancellation confirms the CLI responded; it is not a health failure.
  const state = error && !healthyInterruption ? recordFailure(key, error) : recordSuccess(key);
  return { runner_id: key, state, interrupted: healthyInterruption, ...(turnId ? { turn_id: turnId } : {}) };
}

export async function executeRunPipeline(runnerId, execute, hooks = {}) {
  if (typeof execute !== 'function') throw new TypeError('executeRunPipeline requires an execute function.');
  const outcome = (state, extra = {}) => {
    const turnId = typeof hooks.turnId === 'function' ? hooks.turnId() : hooks.turnId;
    const recorded = recordRunOutcome(runnerId, {
      runId: hooks.runId, turnId, error: extra.error, interrupted: extra.interrupted,
    });
    return { runner_id: runnerKey(runnerId), state, ...extra, recorded };
  };
  let result;
  try {
    result = await execute();
  } catch (error) {
    const interrupted = isInterruptedError(error);
    const receipt = outcome(interrupted ? 'interrupted' : 'failed', { error, interrupted });
    await hooks.onFailure?.(error, receipt);
    await hooks.onOutcome?.(receipt);
    throw error;
  }
  const receipt = outcome('finished', { result });
  await hooks.onSuccess?.(result, receipt);
  await hooks.onOutcome?.(receipt);
  return result;
}
