import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildNarratorSrcdoc, frameDataUrl } from "../mcp_app/narrator-bootstrap.js";
import {
  BOARD_WINDOW, boardGroup, historyQuery, memberGroups, normalizeMessage, selectBoardRows,
  snapshotQuery, unreadBoundary,
} from "../mcp_app/swarm-view-state.js";
import { graphSnapshot, hiveCells, isHiveWorker, replayDelay } from "../mcp_app/swarm-visuals.js";
import { channelTabs, swarmBoard } from "../mcp_app/swarm/swarm-board.js";
import { hiveThreads } from "../mcp_app/swarm/swarm-graph.js";
import { narratorCopyOnly, narratorFeedbackPrefix, narratorStatus, swarmNarrator } from "../mcp_app/swarm/swarm-narrator.js";
import { overviewProgress } from "../mcp_app/swarm/swarm-overview.js";
import { memberMatches, rosterSignals } from "../mcp_app/swarm/swarm-roster.js";
import { groupWorkersByThreads } from "../mcp_app/swarm-ui.js";

const readSource = (file) => readFileSync(new URL(`../mcp_app/${file}`, import.meta.url), "utf8");
const template = readSource("index.html");

function message(seq, props = {}) {
  return normalizeMessage({ seq, agent: "editor", channel: "main", time: "2026-11-26T18:00:00Z", text: "Status", ...props });
}

function boardFixture() {
  const elements = new Map();
  const posts = Array.from({ length: 801 }, (_, index) => message(index * 2 + 1,
    index === 8 ? { text: "first release", agent: "reviewer", channel: "qa" } : {}));
  const calls = [];
  const ctx = {
    active: true, subtab: "board", selectionVersion: 0, selectedSwarmId: "demo", channel: "*", boardRevision: 0,
    boardBySeq: new Map([[posts.at(-1).seq, posts.at(-1)]]), historyLowerBound: posts.at(-1).seq,
    cursor: { rosterKey: "r", timelineKey: "timeline" }, historyCursor: { offset: 800, hasMore: true },
    $(id) {
      if (!elements.has(id)) elements.set(id, { value: "" });
      return elements.get(id);
    },
    renderBoard() {},
    async read(operation, query) {
      calls.push([operation, query]);
      const end = query.before;
      const offset = query.fromSeq ? 0 : Math.max(0, end - query.limit);
      return { offset, hasMore: offset > 0, messages: posts.slice(offset, end), rosterKey: "r" };
    },
  };
  return { ctx, board: swarmBoard(ctx), calls };
}

test("Board fills one window normally, then searches all history through a shared sparse cursor", async () => {
  const { board, ctx, calls } = boardFixture();
  await board.fillBoardWindow();
  assert.equal(ctx.boardBySeq.size, 201);
  ctx.$("swarm-search").value = "RELEASE";
  await Promise.all([board.fillBoardWindow(), board.fillBoardWindow()]);
  assert.deepEqual(calls.map(([op, query]) => [op, query.before, query.beforeSeq, query.timelineKey]),
    [800, 600, 400, 200].map(offset => ["messages", offset, 2 * offset + 1, "timeline"]));
  assert.equal(ctx.historyCursor.hasMore, false);
  assert.deepEqual(board.filterBoard([...ctx.boardBySeq.values()]).map(post => post.seq), [17]);
});

test("Board filters alone trigger full history, and sender toggles compose and reset", async () => {
  for (const filter of ["swarm-from", "swarm-mentioned", "channel", "hide"]) {
    const { board, ctx } = boardFixture();
    if (filter === "channel") ctx.channel = "qa";
    else if (filter === "hide") board.toggleAgent("editor");
    else ctx.$(filter).value = filter === "swarm-from" ? "reviewer" : "@reviewer";
    await board.fillBoardWindow();
    assert.equal(ctx.boardBySeq.size, 801, filter);
  }
  const { board, ctx } = boardFixture();
  const rows = [message(1), message(2, { agent: "qa", via_channel: ["editor"] }), message(3, { agent: "lead", all: true })];
  board.toggleAgent("editor");
  board.toggleAgent("qa");
  assert.deepEqual(board.filterBoard(rows), [rows[2]]);
  board.toggleAgent("qa");
  assert.deepEqual(board.filterBoard(rows), rows.slice(1));
  board.clearBoardFilters();
  assert.deepEqual(board.filterBoard(rows), rows);
  ctx.$("swarm-mentioned").value = "@editor";
  assert.deepEqual(board.filterBoard(rows), rows.slice(1));
});

test("Board queues a citation during paging and advances its contiguous history anchor", async () => {
  const { board, ctx, calls } = boardFixture();
  await Promise.all([board.loadHistory(), board.loadHistory(17)]);
  assert.deepEqual(calls.map(([, query]) => [query.before, query.fromSeq]), [[800, undefined], [600, 17]]);
  assert.equal(ctx.historyCursor.offset, 0);
  assert.equal(ctx.historyLowerBound, 1);
  assert.equal(ctx.boardBySeq.size, 801);
});

test("Channel tabs preserve metadata, label partial counts, and prevent replies leaking out of archived channels", async () => {
  const channels = [{ name: "qa", topic: "Check release", created_by: "editor" }, { name: "old", archived: true }];
  const posts = [message(1, { channel: "" }), message(2, { channel: "old" })];
  const tabs = channelTabs(channels, posts, { hasMore: true, known: 8 });
  assert.deepEqual(tabs.map(tab => [tab.name, tab.count]), [["*", 8], ["main", 1], ["qa", 0], ["old", 1]]);
  assert.ok(tabs[2].incomplete);
  assert.deepEqual([tabs[2].topic, tabs[2].created_by], ["Check release", "editor"]);
  assert.equal(channelTabs(channels, posts, { hasMore: true, channelCounts: { qa: 6 } })[2].count, 6);
  assert.equal(channelTabs(channels, posts)[3].incomplete, false);
  const { board, ctx } = boardFixture();
  ctx.registry = () => channels;
  ctx.boardReadOnly = () => false;
  ctx.$("swarm-target").value = "main";
  board.startReplyTo(posts[1]);
  assert.equal(ctx.replyTo, undefined);
  ctx.channel = "old";
  ctx.$("swarm-composer-input").value = "not for main";
  await board.submitPost();
  assert.equal(ctx.posting, undefined);
});

test("Board retries a stale snapshot once and stops paging when the last filter clears", async () => {
  const { board, ctx, calls } = boardFixture();
  const read = ctx.read;
  let refreshes = 0;
  ctx.refresh = async options => {
    assert.equal(options.forceBoard, true);
    refreshes++;
    ctx.historyCursor = { ...ctx.historyCursor };
  };
  ctx.$("swarm-search").value = "release";
  ctx.read = async (...args) => {
    if (!refreshes) return { stale: true };
    board.clearBoardFilters();
    return read(...args);
  };
  await board.fillBoardWindow();
  assert.equal(refreshes, 1);
  assert.equal(calls.length, 1);
  assert.equal(ctx.historyCursor.offset, 600);
});

test("Board stops on non-progress, retries manually, and rejects late pages after switching swarms", async () => {
  const { board, ctx } = boardFixture();
  const read = ctx.read;
  let calls = 0;
  ctx.read = async () => { calls++; return { offset: 800, hasMore: true, messages: [message(4)] }; };
  await board.fillBoardWindow();
  await board.fillBoardWindow();
  assert.equal(calls, 1);
  assert.ok(ctx.historyCursor.failed);
  assert.equal(ctx.boardBySeq.size, 1);
  ctx.read = read;
  await board.loadHistory();
  assert.equal(ctx.historyCursor.offset, 600);
  const late = board.loadHistory();
  ctx.selectionVersion++;
  await late;
  assert.equal(ctx.historyCursor.offset, 600);
  assert.equal(ctx.boardBySeq.size, 201);
});

test("Overview prefers canonical run completion and counts narrator tasks independently", () => {
  const roster = [{ name: "coordinator", role: "coordinator" }, { name: "retired", killed: true },
    { name: "done", run_state: "finished" }, { name: "busy", state: "working", is_done: false },
    { name: "failed", run_state: "failed" }];
  const done = new Set(["busy", "failed"]);
  const progress = overviewProgress(roster, done);
  assert.deepEqual([...done], ["done"]);
  assert.deepEqual([progress.completed, progress.total, progress.active.map(worker => worker.name)], [1, 3, ["busy"]]);
  const tasks = overviewProgress(roster, done, { workstreams: [{ id: "build", state: "done" }, { id: "ship", state: "active" }] });
  assert.deepEqual([tasks.completed, tasks.total], [1, 2]);
});

test("Narrator uses the newest cursor, suppresses stale while working, and restricts feedback to known cards", () => {
  const now = Date.UTC(2026, 11, 1);
  const json = { as_of_seq: 11, workstreams: [{ id: "review" }] };
  const overview = { narrator: { name: "narrator", last_read_seq: 9, transcriptMtime: now - 60001 },
    head: 12, view: { json }, narratorState: "working" };
  assert.equal(narratorStatus(overview, now).stale, false);
  overview.narratorState = "waiting";
  const status = narratorStatus(overview, now);
  assert.deepEqual([status.read, status.lag, status.stale], [11, 1, true]);
  overview.narrator.last_read_seq = 12;
  assert.equal(narratorStatus(overview, now).stale, false);
  overview.narratorState = "paused";
  assert.equal(narratorStatus(overview, now).reason, "error");
  overview.narrator.reason = "quota";
  assert.equal(narratorStatus(overview, now).reason, "quota");
  assert.equal(narratorFeedbackPrefix(json, "review"), "user feedback on card review: ");
  assert.equal(narratorFeedbackPrefix(json, "missing"), "");
});

test("Native and ambiguous hybrid narrator feedback copies a prefix without submitting a post", () => {
  const copied = [];
  const ctx = { overview: { source: "native" }, narratorLastGood: { attention: [{ id: "launch" }] },
    copy: prefix => copied.push(prefix) };
  const narrator = swarmNarrator(ctx);
  narrator.requestFeedback("missing");
  narrator.requestFeedback("launch");
  ctx.overview.source = "hybrid";
  narrator.requestFeedback("launch");
  assert.deepEqual(copied, Array(2).fill("user feedback on card launch: "));
  assert.equal(narratorCopyOnly({ source: "hybrid", narrator: { origin: "gempt" } }), false);
});

test("Roster distinguishes human attention, issues and waiting targets in search", () => {
  const roster = [{ name: "coordinator", state: "waiting", replied: true, replyAsk: "Choose a design" },
    { name: "build", state: "working" }, { name: "review", state: "waiting_reply", waiting_on: "build" },
    { name: "deploy", run_state: "failed" }, { name: "old", state: "killed", error: "old error" }];
  const signals = rosterSignals({ roster, system_attention: [{ agent: "build", kind: "stuck" }] });
  assert.deepEqual([...signals.values()].map(item => item.state), ["needs_you", "stuck", "waiting_on", "error"]);
  assert.ok(memberMatches(roster[2], "@BUILD", signals.get("review")));
  assert.ok(!memberMatches(roster[2], "unrelated", signals.get("review")));
});

test("Hive assigns each bee to its first open thread, with status fallback and narrator owner resolution", () => {
  const roster = ["editor", "qa", "finished", "coordinator"].map(name => ({ name }));
  const overview = { roster, swarm: { threads: [{ id: "plan", tasks: ["editor"] }] }, view: { json: {
    threads: ["closed", "first", "also"].map(id => ({ id, title: id, workstreams: [id] })),
    workstreams: ["closed", "first", "also"].map(id => ({ id, owners: ["editor", "finished"], state: id === "closed" ? "done" : "active" })),
  } } };
  const states = { editor: { st: "working" }, qa: { st: "idle" }, finished: { st: "done" }, coordinator: { st: "working" } };
  const cells = hiveCells(hiveThreads(overview), states);
  assert.deepEqual(cells.filter(cell => cell.bees.length).map(cell => [cell.id, cell.bees]),
    [["thread:first", ["editor"]], ["resting", ["qa"]], ["done", ["finished"]]]);
  assert.equal(hiveThreads({ ...overview, view: null })[0].id, "thread:plan");
  assert.equal(hiveThreads({ ...overview, roster: [{ name: "qa" }] })[0].id, "thread:plan");
  assert.equal(isHiveWorker({ name: "monitor-2" }), false);
  assert.equal(isHiveWorker({ name: "narrator-3" }), false);
  assert.equal(isHiveWorker({ name: "frontend", role: "lead" }), true);
});

test("Swarm markup exposes five linked tabs without a compact branch", () => {
  const panel = template.slice(template.indexOf('<main id="swarm-panel"'), template.indexOf("<!-- CONSOLE MARKUP -->"));
  const tabs = [...panel.matchAll(/id="swarm-subtab-([^"]+)"[^>]*aria-controls="([^"]+)"/g)];
  assert.deepEqual(tabs.map(([, name]) => name), ["overview", "board", "members", "graph", "raw"]);
  for (const [, name, id] of tabs) {
    assert.match(panel, new RegExp(`id="${id}"[^>]*role="tabpanel"[^>]*aria-labelledby="swarm-subtab-${name}"`));
  }
  assert.doesNotMatch(panel, /swarm-single/);
  assert.match(panel, /swarm-reel[\s\S]*swarm-frame-preview/);
});

test("Board groups adjacent posts only through the ten-minute boundary", () => {
  const previous = message(1);
  assert.equal(boardGroup(previous, message(2, { time: "2026-11-26T18:10:00Z" })), true);
  assert.equal(boardGroup(previous, message(2, { time: "2026-11-26T18:10:01Z" })), false);
  assert.equal(boardGroup(previous, message(2, { agent: "reviewer" })), false);
  assert.equal(boardGroup(previous, message(2, { channel: "review" })), false);
  assert.equal(boardGroup(previous, message(2, { control: { type: "archive" } })), false);
});

test("unread divider skips own, control and historically unseen messages", () => {
  const messages = [message(15), message(18, { agent: "me" }),
    message(19, { control: {} }), message(24), message(30)];
  assert.equal(unreadBoundary(messages, { name: "me", last_read_seq: 15 }, [24]), 30);
  assert.equal(unreadBoundary(messages, { name: "me", last_read_seq: 30 }, []), null);
});

test("tail cursor carries absolute counts and citation paging works with sparse sequences", () => {
  const cursor = { etag: "6", head: 1200, known: 337, offset: 137, rosterKey: "r", viewKey: "view" };
  assert.deepEqual(snapshotQuery({ swarmId: "s", scope: "session", cursor }),
    { swarm_id: "s", scope: "session", etag: "6", omitRaw: 1, tail: 1, since: 1200, known: 337, rosterKey: "r", viewKey: "view" });
  assert.deepEqual(historyQuery("s", cursor, 601, 17),
    { swarm_id: "s", before: 137, beforeSeq: 601, limit: BOARD_WINDOW, rosterKey: "r", fromSeq: 17 });
  const posts = Array.from({ length: 400 }, (_, i) => message(i * 3 + 2));
  assert.equal(selectBoardRows(posts, BOARD_WINDOW, null).length, 200);
  assert.equal(selectBoardRows(posts, BOARD_WINDOW, null)[0].seq, 602);
  assert.ok(selectBoardRows(posts, BOARD_WINDOW, 17).some(({ seq }) => seq === 17));
});

test("Members group runtime states and plan tasks retain their owners", () => {
  const members = [{ state: "waiting_reply", name: "verifier" }, { state: "killed", name: "old" },
    { state: "working", name: "coordinator", role: "coordinator" }, { state: "stopped", name: "editor" }];
  const groups = memberGroups(members);
  assert.deepEqual(groups.active.map(m => m.name), ["coordinator", "verifier"]);
  assert.deepEqual(groups.waiting.map(m => m.name), ["editor"]);
  assert.deepEqual(groups.killed.map(m => m.name), ["old"]);
  const work = groupWorkersByThreads([{ id: "review", tasks: ["verifier"] }], members);
  assert.deepEqual(work[0].workers.map(m => m.name), ["verifier"]);
});

test("Graph retains direct mentions, broadcasts and replay timing", () => {
  const overview = { swarm: { id: "demo" }, channels: [], roster: [
    { name: "editor", state: "waiting", role: "worker" }, { name: "verifier", state: "working", role: "worker" },
  ] };
  const graph = graphSnapshot(overview, [
    message(1, { text: "@verifier please check" }),
    message(5, { text: "@all updated", time: "2026-11-26T18:00:02Z" }),
  ]);
  assert.deepEqual(graph.members.map(member => member.name), ["coordinator", "editor", "verifier"]);
  assert.deepEqual(graph.messages[0].mentions, ["verifier"]);
  assert.equal(graph.messages[1].all, true);
  assert.ok(replayDelay(graph.messages, 1, false, 1) > replayDelay(graph.messages, 1, false, 2));
});

test("Narrator srcdoc isolates network and escapes script-closing data", () => {
  const srcdoc = buildNarratorSrcdoc("<p>Custom view</p>", { headline: "</script><script>alert(1)</script>" }, { head: 9 });
  assert.match(srcdoc, /connect-src 'none'; frame-src 'none'/);
  assert.match(srcdoc, /DATA_UPDATE/);
  assert.match(srcdoc, /FEEDBACK_INTENT/);
  assert.doesNotMatch(srcdoc, /<script>alert\(1\)<\/script>/);
  assert.match(srcdoc, /<p>Custom view<\/p>/);
});

test("frame data URLs accept scoped raster formats with an exact decoded size", () => {
  const data = { ok: true, mime: "image/png", size: 1, data_url: "data:image/png;base64,AA==" };
  assert.equal(frameDataUrl(data), data.data_url);
  assert.equal(frameDataUrl({ ...data, size: 2 }), null);
  assert.equal(frameDataUrl({ ...data, data_url: "https://example.com/image.png" }), null);
  assert.equal(frameDataUrl({ ...data, mime: "image/svg+xml" }), null);
});

test("bundle inputs include scoped styles and the inline narrator bootstrap", () => {
  const build = readSource("build.mjs");
  assert.match(build, /\[styles, swarmCss, hiveCss, consoleCss\]\.join/);
  assert.match(readSource("swarm.css"), /#swarm-panel\s*\{/);
  assert.match(readSource("hive.css"), /^#swarm-panel\s*\{/);
  assert.match(readSource("swarm-ui.js"), /from "\.\/narrator-bootstrap\.js"/);
  const bundleDir = process.env.GEMPT_TEST_BUILT_UI
    ? pathToFileURL(resolve(process.env.GEMPT_TEST_BUILT_UI) + "/")
    : new URL("../core/assets/http-ui/", import.meta.url);
  const html = readFileSync(new URL("index.html", bundleDir), "utf8");
  const css = readFileSync(new URL("styles.css", bundleDir), "utf8");
  const js = readFileSync(new URL("app.js", bundleDir), "utf8");
  for (const [, name] of template.matchAll(/id="swarm-subtab-([^"]+)"/g)) {
    const button = html.match(new RegExp(`<button\\b[^>]* id="swarm-subtab-${name}"[^>]*>`))?.[0];
    assert.ok(button, name);
    assert.equal(/\shidden(?=[\s>])/.test(button), name === "raw", name);
  }
  assert.doesNotMatch(html, /<meta\b[^>]*http-equiv\s*=\s*["']?Content-Security-Policy/i);
  assert.match(css, /#swarm-panel\s*\{\s*#swarm-hive-view/);
  assert.match(js, /FEEDBACK_INTENT/);
});
