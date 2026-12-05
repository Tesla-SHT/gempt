import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { detectSystemAttention, ensureSwarm, resolveImplicitSwarmId, upsertWorker } from "../core/swarm-bus.mjs";
import { runDirectory, saveRun } from "../core/runs.mjs";
import { buildSwarmSnapshot, runSwarmOperation, sortRunsByRecency } from "../core/swarm-service.mjs";
import {
  boundedDiffPreview, clampAttentionText, isImplicitFinishedWorker, overviewStatusSummary,
  overviewWorkerContent, partitionOverviewWorkers, splitSystemAttention, systemAttentionKey,
  workerVisualState, worktreeActionPath,
} from "../mcp_app/swarm-ui.js";

const HOST = "aaaaaaaa-1111-1111-1111-aaaaaaaaaaaa";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "gempt-evolution-overview-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "workspace");
  const sessionsDir = join(root, "sessions");
  mkdirSync(cwd);
  mkdirSync(sessionsDir);
  return { root, cwd, sessionsDir, options: { root: cwd, sessionsDir, conversationId: HOST } };
}

function putRun(f, runId, props = {}) {
  const dir = runDirectory(runId, f.sessionsDir);
  mkdirSync(dir, { recursive: true });
  saveRun(join(dir, "state.json"), {
    run_id: runId, cwd: f.cwd, session_id: "session-" + runId, state: "finished",
    goal: "Exercise the Overview", created_at: "2026-01-01T00:00:00Z", ...props,
  });
}

function putNativeBoard(f) {
  const appData = join(f.root, "app-data");
  const dir = join(appData, "brain", HOST, ".system_generated", "swarm");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "members.json"), JSON.stringify({ title: "Native Overview", members: {
    coordinator: { conversation_id: HOST, role: "coordinator", model: "Gemini" },
  } }));
  writeFileSync(join(dir, "board.jsonl"), JSON.stringify({
    seq: 1, agent: "coordinator", text: "Start", time: "2026-01-01T00:00:00Z",
  }) + "\n");
  f.options.env = { GEMPT_AGY_APP_DATA_DIR: appData, ANTIGRAVITY_APP_DATA_DIR: join(f.root, "unused") };
}

test("sortRunsByRecency uses timestamps rather than run_id order", () => {
  const old = { run_id: "0".repeat(32), started_at: "2026-01-01T00:00:00Z" };
  const middle = { run_id: "f".repeat(32), updated_at: "2026-01-01T00:00:02Z" };
  const newest = { run_id: "8".repeat(32), finished_at: "2026-01-01T00:00:03Z" };
  assert.deepEqual(sortRunsByRecency([old, newest, middle]).map(run => run.run_id),
    [newest.run_id, middle.run_id, old.run_id]);
});

test("hybrid snapshots order related runs by recency and enrich implicit workers", async (t) => {
  const f = fixture(t);
  putNativeBoard(f);
  const old = "f".repeat(32), middle = "8".repeat(32), newest = "0".repeat(32), failed = "1".repeat(32);
  putRun(f, old, { host_conversation_id: HOST, title: "Old task", state: "finished",
    started_at: "2026-01-01T00:00:00Z", finished_at: "2026-01-01T00:00:01Z" });
  putRun(f, middle, { host_conversation_id: HOST, title: "Middle task", state: "finished",
    started_at: "2026-01-01T00:00:01Z", finished_at: "2026-01-01T00:00:02Z" });
  putRun(f, newest, { host_conversation_id: HOST, title: "Newest task", state: "finished",
    started_at: "2026-01-01T00:00:02Z", finished_at: "2026-01-01T00:00:03Z",
    progress: { phase: "finalizing", updated_at: "2026-01-01T00:00:03Z", last_command: "git status",
      last_message: "[mode=exec | cli=codex] Newest result\nSecond line" },
    result: { elapsed_sec: 12.5, text: "Fallback result" } });
  putRun(f, failed, { host_conversation_id: HOST, title: "Ancient failure", state: "failed",
    started_at: "2020-01-01T00:00:00Z", finished_at: "2020-01-01T00:00:01Z",
    error: "Legacy failure\nstack trace", progress: { last_message: "Partial work" } });

  const snap = await runSwarmOperation("snapshot", {}, f.options);
  const runMembers = snap.members.filter(member => member.run_id);
  assert.deepEqual(runMembers.map(member => member.run_id), [newest, middle, old, failed]);
  const member = runMembers.find(item => item.run_id === newest);
  assert.equal(member.display_title, "Newest task");
  assert.equal(member.run_state, "finished");
  assert.equal(member.phase, "finalizing");
  assert.equal(member.last_command, "git status");
  assert.equal(member.elapsed_sec, 12.5);
  assert.equal(member.started_at, "2026-01-01T00:00:02Z");
  assert.equal(member.finished_at, "2026-01-01T00:00:03Z");
  assert.equal(member.updated_at, "2026-01-01T00:00:03Z");
  assert.equal(member.result_summary, "Newest result\nSecond line");
  assert.equal(member.error_summary, "");
  assert.equal(member.implicit, true);

  const alert = snap.systemAttention.find(item => item.run_id === failed);
  assert.equal(alert.kind, "error");
  assert.equal(alert.historical, true);
  assert.equal(alert.timestamp, "2020-01-01T00:00:01Z");
  assert.equal(alert.display_title, "Ancient failure");
  assert.equal(alert.implicit, true);
  for (const item of snap.systemAttention) {
    for (const field of ["timestamp", "run_id", "display_title", "implicit", "historical"]) {
      assert.equal(Object.hasOwn(item, field), true, field);
    }
  }
});

test("overview marks stale implicit failures historical and preserves legacy alert fields", async (t) => {
  const f = fixture(t);
  const swarmId = resolveImplicitSwarmId(HOST);
  const runId = "2".repeat(32);
  await ensureSwarm({ swarmId, hostConversationId: HOST, cwd: f.cwd, sessionsDir: f.sessionsDir });
  await upsertWorker(swarmId, { name: "solo-aaaaaaaaaaaa", state: "stopped", run_id: runId,
    cli: "codex", error: "Legacy failure\nstack trace" }, f.options);
  putRun(f, runId, { swarm_id: swarmId, swarm_agent: "solo-aaaaaaaaaaaa", implicit_swarm_worker: true,
    host_conversation_id: HOST, title: "Legacy worker", state: "failed",
    started_at: "2020-01-01T00:00:00Z", finished_at: "2020-01-01T00:00:01Z",
    error: "Legacy failure\nstack trace", progress: { phase: "done", last_command: "npm test",
      last_message: "[mode=exec] Partial result\nMore detail" }, result: { elapsed_sec: 4 } });

  const overview = await runSwarmOperation("overview", { swarm_id: swarmId }, f.options);
  const member = overview.roster.find(item => item.run_id === runId);
  assert.equal(member.display_title, "Legacy worker");
  assert.equal(member.run_state, "failed");
  assert.equal(member.result_summary, "Partial result\nMore detail");
  assert.equal(member.error_summary, "Legacy failure");
  const alert = overview.system_attention.find(item => item.kind === "error");
  assert.equal(alert.agent, "solo-aaaaaaaaaaaa");
  assert.equal(alert.text, "Legacy failure\nstack trace");
  assert.equal(alert.historical, true);
  assert.equal(alert.run_id, runId);
  assert.equal(alert.timestamp, "2020-01-01T00:00:01Z");
});

test("snapshot marks old, stopped, and superseded solo errors historical", async (t) => {
  const f = fixture(t);
  const swarmId = resolveImplicitSwarmId(HOST);
  await ensureSwarm({ swarmId, hostConversationId: HOST, cwd: f.cwd, sessionsDir: f.sessionsDir });
  const now = Date.now();
  const at = (msAgo) => new Date(now - msAgo).toISOString();
  const failures = [
    { name: "solo-20723677b331", runId: "1".repeat(32), state: "interrupted", finishedAt: at(0),
      error: "Local OpenCode server exited before confirming turn completion." },
    { name: "solo-51d5db4c5f56", runId: "2".repeat(32), state: "failed", finishedAt: at(20 * 60_000),
      error: "Legacy stream failure" },
    { name: "solo-f8c60d5c0bf8", runId: "3".repeat(32), state: "failed", finishedAt: at(2 * 60_000),
      error: "Connection lost mid-reply" },
  ];
  const rawRoster = [];
  for (const failure of failures) {
    rawRoster.push(await upsertWorker(swarmId, { name: failure.name, state: "stopped", run_id: failure.runId,
      cli: "codex", error: failure.error }, f.options));
    putRun(f, failure.runId, { swarm_id: swarmId, swarm_agent: failure.name, implicit_swarm_worker: true,
      host_conversation_id: HOST, title: failure.name, state: failure.state,
      started_at: at(30 * 60_000), finished_at: failure.finishedAt, error: failure.error });
  }
  const rawErrors = detectSystemAttention({}, rawRoster, [], new Map()).filter(item => item.kind === "error");
  assert.equal(rawErrors.length, failures.length);
  for (const failure of failures) {
    const alert = rawErrors.find(item => item.agent === failure.name);
    assert.ok(alert, failure.name);
    assert.equal(alert.text, failure.error);
    assert.equal(alert.historical, true, failure.name);
  }
  const newerRun = "4".repeat(32);
  await upsertWorker(swarmId, { name: "solo-aaaaaaaaaaaa", state: "waiting", run_id: newerRun,
    cli: "codex" }, f.options);
  putRun(f, newerRun, { swarm_id: swarmId, swarm_agent: "solo-aaaaaaaaaaaa", implicit_swarm_worker: true,
    host_conversation_id: HOST, title: "Newer solo task", state: "finished",
    started_at: at(60_000), finished_at: at(0) });

  const snap = await buildSwarmSnapshot({ cwd: f.cwd, host_conversation_id: HOST, sessionsDir: f.sessionsDir });
  assert.equal(snap.source, "gempt");
  for (const failure of failures) {
    const alert = snap.systemAttention.find(item => item.agent === failure.name);
    assert.ok(alert, failure.name);
    assert.equal(alert.kind, "error");
    assert.equal(alert.text, failure.error);
    assert.equal(alert.run_id, failure.runId);
    assert.equal(alert.historical, true, failure.name);
    assert.equal(alert.run_state, failure.state);
    assert.equal(alert.timestamp, failure.finishedAt);
  }
});

test("Overview counts implicit finished workers and classifies distinct visual states", () => {
  const workers = [
    { name: "implicit-done", implicit: true, state: "working", run_state: "finished", finished_at: "2026-12-05T11:55:00Z",
      display_title: "Finished implicit task", result_summary: "Completed result", task_summary: "Raw prompt fallback" },
    { name: "board-done", state: "working" },
    { name: "runner", state: "working", run_state: "running", phase: "building", last_command: "npm test",
      display_title: "Live task", task_summary: "Raw prompt fallback" },
    { name: "idle", state: "waiting", display_title: "Idle worker" },
    { name: "failed", state: "stopped", run_state: "failed", error_summary: "Failure first line\nstack", task_summary: "Raw prompt fallback" },
  ];
  const summary = overviewStatusSummary(workers, new Set(["board-done"]));
  assert.deepEqual(summary, { total: 5, running: 1, completed: 2, failed: 1, waiting: 1 });
  assert.equal(isImplicitFinishedWorker(workers[0]), true);
  assert.equal(workerVisualState(workers[0]), "finished");
  assert.equal(workerVisualState(workers[2]), "working");
  assert.equal(workerVisualState(workers[3]), "waiting");
  assert.equal(workerVisualState(workers[4]), "failed");
  assert.deepEqual(overviewWorkerContent(workers[0]), { state: "finished", title: "Finished implicit task", body: "Completed result" });
  assert.deepEqual(overviewWorkerContent(workers[2]), { state: "working", title: "Live task", body: "building · npm test" });
  assert.deepEqual(overviewWorkerContent(workers[4]), { state: "failed", title: "failed", body: "Failure first line" });
});

test("Overview ordering keeps active workers first and collapses older terminal history", () => {
  const now = Date.parse("2026-12-05T12:00:00Z");
  const at = (minutes) => new Date(now - minutes * 60_000).toISOString();
  const workers = [
    { name: "active-old", state: "working", updated_at: at(2) },
    { name: "active-new", state: "working", updated_at: at(1) },
    { name: "idle", state: "waiting", updated_at: at(3) },
    { name: "done-1", state: "waiting", run_state: "finished", finished_at: at(5) },
    { name: "done-2", state: "stopped", run_state: "failed", finished_at: at(10) },
    { name: "done-3", state: "waiting", run_state: "finished", finished_at: at(30) },
    { name: "done-4", state: "waiting", run_state: "finished", finished_at: at(40) },
    { name: "done-5", state: "waiting", run_state: "finished", finished_at: at(120) },
    { name: "done-6", state: "waiting", run_state: "finished", finished_at: at(180) },
  ];
  const sections = partitionOverviewWorkers(workers, now);
  assert.deepEqual(sections.active.map(worker => worker.name), ["active-new", "active-old"]);
  assert.deepEqual(sections.waiting.map(worker => worker.name), ["idle"]);
  assert.deepEqual(sections.recent.map(worker => worker.name), ["done-1", "done-2", "done-3", "done-4"]);
  assert.deepEqual(sections.historical.map(worker => worker.name), ["done-5", "done-6"]);
});

test("historical alerts collapse together and active alerts dismiss by stable key", () => {
  const active = { kind: "error", agent: "worker", run_id: "a".repeat(32), text: "Active failure", historical: false };
  const historical = { kind: "error", agent: "old", run_id: "b".repeat(32), text: "Old failure", historical: true };
  const dismissed = new Set([systemAttentionKey(active)]);
  const split = splitSystemAttention([active, historical], dismissed);
  assert.deepEqual(split.active, []);
  assert.deepEqual(split.historical, [historical]);
  assert.equal(clampAttentionText("x".repeat(200), 80).truncated, true);
});

test("Overview rendering wires history, status, alerts, and worktree actions", () => {
  const source = readFileSync(new URL("../mcp_app/swarm-ui.js", import.meta.url), "utf8");
  const css = readFileSync(new URL("../mcp_app/swarm.css", import.meta.url), "utf8");
  assert.match(source, /isImplicitFinishedWorker\(worker\)/);
  assert.match(source, /partitionOverviewWorkers\(group\.workers\)/);
  assert.match(source, /sw-overview-history/);
  assert.match(source, /splitSystemAttention\(overview\.system_attention/);
  assert.match(source, /diff\.dataset\.worktreeAction = "diff"/);
  assert.match(source, /apply\.dataset\.worktreeAction = "apply"/);
  assert.match(css, /\.swarm-dot\[data-state="finished"\][^{]*\{[^}]*var\(--ok\)/s);
  assert.match(css, /\.swarm-dot\[data-state="failed"\][^{]*\{[^}]*var\(--err\)/s);
  assert.equal(worktreeActionPath("a".repeat(32), "diff"), `./api/runs/${"a".repeat(32)}/worktree-diff`);
  assert.equal(worktreeActionPath("a".repeat(32), "apply"), `./api/runs/${"a".repeat(32)}/worktree-apply`);
  assert.equal(worktreeActionPath("bad", "diff"), "");
  assert.equal(boundedDiffPreview("x".repeat(100), 40).truncated, true);
});
