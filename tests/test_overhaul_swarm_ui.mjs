import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { runDirectory, saveRun } from '../core/runs-io.mjs';
import { ensureSwarm, upsertWorker } from '../core/swarm-bus.mjs';
import { SWARM_OPERATIONS, runSwarmOperation } from '../core/swarm-service.mjs';
import { bindLanguage } from '../magpie_plugin/ui/i18n.js';

import {
  applyAutocompleteSelection,
  enhanceBoardMarkdownNode,
  findAutocompleteContext,
  matchAutocompleteItems,
} from '../mcp_app/swarm/board.js';
import {
  attentionActionSpec,
  workerVisualState,
} from '../mcp_app/swarm/overview.js';
import {
  detectFileCollisions,
  normalizeFilePath,
  pathMatchesPattern,
  renderCollisionBanner,
} from '../mcp_app/swarm/swarm-collisions.js';
import { shouldShowScopeSwitch } from '../mcp_app/swarm/swarm-header.js';
import {
  ACTIVE_POLL_MS,
  IDLE_BACKOFF_DELAYS,
  SSE_HEARTBEAT_ACTIVE_MS,
  computePollDelay,
  createSwarmPoller,
  defaultSwarmSseUrl,
  hasActiveSwarmWorkers,
} from '../mcp_app/swarm/swarm-poller.js';
import { normalizeModelCatalog } from '../mcp_app/swarm/swarm-roster.js';
import {
  buildWorktreeApplyPayload,
  extractConflictFiles,
  formatInlineSteerComment,
  parseUnifiedFileDiffs,
  worktreeActionPath,
} from '../mcp_app/swarm/worktree.js';

function createFakeDocument() {
  class FakeNode {
    constructor(nodeType, tagName = '') {
      this.nodeType = nodeType;
      this.tagName = tagName.toUpperCase();
      this.childNodes = [];
      this.parentNode = null;
      this.attributes = new Map();
      this.dataset = {};
      this.className = '';
      this.listeners = new Map();
      this._text = '';
    }
    get data() { return this._text; }
    set data(v) { this._text = String(v); }
    get textContent() {
      if (this.nodeType === 3) return this._text;
      if (this.childNodes.length) return this.childNodes.map((c) => c.textContent).join('');
      return this._text;
    }
    set textContent(v) {
      this._text = String(v);
      this.childNodes = [];
    }
    append(...items) {
      for (const item of items) {
        const child = typeof item === 'string' ? doc.createTextNode(item) : item;
        this.appendChild(child);
      }
    }
    appendChild(child) {
      if (child.nodeType === 11) {
        for (const grand of [...child.childNodes]) this.appendChild(grand);
        child.childNodes = [];
        return child;
      }
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    replaceChild(replacement, target) {
      const idx = this.childNodes.indexOf(target);
      if (idx === -1) return target;
      const inserted = replacement.nodeType === 11 ? [...replacement.childNodes] : [replacement];
      for (const item of inserted) item.parentNode = this;
      this.childNodes.splice(idx, 1, ...inserted);
      target.parentNode = null;
      return target;
    }
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    addEventListener(type, fn) {
      const list = this.listeners.get(type) || [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    click() {
      this.onclick?.({ stopPropagation() {}, preventDefault() {} });
      for (const fn of this.listeners.get('click') || []) fn({ stopPropagation() {}, preventDefault() {} });
    }
  }
  const doc = {
    createElement(tag) { return new FakeNode(1, tag); },
    createTextNode(text) {
      const n = new FakeNode(3);
      n.data = text;
      return n;
    },
    createDocumentFragment() { return new FakeNode(11); },
  };
  return doc;
}

test('swarm-collisions normalizes paths and detects exact, glob, and worktree overlaps', () => {
  assert.equal(normalizeFilePath('M  ./mcp_app\\swarm\\board.js'), 'mcp_app/swarm/board.js');
  assert.equal(normalizeFilePath('R  old.js -> src/new.js'), 'src/new.js');
  assert.equal(normalizeFilePath('../escape.js'), '');
  assert.equal(pathMatchesPattern('mcp_app/swarm/board.js', 'mcp_app/swarm/*'), true);
  assert.equal(pathMatchesPattern('mcp_app/swarm/nested/a.js', 'mcp_app/swarm/**'), true);

  const roster = [
    {
      name: 'coordinator', role: 'coordinator', state: 'working',
      owned_paths: ['mcp_app/swarm/board.js'],
    },
    {
      name: 'author-a', role: 'worker', state: 'working', run_id: 'a'.repeat(32),
      owned_paths: ['mcp_app/swarm/*'],
      touched_files: ['mcp_app/swarm/board.js'],
    },
    {
      name: 'author-b', role: 'worker', state: 'working', run_id: 'b'.repeat(32),
      touched_files: ['mcp_app/swarm/board.js', 'mcp_app/swarm/overview.js'],
    },
    {
      name: 'author-c', role: 'worker', state: 'waiting', run_id: 'c'.repeat(32),
      owned_paths: ['core/api.mjs'],
    },
    {
      name: 'dead-worker', role: 'worker', state: 'killed',
      touched_files: ['core/api.mjs'],
    },
  ];
  const worktreeStates = new Map([
    ['b'.repeat(32), { diff: { files: ['core/api.mjs'] } }],
  ]);

  const collisions = detectFileCollisions(roster, worktreeStates);
  const byPath = new Map(collisions.map((c) => [c.path, c]));

  // Concrete overlap between two active workers -> high severity, coordinator excluded.
  const boardCol = byPath.get('mcp_app/swarm/board.js');
  assert.ok(boardCol);
  assert.equal(boardCol.severity, 'high');
  assert.deepEqual(boardCol.workers.map((w) => w.name), ['author-a', 'author-b']);

  // Glob owned_paths of author-a overlaps concrete touched file of author-b.
  const overviewCol = byPath.get('mcp_app/swarm/overview.js');
  assert.ok(overviewCol);
  assert.equal(overviewCol.severity, 'high');
  assert.deepEqual(overviewCol.workers.map((w) => w.name), ['author-a', 'author-b']);

  // Worktree diff of author-b overlaps owned_paths of idle author-c (killed worker ignored).
  const apiCol = byPath.get('core/api.mjs');
  assert.ok(apiCol);
  assert.equal(apiCol.severity, 'warn');
  assert.deepEqual(apiCol.workers.map((w) => w.name), ['author-b', 'author-c']);

  // High severity collisions are sorted ahead of warn.
  assert.equal(collisions[0].severity, 'high');
});

test('renderCollisionBanner renders DOM alert card without innerHTML and invokes worker callback', () => {
  const prevDoc = globalThis.document;
  globalThis.document = createFakeDocument();
  try {
    assert.equal(renderCollisionBanner([]), null);
    const clicked = [];
    const card = renderCollisionBanner([
      {
        path: 'mcp_app/swarm/board.js',
        severity: 'high',
        activeCount: 2,
        workers: [
          { name: 'author-a', state: 'working', active: true, source: 'touched' },
          { name: 'author-b', state: 'working', active: true, source: 'worktree' },
        ],
      },
    ], { onSelectWorker: (w) => clicked.push(w.name) });

    assert.ok(card);
    assert.equal(card.getAttribute('role'), 'alert');
    assert.equal(card.dataset.severity, 'high');
    assert.match(card.textContent, /mcp_app\/swarm\/board\.js/);
    assert.match(card.textContent, /@author-a/);
    assert.match(card.textContent, /@author-b/);

    // Click first worker pill button
    const ul = card.childNodes[1];
    const workersWrap = ul.childNodes[0].childNodes[1];
    workersWrap.childNodes[0].click();
    assert.deepEqual(clicked, ['author-a']);
  } finally {
    globalThis.document = prevDoc;
  }
});

test('swarm-poller backs off and stops perpetual 1.5s polling when all workers are idle/stopped/killed', () => {
  const activeOverview = { counts: { active: 1, working: 1 }, roster: [{ name: 'w1', state: 'working' }] };
  const idleOverview = { counts: { active: 0, waiting: 1, stopped: 1, killed: 1 }, roster: [
    { name: 'w1', state: 'waiting' }, { name: 'w2', state: 'stopped' }, { name: 'w3', state: 'killed' },
  ] };
  const approvalOverview = { counts: { active: 0 }, roster: [{ name: 'w1', state: 'waiting_approval' }] };

  assert.equal(hasActiveSwarmWorkers(activeOverview), true);
  assert.equal(hasActiveSwarmWorkers(approvalOverview), true);
  assert.equal(hasActiveSwarmWorkers(idleOverview), false);

  // Active without SSE -> 1500ms; active with SSE -> 15000ms heartbeat.
  assert.equal(computePollDelay({ overview: activeOverview, sseConnected: false, idleStreak: 0 }), ACTIVE_POLL_MS);
  assert.equal(computePollDelay({ overview: activeOverview, sseConnected: true, idleStreak: 0 }), SSE_HEARTBEAT_ACTIVE_MS);

  // Idle without SSE backs off then stops (null).
  assert.equal(computePollDelay({ overview: idleOverview, sseConnected: false, idleStreak: 0 }), IDLE_BACKOFF_DELAYS[0]);
  assert.equal(computePollDelay({ overview: idleOverview, sseConnected: false, idleStreak: 1 }), IDLE_BACKOFF_DELAYS[1]);
  assert.equal(computePollDelay({ overview: idleOverview, sseConnected: false, idleStreak: 2 }), IDLE_BACKOFF_DELAYS[2]);
  assert.equal(computePollDelay({ overview: idleOverview, sseConnected: false, idleStreak: 3 }), null);

  // Idle with SSE connected -> zero polling timer.
  assert.equal(computePollDelay({ overview: idleOverview, sseConnected: true, idleStreak: 0 }), null);

  // Hidden tab -> zero polling timer.
  assert.equal(computePollDelay({ overview: activeOverview, sseConnected: false, hidden: true }), null);
});

test('createSwarmPoller subscribes to /api/swarm/events SSE, falls back cleanly on error, and refreshes on focus', () => {
  const timers = new Map();
  let nextTimerId = 1;
  const fakeSetTimeout = (fn, ms) => {
    const id = nextTimerId++;
    timers.set(id, { fn, ms });
    return id;
  };
  const fakeClearTimeout = (id) => { timers.delete(id); };

  const createdSources = [];
  class FakeEventSource {
    constructor(url) {
      this.url = url;
      this.closed = false;
      this.handlers = new Map();
      createdSources.push(this);
    }
    addEventListener(type, fn) {
      const list = this.handlers.get(type) || [];
      list.push(fn);
      this.handlers.set(type, list);
    }
    emit(type, payload = {}) {
      for (const fn of this.handlers.get(type) || []) fn(payload);
    }
    close() { this.closed = true; }
  }

  let active = true;
  let hidden = false;
  let overview = { counts: { active: 0 }, roster: [{ name: 'w1', state: 'waiting' }] };
  let refreshCount = 0;

  const poller = createSwarmPoller({
    getActive: () => active,
    getHidden: () => hidden,
    getOverview: () => overview,
    getSwarmId: () => 'sw-1',
    getScope: () => 'all',
    getApiKey: () => 'secret-gempt-key',
    canUseSse: () => true,
    eventSourceFactory: (url) => new FakeEventSource(url),
    refresh: () => { refreshCount++; },
    setTimeoutFn: fakeSetTimeout,
    clearTimeoutFn: fakeClearTimeout,
    debounceMs: 50,
  });

  assert.equal(defaultSwarmSseUrl({ swarmId: 'sw-1', scope: 'all', apiKey: 'tok-9' }), './api/swarm/events?swarm_id=sw-1&scope=all&key=tok-9');
  assert.equal(defaultSwarmSseUrl({ swarmId: 'sw-1', scope: 'all', apiKey: '' }), './api/swarm/events?swarm_id=sw-1&scope=all');

  poller.start();
  assert.equal(createdSources.length, 1);
  assert.equal(createdSources[0].url, './api/swarm/events?swarm_id=sw-1&scope=all&key=secret-gempt-key');

  // SSE opens -> idle swarm drops fallback poll timer.
  createdSources[0].emit('open');
  assert.equal(poller.getState().sseConnected, true);
  assert.equal(poller.getState().hasTimer, false);

  // Incoming `event: swarm` schedules debounced silent refresh.
  createdSources[0].emit('swarm');
  assert.equal(refreshCount, 0);
  const [[debounceId, debounceEntry]] = [...timers.entries()];
  assert.equal(debounceEntry.ms, 50);
  timers.delete(debounceId);
  debounceEntry.fn();
  assert.equal(refreshCount, 1);

  // SSE error closes socket and falls back to polling.
  createdSources[0].emit('error');
  assert.equal(createdSources[0].closed, true);
  assert.equal(poller.getState().sseConnected, false);
  assert.equal(poller.getState().hasTimer, true);

  // After 3 idle refreshes without changes, polling stops cleanly.
  poller.onRefreshComplete({ changed: false });
  poller.onRefreshComplete({ changed: false });
  const stoppedDelay = poller.onRefreshComplete({ changed: false });
  assert.equal(stoppedDelay, null);
  assert.equal(poller.getState().hasTimer, false);

  // Focus wakes poller, refreshes immediately, and reconnects SSE.
  poller.onFocus();
  assert.equal(refreshCount, 2);
  assert.equal(createdSources.length, 2);

  // Dispose closes active SSE and clears timers.
  poller.dispose();
  assert.equal(createdSources[1].closed, true);
  assert.equal(timers.size, 0);
});

test('worktree helpers parse per-file unified diffs, build selective apply payloads, and parse 409 conflicts', () => {
  assert.equal(worktreeActionPath('a'.repeat(32), 'discard'), `./api/runs/${'a'.repeat(32)}/worktree-discard`);

  const rawDiff = [
    'diff --git a/src/a.js b/src/a.js',
    'index 111..222 100644',
    '--- a/src/a.js',
    '+++ b/src/a.js',
    '@@ -1,2 +1,3 @@',
    ' const x = 1;',
    '-const y = 2;',
    '+const y = 3;',
    '+const z = 4;',
    'diff --git a/src/new.js b/src/new.js',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/src/new.js',
    '@@ -0,0 +1 @@',
    '+export const ok = true;',
  ].join('\n');

  const files = parseUnifiedFileDiffs({ diff: rawDiff, untracked_files: ['notes.txt'] });
  assert.equal(files.length, 3);
  assert.equal(files[0].path, 'src/a.js');
  assert.equal(files[0].status, 'modified');
  assert.equal(files[0].added, 2);
  assert.equal(files[0].removed, 1);
  assert.ok(files[0].lines.some((l) => l.type === 'hunk' && l.text.startsWith('@@')));
  assert.ok(files[0].lines.some((l) => l.type === 'add' && l.text === '+const z = 4;'));
  assert.ok(files[0].lines.some((l) => l.type === 'remove' && l.text === '-const y = 2;'));
  assert.equal(files[1].path, 'src/new.js');
  assert.equal(files[1].status, 'added');
  assert.equal(files[2].path, 'notes.txt');
  assert.equal(files[2].status, 'untracked');

  // Selective apply omits `files` when all files are selected, includes `files` when subset is selected.
  const fullPayload = buildWorktreeApplyPayload({
    worktreePath: '/tmp/wt-1',
    selectedFiles: ['src/a.js', 'src/new.js'],
    allFiles: ['src/a.js', 'src/new.js'],
    threeWay: true,
    exportBranch: 'feat/wt-1',
  });
  assert.deepEqual(fullPayload, { worktree_path: '/tmp/wt-1', threeWay: true, exportBranch: 'feat/wt-1' });

  const selectivePayload = buildWorktreeApplyPayload({
    worktreePath: '/tmp/wt-1',
    check: true,
    selectedFiles: ['src/a.js'],
    allFiles: ['src/a.js', 'src/new.js'],
  });
  assert.deepEqual(selectivePayload, { worktree_path: '/tmp/wt-1', check: true, files: ['src/a.js'] });

  // 409 conflict extraction from structured data and fallback message.
  const structuredConflict = extractConflictFiles({
    status: 409,
    message: 'Target workspace has conflicting uncommitted changes',
    data: { code: 'target_dirty', conflicting_files: ['src/a.js', 'src/b.js'] },
  });
  assert.equal(structuredConflict.isConflict, true);
  assert.deepEqual(structuredConflict.conflictingFiles, ['src/a.js', 'src/b.js']);

  const parsedConflict = extractConflictFiles({
    status: 409,
    message: 'Target workspace has conflicting uncommitted changes in: foo.js, bar.js. Commit or stash.',
  });
  assert.deepEqual(parsedConflict.conflictingFiles, ['foo.js', 'bar.js']);

  assert.equal(
    formatInlineSteerComment({ workerName: 'author-a', filePath: 'src/a.js', comment: 'Fix null check' }),
    '@author-a [review] `src/a.js`: Fix null check',
  );
});

test('board autocomplete matches @mentions and #seq references and applies selection cleanly', () => {
  assert.equal(findAutocompleteContext('email foo@bar', 13), null);
  assert.deepEqual(findAutocompleteContext('ping @au', 8), { trigger: '@', query: 'au', start: 5, end: 8 });
  assert.deepEqual(findAutocompleteContext('see #12', 7), { trigger: '#', query: '12', start: 4, end: 7 });

  const roster = [
    { name: 'author-a', role: 'author', state: 'working' },
    { name: 'audit-bot', role: 'verifier', state: 'waiting' },
    { name: 'author-dead', role: 'author', state: 'killed' },
  ];
  const channels = [
    { name: 'main', archived: false },
    { name: 'audit', topic: 'review', archived: false },
    { name: 'old', archived: true },
  ];
  const messages = [
    { seq: 5, from_agent: 'coordinator', text: 'Plan' },
    { seq: 12, from_agent: 'author-a', text: 'Implemented board' },
    { seq: 120, from_agent: 'verifier', text: 'Checked #12' },
  ];

  const atItems = matchAutocompleteItems(findAutocompleteContext('ping @au', 8), { roster, channels, messages });
  assert.deepEqual(atItems.map((i) => i.value), ['audit-bot', 'author-a', '#audit']);

  const seqItems = matchAutocompleteItems(findAutocompleteContext('see #12', 7), { roster, channels, messages });
  assert.deepEqual(seqItems.map((i) => i.value), ['120', '12']);

  const applied = applyAutocompleteSelection('ping @au please', findAutocompleteContext('ping @au please', 8), atItems[1]);
  assert.deepEqual(applied, { value: 'ping @author-a please', caret: 14 });

  const appliedEnd = applyAutocompleteSelection('see #12', findAutocompleteContext('see #12', 7), seqItems[1]);
  assert.deepEqual(appliedEnd, { value: 'see #12 ', caret: 8 });
});

test('enhanceBoardMarkdownNode preserves @mentions, #seq citations, and [done] while skipping code blocks', () => {
  const doc = createFakeDocument();
  const root = doc.createElement('div');
  const p = doc.createElement('p');
  p.append('Hey @verifier check #25 [done] now');
  const pre = doc.createElement('pre');
  const code = doc.createElement('code');
  code.append('@verifier #25 [done]');
  pre.append(code);
  root.append(p, pre);

  const jumped = [];
  const mentioned = [];
  enhanceBoardMarkdownNode(root, {
    documentRef: doc,
    msg: {},
    citation: (seq) => {
      const btn = doc.createElement('button');
      btn.className = 'sw-citation mono';
      btn.textContent = `#${seq}`;
      btn.onclick = () => jumped.push(seq);
      return btn;
    },
    onMentionClick: (token) => mentioned.push(token.value),
  });

  // Paragraph text node was split into interactive mention button, seq button, and [done] tag.
  const mentionBtn = p.childNodes.find((n) => n.className === 'swarm-mention mono');
  const citeBtn = p.childNodes.find((n) => n.className === 'sw-citation mono');
  const doneTag = p.childNodes.find((n) => n.className === 'swarm-done-tag mono');
  assert.ok(mentionBtn);
  assert.ok(citeBtn);
  assert.ok(doneTag);
  assert.equal(mentionBtn.textContent, '@verifier');
  assert.equal(citeBtn.textContent, '#25');
  assert.equal(doneTag.textContent, '[done]');

  mentionBtn.click();
  citeBtn.click();
  assert.deepEqual(mentioned, ['@verifier']);
  assert.deepEqual(jumped, [25]);

  // Code block stayed untouched as a single plain text node.
  assert.equal(code.childNodes.length, 1);
  assert.equal(code.childNodes[0].nodeType, 3);
  assert.equal(code.childNodes[0].data, '@verifier #25 [done]');
});

test('attentionActionSpec, scope visibility, and model catalog normalization behave cleanly', () => {
  assert.equal(workerVisualState({ run_state: 'waiting_approval' }), 'waiting_reply');

  const approvalActions = attentionActionSpec({ kind: 'waiting_approval', agent: 'author-a', run_id: 'a'.repeat(32) });
  assert.deepEqual(approvalActions.map((a) => a.id), ['approve', 'inspect', 'reply']);

  const geminiActions = attentionActionSpec({ kind: 'waiting_gemini', agent: 'author-a', run_id: 'a'.repeat(32) });
  assert.deepEqual(geminiActions.map((a) => a.id), ['reply', 'inspect']);

  const stuckActions = attentionActionSpec({ kind: 'stuck', agent: 'author-a', run_id: 'a'.repeat(32) });
  assert.deepEqual(stuckActions.map((a) => a.id), ['inspect', 'wake', 'reply']);

  // Read-only mode hides write actions (approve/wake/reply) while keeping inspect.
  const roActions = attentionActionSpec({ kind: 'waiting_approval', agent: 'author-a', run_id: 'a'.repeat(32) }, null, { boardReadOnly: true });
  assert.deepEqual(roActions.map((a) => a.id), ['inspect']);

  // Scope switch hidden in standalone HTTP UI without conversationId.
  assert.equal(shouldShowScopeSwitch({ isSidecar: false, conversationId: null }), false);
  assert.equal(shouldShowScopeSwitch({ isSidecar: false, conversationId: '' }), false);
  assert.equal(shouldShowScopeSwitch({ isSidecar: true, conversationId: null }), true);
  assert.equal(shouldShowScopeSwitch({ isSidecar: false, conversationId: 'conv-123' }), true);

  // Model catalog normalization handles all API shapes.
  assert.deepEqual(normalizeModelCatalog({ models: ['gpt-5.4', 'claude-sonnet', 'gpt-5.4'] }), ['gpt-5.4', 'claude-sonnet']);
  assert.deepEqual(normalizeModelCatalog({ data: [{ id: 'o3' }, { id: 'gemini-2.5-pro' }] }), ['o3', 'gemini-2.5-pro']);
  assert.deepEqual(normalizeModelCatalog({ magpie: { models: ['m1'] } }), ['m1']);
});

test('swarm.css consolidates #swarm-panel, removes dead .sw-thread-task, and eliminates hover layout shift', () => {
  const css = readFileSync(new URL('../mcp_app/swarm.css', import.meta.url), 'utf8');
  const panelBlocks = css.match(/^#swarm-panel\s*\{/gm) || [];
  assert.equal(panelBlocks.length, 1, 'Expected a single consolidated #swarm-panel block');
  assert.doesNotMatch(css, /\.sw-thread-task\b/);
  assert.doesNotMatch(css, /\.swarm-msg-actions\s*\{\s*display:\s*none\s*;/);
  assert.match(css, /\.swarm-msg-actions\s*\{[^}]*position:\s*absolute[^}]*opacity:\s*0/s);

  const overviewSrc = readFileSync(new URL('../mcp_app/swarm/swarm-overview.js', import.meta.url), 'utf8');
  assert.match(overviewSrc, /decision:\s*"approve_once"/);
});

test('Wave 3 QA regressions: zero bare setError calls, backend-aligned roles, pluralization, narrow grid & task-list CSS', () => {
  // Defect 1: zero bare setError(...) calls in swarm-controller.js, line count <= 627
  const controllerSrc = readFileSync(new URL('../mcp_app/swarm/swarm-controller.js', import.meta.url), 'utf8');
  assert.doesNotMatch(controllerSrc, /(?<!\.)\bsetError\s*\(/, 'swarm-controller.js must not call bare setError(');
  assert.match(controllerSrc, /\bheader\.setError\s*\(/);
  assert.ok(controllerSrc.trimEnd().split('\n').length <= 627, `swarm-controller.js exceeds 627 lines`);

  // Defect 4: Add Worker role options match backend SWARM_OPERATIONS.add.properties.role.enum
  const rosterSrc = readFileSync(new URL('../mcp_app/swarm/swarm-roster.js', import.meta.url), 'utf8');
  const roleMatch = rosterSrc.match(/for\s*\(\s*const\s+role\s+of\s+\[([^\]]+)\]\s*\)/);
  assert.ok(roleMatch, 'Expected Add Worker role options array in swarm-roster.js');
  const uiRoles = [...roleMatch[1].matchAll(/["']([^"']+)["']/g)].map((m) => m[1]);
  const backendRoles = SWARM_OPERATIONS.add.properties.role.enum;
  assert.deepEqual([...uiRoles].sort(), [...backendRoles].sort());
  assert.ok(!uiRoles.includes('author') && !uiRoles.includes('reviewer'));

  // Defect 5 & 8: narrow Add Worker 1-col grid + min-width:0 + task-list list-style:none
  const swarmCss = readFileSync(new URL('../mcp_app/swarm.css', import.meta.url), 'utf8');
  assert.match(swarmCss, /\.sw-add-worker-grid\s+input[\s\S]*min-width:\s*0;\s*width:\s*100%;\s*box-sizing:\s*border-box;/);
  assert.match(swarmCss, /@media\s*\(max-width:\s*460px\)\s*\{[^}]*\.sw-add-worker-grid\s*\{\s*grid-template-columns:\s*minmax\(0,\s*1fr\);/);
  assert.match(swarmCss, /li:has\(>\s*input\[type="checkbox"\]\)[^}]*list-style:\s*none;/);

  // Defect 8: singular vs plural collision count in English
  const prevDoc = globalThis.document;
  const fakeDoc = createFakeDocument();
  fakeDoc.documentElement = { lang: 'zh' };
  fakeDoc.createTreeWalker = () => ({ nextNode: () => false });
  globalThis.document = fakeDoc;
  globalThis.NodeFilter = { SHOW_TEXT: 4 };
  const applyLang = bindLanguage({ querySelectorAll: () => [] });
  applyLang('en');
  try {
    const single = renderCollisionBanner([
      { path: 'src/a.js', severity: 'high', activeCount: 2, workers: [{ name: 'w1', state: 'working', active: true, source: 'owned' }, { name: 'w2', state: 'working', active: true, source: 'touched' }] },
    ]);
    assert.equal(single.childNodes[0].childNodes[1].textContent, '1 overlapping path');

    const multi = renderCollisionBanner([
      { path: 'src/a.js', severity: 'high', activeCount: 2, workers: [{ name: 'w1', state: 'working', active: true, source: 'owned' }, { name: 'w2', state: 'working', active: true, source: 'touched' }] },
      { path: 'src/b.js', severity: 'warn', activeCount: 1, workers: [{ name: 'w1', state: 'working', active: true, source: 'owned' }, { name: 'w3', state: 'waiting', active: false, source: 'touched' }] },
    ]);
    assert.equal(multi.childNodes[0].childNodes[1].textContent, '2 overlapping paths');
  } finally {
    applyLang('zh');
    globalThis.document = prevDoc;
  }
});

test('Wave 3 QA regression: swarm-service projects owned_paths & touched_files onto roster for automatic collision detection', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gempt-swarm-col-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessionsDir = join(root, 'sessions');
  const cwd = join(root, 'repo');
  mkdirSync(cwd, { recursive: true });
  const swarmId = 'swarm-collision-auto';
  const hostId = 'conv-collision-auto';

  await ensureSwarm({ swarmId, hostConversationId: hostId, cwd, title: 'Collision Auto Test', sessionsDir });

  const runA = 'a'.repeat(32);
  const runB = 'b'.repeat(32);
  const now = new Date().toISOString();
  saveRun(join(runDirectory(runA, sessionsDir), 'state.json'), {
    run_id: runA, title: 'Worker A', cwd, host_conversation_id: hostId,
    state: 'running', created_at: now, swarm_id: swarmId, swarm_agent: 'author-a',
    owned_paths: ['src/engine.mjs', 'src/core/*'],
    progress: { touched_files: ['src/engine.mjs'] },
  }, { sessionsDir });
  saveRun(join(runDirectory(runB, sessionsDir), 'state.json'), {
    run_id: runB, title: 'Worker B', cwd, host_conversation_id: hostId,
    state: 'running', created_at: now, swarm_id: swarmId, swarm_agent: 'author-b',
    owned_paths: ['src/ui.mjs'],
    result: { touched_files: ['src/engine.mjs', 'src/core/router.mjs'] },
  }, { sessionsDir });

  await upsertWorker(swarmId, { name: 'author-a', role: 'worker', run_id: runA, state: 'working', source_cwd: cwd }, { sessionsDir });
  await upsertWorker(swarmId, { name: 'author-b', role: 'worker', run_id: runB, state: 'working', source_cwd: cwd }, { sessionsDir });

  const snapshot = await runSwarmOperation('snapshot', { swarm_id: swarmId, scope: 'all' }, { sessionsDir, cwd, workspaceRoots: [cwd] });
  const memberA = snapshot.members.find((m) => m.name === 'author-a');
  const memberB = snapshot.members.find((m) => m.name === 'author-b');
  assert.deepEqual(memberA.owned_paths, ['src/engine.mjs', 'src/core/*']);
  assert.deepEqual(memberA.touched_files, ['src/engine.mjs']);
  assert.deepEqual(memberB.owned_paths, ['src/ui.mjs']);
  assert.deepEqual(memberB.touched_files, ['src/engine.mjs', 'src/core/router.mjs']);

  // detectFileCollisions triggers automatically from snapshot.members with NO worktreeStates loaded!
  const collisions = detectFileCollisions(snapshot.members);
  const paths = collisions.map((c) => c.path).sort();
  assert.deepEqual(paths, ['src/core/router.mjs', 'src/engine.mjs']);
  assert.equal(collisions.every((c) => c.severity === 'high'), true);
});
