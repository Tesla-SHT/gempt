import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { evaluateApproval, pendingApprovalRecord, readApprovalDecision, resolvePendingApproval } from './approval-gate.mjs';
import { getApprovalPolicy, normalizeApprovalPolicy, readJsonSafe, resolveConfigPath, resolveEffectiveConfig, resolveSessionsDir } from './config.mjs';
import { withPublishStoreSync } from './run-store.mjs';
import { runDirectory, saveRun, updateRunState } from './runs-io.mjs';

const timestamp = () => new Date().toISOString();

function persist(receipt, sessionsDir) {
  receipt.updated_at = timestamp();
  const keys = Object.keys(receipt);
  const values = Object.values(receipt).map((value) => typeof value === 'boolean' ? Number(value) : value ?? null);
  const stored = withPublishStoreSync(sessionsDir, (db) => db.run(
    `INSERT INTO publish_receipts (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})
     ON CONFLICT(receipt_id) DO UPDATE SET ${keys.map((key) => `${key}=excluded.${key}`).join(',')}`, ...values));
  if (!stored) throw new Error('Publish receipt storage unavailable.');
}

export function readPublishReceipt(receiptId, { sessionsDir } = /** @type {Record<string, any>} */ ({})) {
  const row = withPublishStoreSync(sessionsDir, (db) => db.get('SELECT * FROM publish_receipts WHERE receipt_id=?', receiptId));
  if (!row) return null;
  for (const field of ['verify_ok', 'rollback_confirmed', 'conflict_cleaned']) {
    if (row[field] != null) row[field] = Boolean(row[field]);
  }
  return { ...row, files: JSON.parse(row.files_json) };
}

function publishPolicy(options) {
  const config = readJsonSafe(resolveConfigPath(options.configPath || options.env?.GEMPT_CONFIG));
  const configured = getApprovalPolicy(resolveEffectiveConfig(config, options.host_conversation_id));
  const raw = options.approval_policy ?? options.approvalPolicy;
  const requested = normalizeApprovalPolicy(raw);
  if (raw != null && !requested) throw Object.assign(new Error('Invalid approval_policy.'), { status: 400 });
  const policies = ['auto', 'gate_destructive', 'strict'];
  return policies[Math.max(policies.indexOf(configured), policies.indexOf(requested))];
}

async function awaitDecision(receipt, pending, options, sessionsDir) {
  const runId = receipt.approval_run_id;
  const directory = runDirectory(runId, sessionsDir);
  const file = join(directory, 'state.json');
  mkdirSync(directory, { recursive: true });
  saveRun(file, { run_id: runId, source: 'publish', state: 'waiting_approval', cwd: receipt.target_cwd,
    host_conversation_id: options.host_conversation_id, goal: pending.summary, created_at: receipt.created_at,
    pending_approval: pending, waiting_since: timestamp(), progress: { phase: 'waiting_approval' } }, { sessionsDir });
  try {
    const deadline = Date.now() + (options.approval_timeout_ms ?? 30 * 60_000);
    for (;;) {
      const decision = readApprovalDecision(directory, pending.id);
      if (decision?.run_id === runId) return decision.decision !== 'deny';
      if (Date.now() >= deadline || options.signal?.aborted) {
        try {
          resolvePendingApproval(runId, { approval_id: pending.id, decision: 'deny', feedback: 'Publish approval expired or cancelled.' }, { sessionsDir });
        } catch (error) { if (error.status !== 409) throw error; }
        return false;
      }
      await sleep(75);
    }
  } finally {
    updateRunState(file, (latest) => {
      if (latest.pending_approval && latest.pending_approval.id !== pending.id) return latest;
      return { ...latest, state: 'finished', pending_approval: null, waiting_since: null,
        finished_at: timestamp(), progress: { phase: 'finished' } };
    }, { sessionsDir });
  }
}

export function publishWorktree(worktree, target, options, prepare, apply, head) {
  const snapshot = prepare();
  if (options.checkOnly) return apply(snapshot);
  const sessionsDir = resolveSessionsDir(options.sessionsDir || options.env?.GEMPT_SESSIONS_DIR);
  const policy = publishPolicy(options);
  const receipt = {
    receipt_id: `pub_${randomUUID()}`, source_kind: options.source_kind || 'cli_apply',
    run_id: options.run_id ?? null, workflow_id: options.workflow_id ?? null, swarm_id: options.swarm_id ?? null,
    race_id: options.race_id ?? null, worktree_path: worktree, target_cwd: target, base_head_before: head(),
    target_head_after: null, patch_sha256: snapshot.hash, files_json: JSON.stringify(snapshot.files),
    verify_cmd: options.verify_cmd?.trim() || null, approval_policy: policy, approval_id: null, approval_run_id: null,
    authorization: null, status: 'pending_approval', verify_ok: null, verify_exit_code: null, verify_output_tail: null,
    rollback_confirmed: null, rollback_error: null, conflict_cleaned: null, cleanup_error: null,
    created_at: timestamp(), updated_at: null,
  };
  const operation = { ...receipt, kind: 'publish', cwd: snapshot.source, files: snapshot.files,
    owned_paths: options.owned_paths, destructive: snapshot.destructive || options.forceBranch,
    export_branch: options.exportBranch, summary: `Publish ${snapshot.files.length} file(s) to ${target}` };
  const evaluation = evaluateApproval({ policy, operation });
  const gated = options.require_approval === true || evaluation.action === 'require_approval';
  const pending = gated ? pendingApprovalRecord(operation, evaluation.classification) : null;
  if (pending) {
    receipt.approval_id = pending.id;
    receipt.approval_run_id = randomUUID().replaceAll('-', '');
  } else receipt.authorization = 'auto';
  persist(receipt, sessionsDir);

  function finish() {
    try { receipt.target_head_after = head(); } catch { receipt.target_head_after = null; }
    persist(receipt, sessionsDir);
    return { receipt_id: receipt.receipt_id, publish_receipt: { ...receipt, files: snapshot.files } };
  }

  function publish(approved, approvalError = null) {
    let checkpoint = null;
    let verify = null;
    try {
      if (!approved) {
        receipt.status = receipt.authorization = 'denied';
        throw approvalError || Object.assign(new Error('Publish approval denied.'), { status: 403, code: 'PUBLISH_DENIED' });
      }
      if (gated) receipt.authorization = 'approved';
      receipt.status = 'conflict_failed';
      checkpoint = options.checkpoint?.();
      if (receipt.verify_cmd && (!checkpoint?.oid || !options.verify || !options.rollback)) {
        throw new Error('Host verification requires a checkpoint, verifier and rollback handler.');
      }
      if (gated) {
        try {
          if (prepare().hash !== snapshot.hash || head() !== receipt.base_head_before) throw new Error('Patch or target HEAD changed.');
        } catch (cause) {
          receipt.status = 'stale_patch';
          throw Object.assign(new Error(`Publish aborted: stale_patch. ${cause.message}`, { cause }), { status: 409, code: 'STALE_PATCH' });
        }
      }
      const result = apply(snapshot);
      receipt.status = 'applied';
      if (receipt.verify_cmd) {
        try { verify = options.verify(receipt.verify_cmd); }
        catch (error) { verify = { ok: false, error: error.message }; }
        receipt.verify_ok = verify.ok;
        receipt.verify_exit_code = verify.exit_code ?? null;
        receipt.verify_output_tail = verify.output_tail || verify.error || '';
        if (!verify.ok) {
          try {
            const rollback = options.rollback(checkpoint);
            if (!rollback?.rolled_back || rollback.ok === false) throw new Error(rollback?.error || 'Rollback not confirmed.');
            receipt.rollback_confirmed = true;
            receipt.status = 'rolled_back';
          } catch (error) {
            receipt.rollback_confirmed = false;
            receipt.rollback_error = String(error.message || error);
            receipt.status = 'rollback_failed';
          }
          const detail = receipt.rollback_confirmed ? 'and was rolled back' : `and rollback failed (${receipt.rollback_error})`;
          throw Object.assign(new Error(`Merge verification failed ${detail}: ${verify.error}`), {
            code: 'MERGE_VERIFY_FAILED', verify, rolled_back_to: receipt.rollback_confirmed ? checkpoint.oid : null,
            rollback_confirmed: receipt.rollback_confirmed, rollback_error: receipt.rollback_error,
          });
        }
        receipt.status = 'verified';
      }
      const fields = finish();
      if (options.source_kind) return { ...result, ...fields, ...(checkpoint ? { checkpoint_oid: checkpoint.oid, verify } : {}) };
      return Object.defineProperties(result, { receipt_id: { value: fields.receipt_id }, publish_receipt: { value: fields.publish_receipt } });
    } catch (error) {
      receipt.conflict_cleaned = error.conflict_cleaned ?? null;
      receipt.cleanup_error = error.cleanup_error ?? null;
      let fields;
      try {
        fields = finish();
      } catch (persistError) {
        fields = {
          receipt_id: receipt.receipt_id,
          publish_receipt: { ...receipt, files: snapshot.files },
          receipt_persist_error: String(persistError?.message || persistError),
        };
      }
      throw Object.assign(error, fields, { checkpoint_oid: checkpoint?.oid || null });
    }
  }
  return pending ? awaitDecision(receipt, pending, options, sessionsDir).then(publish, (error) => publish(false, error)) : publish(true);
}
