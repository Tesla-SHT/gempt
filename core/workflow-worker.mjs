#!/usr/bin/env node
import { closeSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { captureProcessIdentity } from './process-identity.mjs';
import { cascadeChildRuns, readRun, runCancelRequested, saveCompletedRun, saveRun } from './runs.mjs';
import { withLock } from './state.mjs';
import { executeWorkflowScript, WorkflowCancelledError } from './workflow-runtime.mjs';

let diagnosticFd;
let saved = false;
let activePacket = null;
let cleanupWorkspaces = null;

function diagnose(message) {
  try { writeSync(diagnosticFd ?? 2, `${message}\n`); } catch { /* ignore */ }
}

function parsePacketArg(argv) {
  const idx = argv.indexOf('--packet');
  if (idx < 0 || !argv[idx + 1]) throw new Error('workflow-worker requires --packet <path>.');
  return argv[idx + 1];
}

function finalizeRun(state, extras = {}) {
  if (!activePacket || saved) return;
  saved = true;
  const { file, runId, sessionsDir } = activePacket;
  let latest;
  try {
    latest = readRun(runId, sessionsDir, { readonly: true });
  } catch {
    latest = JSON.parse(readFileSync(file, 'utf8'));
  }
  const finishedAt = new Date().toISOString();
  const next = {
    ...latest,
    state,
    ...extras,
    finished_at: finishedAt,
    progress: {
      ...(latest.progress || {}),
      ...(extras.progress || {}),
      phase: state,
      updated_at: finishedAt,
    },
  };
  if (state === 'finished') delete next.error;
  saveCompletedRun(file, next, sessionsDir, { runQualityGates: false });
}

async function main() {
  const packetPath = parsePacketArg(process.argv.slice(2));
  activePacket = JSON.parse(readFileSync(packetPath, 'utf8'));
  const { file, runId, sessionId, sessionsDir, configPath } = activePacket;

  diagnosticFd = openSync(join(dirname(file), 'workflow.stderr.log'), 'a', 0o600);
  process.once('exit', (code) => {
    if (diagnosticFd !== undefined) {
      try { closeSync(diagnosticFd); } catch { /* ignore */ }
    }
    if (code === 0) {
      const logPath = join(dirname(file), 'workflow.stderr.log');
      try {
        if (statSync(logPath, { throwIfNoEntry: false })?.size === 0) unlinkSync(logPath);
      } catch { /* ignore */ }
    }
  });

  const handleSignal = async (signal) => {
    diagnose(`workflow-worker received ${signal}`);
    try {
      const current = JSON.parse(readFileSync(file, 'utf8'));
      await cascadeChildRuns(current, { sessionsDir, configPath, env: process.env });
    } catch { /* ignore */ }
    try { cleanupWorkspaces?.(); } catch { /* ignore */ }
    finalizeRun('interrupted', { error: `Workflow interrupted by ${signal}.` });
    process.exit(1);
  };
  process.once('SIGTERM', () => { void handleSignal('SIGTERM'); });
  process.once('SIGINT', () => { void handleSignal('SIGINT'); });

  const pidIdentity = captureProcessIdentity(process.pid);
  const lockKey = sessionId || `wf-${runId.slice(0, 12)}`;
  const started = await withLock(join(sessionsDir, `${lockKey}.dispatch.lock`), () => {
    const initial = JSON.parse(readFileSync(file, 'utf8'));
    if (initial.state !== 'queued' || runCancelRequested(file)) return false;
    const startedAt = new Date().toISOString();
    saveRun(file, {
      ...initial,
      state: 'running',
      pid: process.pid,
      pid_identity: pidIdentity,
      started_at: startedAt,
      progress: { ...(initial.progress || {}), phase: 'running', updated_at: startedAt },
    }, { sessionsDir });
    return true;
  }, { attempts: 80, delayMs: 25 });

  if (!started) {
    if (runCancelRequested(file)) {
      finalizeRun('interrupted', { error: 'Workflow cancelled before start.' });
    }
    return;
  }

  let lastProgress = null;
  try {
    const outcome = await executeWorkflowScript({
      script: activePacket.script,
      scriptPath: activePacket.scriptPath,
      args: activePacket.args,
      cwd: activePacket.cwd,
      root: activePacket.root,
      description: activePacket.description,
      workflowRunId: runId,
      hostConversationId: activePacket.hostConversationId,
      policyConversationId: activePacket.policyConversationId,
      configPath,
      sessionsDir,
      env: process.env,
      runFile: file,
      budget_usd: activePacket.budget_usd,
      budget_tokens: activePacket.budget_tokens,
      soft_threshold_ratio: activePacket.soft_threshold_ratio,
      registerCleanup(fn) { cleanupWorkspaces = fn; },
      onProgress(progress) {
        lastProgress = progress;
        try {
          const cur = JSON.parse(readFileSync(file, 'utf8'));
          if (cur.state === 'running') {
            saveRun(file, { ...cur, progress }, { sessionsDir });
          }
        } catch { /* ignore transient progress write */ }
      },
    });

    const summaryText = [
      outcome.logs.length ? `Logs:\n${outcome.logs.join('\n')}` : '',
      outcome.output ? `Output:\n${outcome.output}` : '',
    ].filter(Boolean).join('\n\n') || 'Workflow completed.';

    finalizeRun('finished', {
      budget_summary: outcome.budget_summary,
      result: {
        cli: 'workflow',
        text: summaryText,
        logs: outcome.logs,
        output: outcome.output,
        value: outcome.result,
        phases: outcome.phases,
        runs: outcome.runs,
        asks: outcome.asks,
        merges: outcome.merges,
        events: outcome.events,
        budget_summary: outcome.budget_summary,
        trace: outcome.trace,
        elapsed_sec: outcome.elapsed_sec,
      },
      progress: lastProgress || {
        phase: 'finished',
        phases: outcome.phases,
        logs: outcome.logs,
        runs: outcome.runs,
        asks: outcome.asks,
        merges: outcome.merges,
        budget_summary: outcome.budget_summary,
      },
    });
  } catch (error) {
    const cancelled = error instanceof WorkflowCancelledError;
    try {
      const current = JSON.parse(readFileSync(file, 'utf8'));
      await cascadeChildRuns(current, { sessionsDir, configPath, env: process.env });
    } catch { /* ignore */ }
    finalizeRun(cancelled ? 'interrupted' : 'failed', {
      error: String(error?.message || error),
      ...(error?.code ? { error_code: error.code } : {}),
      ...(error?.budget_summary ? { budget_summary: error.budget_summary } : {}),
      ...(error?.handoff_packet ? { handoff_packet: error.handoff_packet, handoff_packet_path: error.handoff_packet_path ?? null } : {}),
      ...(error?.trace ? { trace: error.trace } : {}),
      ...(error?.publish_receipt ? { receipt_id: error.receipt_id, publish_receipt: error.publish_receipt } : {}),
      progress: lastProgress || undefined,
    });
    process.exitCode = 1;
  }
}

main().catch((error) => {
  diagnose(`workflow-worker fatal: ${error?.stack || error}`);
  finalizeRun('failed', { error: String(error?.message || error) });
  process.exit(1);
});
