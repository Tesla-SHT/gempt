import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';

import { createEventSubscriber, createHttpTransport } from '../magpie_plugin/ui/http.js';
import { resolveBuildDeps } from '../mcp_app/build.mjs';

async function loadBundledUiTestModules() {
  try {
    const [liveUi, markdown] = await Promise.all([
      import('../mcp_app/live-ui.js'),
      import('../mcp_app/markdown.js'),
    ]);
    return {
      patchStream: liveUi.patchStream,
      quoteActions: liveUi.quoteActions,
      sessionTurns: liveUi.sessionTurns,
      showIsolationWarning: liveUi.showIsolationWarning,
      renderMarkdown: markdown.renderMarkdown,
    };
  } catch (err) {
    if (err?.code !== 'ERR_MODULE_NOT_FOUND') throw err;
    const deps = await resolveBuildDeps();
    const outDir = mkdtempSync(join(tmpdir(), 'gempt-live-ui-test-'));
    try {
      const esbuildDir = deps.packageDirs?.esbuild || join(deps.nodeModulesDirs[0], 'esbuild');
      const esbuild = createRequire(join(esbuildDir, 'package.json'))(esbuildDir);
      const root = fileURLToPath(new URL('..', import.meta.url));
      const liveOut = join(outDir, 'live-ui.mjs');
      const mdOut = join(outDir, 'markdown.mjs');
      await esbuild.build({
        entryPoints: [join(root, 'mcp_app/live-ui.js')],
        outfile: liveOut,
        bundle: true,
        format: 'esm',
        platform: 'browser',
        nodePaths: deps.nodeModulesDirs,
      });
      await esbuild.build({
        entryPoints: [join(root, 'mcp_app/markdown.js')],
        outfile: mdOut,
        bundle: true,
        format: 'esm',
        platform: 'browser',
        nodePaths: deps.nodeModulesDirs,
      });
      const [liveUi, markdown] = await Promise.all([
        import(pathToFileURL(liveOut).href),
        import(pathToFileURL(mdOut).href),
      ]);
      return {
        patchStream: liveUi.patchStream,
        quoteActions: liveUi.quoteActions,
        sessionTurns: liveUi.sessionTurns,
        showIsolationWarning: liveUi.showIsolationWarning,
        renderMarkdown: markdown.renderMarkdown,
      };
    } finally {
      rmSync(outDir, { recursive: true, force: true });
      await deps.cleanup();
    }
  }
}

const { patchStream, quoteActions, sessionTurns, showIsolationWarning, renderMarkdown } = await loadBundledUiTestModules();
import {
  bindDeepLinkHashChange,
  buildLauncherFallbackCommand,
  buildLauncherMetadata,
  buildSidecarDeepLink,
  parseDeepLinkHash,
  resolveDeepLinkLocation,
  SIDECAR_URI,
  syncQueryDeepLinkToHash,
} from '../core/mcp-app.mjs';
import {
  autoResizeTextarea,
  enhanceComposerInput,
  isImeComposing,
  shouldSubmitComposerKey,
} from '../mcp_app/composer-input.js';
import {
  collectRunners,
  computeDetailPollDelay,
  computeListPollDelay,
  countStateFacets,
  filterLiveSessions,
  isRetryableRunState,
  isTerminalRunState,
  matchesLiveFilter,
  mountLiveFilters,
} from '../mcp_app/live-filters.js';
import { isEditableTarget, mountShortcuts, rankPaletteItems } from '../mcp_app/shortcuts.js';
import {
  buildApplyPayload,
  buildDiffPre,
  classifyDiffLine,
  createCheckpointPanel,
  createWorktreeDrawer,
  extractConflictInfo,
  formatInlineReviewSteer,
  normalizeWorktreeFiles,
  parseUnifiedDiff,
  renderLiveDiffStrip,
} from '../mcp_app/worktree-drawer.js';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));

// Minimal lightweight DOM mock for testing pure DOM builders & interactive controllers in Node.
function createFakeDom() {
  class FakeElement {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.children = [];
      this.parentNode = null;
      this.attributes = new Map();
      this.dataset = {};
      this.style = {};
      this.listeners = new Map();
      this._textContent = '';
      this.className = '';
      this.id = '';
      this.hidden = false;
      this.disabled = false;
      this.checked = false;
      this.value = '';
      this.open = false;
      this.type = '';
      this.title = '';
      this.placeholder = '';
      this.scrollHeight = 0;
      this.focused = false;
    }

    get textContent() {
      if (this.children.length) {
        return this._textContent + this.children.map((c) => c.textContent).join('');
      }
      return this._textContent;
    }

    set textContent(v) {
      this._textContent = String(v ?? '');
      this.children = [];
    }

    get childElementCount() {
      return this.children.length;
    }

    get classList() {
      return { add: (...classes) => { this.className = [this.className, ...classes].join(' '); } };
    }

    insertBefore(child, next) {
      child.remove();
      if (!next) return this.append(child);
      child.parentNode = this;
      this.children.splice(this.children.indexOf(next), 0, child);
    }

    replaceWith(child) {
      this.parentNode.insertBefore(child, this);
      this.remove();
    }

    append(...nodes) {
      for (const n of nodes) {
        if (n == null) continue;
        if (typeof n === 'string') {
          this._textContent += n;
        } else if (n.tagName === '#FRAGMENT') {
          for (const child of n.children) {
            child.parentNode = this;
            this.children.push(child);
          }
        } else {
          n.parentNode = this;
          this.children.push(n);
        }
      }
    }

    replaceChildren(...nodes) {
      this.children = [];
      this._textContent = '';
      this.append(...nodes);
    }

    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    }

    setAttribute(name, val) {
      this.attributes.set(name, String(val));
      if (name === 'id') this.id = String(val);
    }

    getAttribute(name) {
      return this.attributes.get(name) ?? null;
    }

    toggleAttribute(name, force) {
      const has = this.attributes.has(name);
      const next = force === undefined ? !has : Boolean(force);
      if (next) this.attributes.set(name, '');
      else this.attributes.delete(name);
    }

    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }

    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }

    dispatch(type, event = {}) {
      const ev = {
        target: this,
        defaultPrevented: false,
        propagationStopped: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this.propagationStopped = true; },
        ...event,
      };
      for (const fn of [...(this.listeners.get(type) || [])]) fn(ev);
      return ev;
    }

    focus() {
      this.focused = true;
      doc.activeElement = this;
    }

    blur() {
      this.focused = false;
      if (doc.activeElement === this) doc.activeElement = null;
    }

    findAll(predicate, out = []) {
      if (predicate(this)) out.push(this);
      for (const child of this.children) child.findAll(predicate, out);
      return out;
    }

    findOne(predicate) {
      return this.findAll(predicate)[0] || null;
    }
  }

  const body = new FakeElement('body');
  const doc = {
    body,
    activeElement: null,
    createElement: (tag) => new FakeElement(tag),
    createElementNS: (_namespace, tag) => new FakeElement(tag),
    createDocumentFragment: () => new FakeElement('#FRAGMENT'),
  };
  return { document: doc, FakeElement };
}

function withFakeDom(fn) {
  const prevDoc = globalThis.document;
  const fake = createFakeDom();
  globalThis.document = fake.document;
  const cleanup = () => {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  };
  try {
    const res = fn(fake);
    if (res && typeof res.then === 'function') return res.finally(cleanup);
    cleanup();
    return res;
  } catch (err) {
    cleanup();
    throw err;
  }
}

test('Live suppresses unrestricted inspect only and orders all turns with the selected snapshot', () => {
  assert.equal(showIsolationWarning({ effective_isolation: 'unrestricted_inspect', isolation_warning: 'read' }), false);
  assert.equal(showIsolationWarning({ effective_isolation: 'fallback', isolation_warning: 'write' }), true);
  const current = { run_id: 'new', session_id: 's', started_at: 3, goal: 'expanded' };
  const older = { run_id: 'old', session_id: 's', started_at: 1 };
  const middle = { run_id: 'middle', session_id: 's', started_at: 2 };
  assert.deepEqual(sessionTurns(current, [{ ...current, goal: 'preview' }, middle, { session_id: 'other' }], [older, middle]), [older, middle, current]);
  const source = readFileSync(join(REPO_ROOT, 'mcp_app/live-ui.js'), 'utf8');
  assert.match(source, /waiting_approval.*unconfirmed-badge/);
  assert.match(source, /remote_turn_unconfirmed.*unconfirmed-badge/);
  assert.match(source, /agy\("goal", goal/);
  assert.match(source, /"steer", "user_message", "ask_gemini_reply"/);
  assert.match(source, /"agy-bubble"[\s\S]*?dataset\.quotable/);
  assert.match(source, /"msg-block"[\s\S]*?renderMarkdown[\s\S]*?dataset\.quotable/);
  assert.doesNotMatch(source.slice(source.indexOf('function renderTurnStrip'), source.indexOf('function renderControls')), /openSessionDetail|list\.replaceChildren/);
});

test('keyed stream patches keep sibling identity, defer active selections and flush changed blocks', () => {
  withFakeDom(({ document }) => {
    const stream = document.createElement('ol');
    const block = (key, revision) => ({ key, revision, build() {
      const item = document.createElement('li');
      item.textContent = revision;
      return item;
    } });
    const first = block('goal', 'AGY');
    assert.ok(patchStream(stream, [first, block('answer', 'GPT')], null));
    const [goal, answer] = stream.children;
    const range = { rangeCount: 1, isCollapsed: false, toString: () => 'GPT', getRangeAt: () => ({ intersectsNode: (node) => node === stream }) };
    const update = [first, block('answer', 'GPT reply')];
    assert.equal(patchStream(stream, update, range), false);
    assert.equal(stream.children[1], answer);
    assert.equal(answer.textContent, 'GPT');
    assert.equal(patchStream(stream, update, null), true);
    assert.equal(stream.children[0], goal);
    assert.equal(stream.children[1].textContent, 'GPT reply');
    assert.equal(patchStream(stream, update, null), false);
    patchStream(stream, [block('old', 'history'), first], null);
    assert.equal(stream.children[1], goal);
    assert.equal(stream.children.length, 2);
  });
});

test('selection pill gates sidecar actions, quotes each line, and keeps the draft separate from direct send', async () => {
  const captured = {};
  const bridge = {
    ui: { addArtifactComment(payload) { captured.comment = payload; } },
    agent: { sendMessage(text) { captured.sent = text; } },
  };
  const actions = { toast() {}, copy(value) { captured.clipboard = value; }, followUp(value) { captured.draft = value; } };
  const items = quoteActions('one\ntwo', 'run-id', bridge, actions);
  assert.equal(items.length, 4);
  assert.deepEqual(quoteActions('x', 'id', null, actions).map(([name]) => name), items.slice(2).map(([name]) => name));
  const [attach, send, followUp, copy] = items.map(([, action]) => action);
  await attach();
  assert.deepEqual(captured.comment.selection, { content: 'one\ntwo' });
  assert.equal(captured.comment.sidecarViewLink, `${SIDECAR_URI}#live/run-id`);
  assert.equal(captured.sent, undefined);
  await followUp();
  await send();
  await copy();
  assert.equal(captured.draft, '> one\n> two\n\n');
  assert.equal(captured.sent, '> one\n> two');
  assert.equal(captured.clipboard, captured.sent);
});

test('offline Markdown uses Prism token classes, MathML delimiters, sandboxed previews and local media', () => {
  withFakeDom(() => {
    for (const [language, snippet, token] of [
      ['js', 'const x = 1', 'keyword'], ['ts', 'interface User {}', 'keyword'], ['python', 'def foo():', 'keyword'],
      ['go', 'func main() {}', 'keyword'], ['rust', 'fn main() {}', 'keyword'], ['bash', 'echo $HOME', 'variable'],
      ['json', '{"id":1}', 'property'], ['yaml', 'id: 1', 'property'], ['css', 'p { color: red; }', 'property'],
      ['html', '<section>hello</section>', 'tag'], ['sql', 'SELECT id FROM users', 'keyword'], ['diff', '+hello', 'inserted'],
    ]) {
      const root = renderMarkdown('```' + language + '\n' + snippet + '\n```');
      assert.ok(root.findOne((item) => item.className.includes(`token ${token}`)), language);
    }
    const root = renderMarkdown(String.raw`Cost $100 or $200. $x^2$ and \(y_i\) and $$\frac{1}{2}$$ and \[\sqrt{3}\]` + '\n\n`$code$`');
    assert.match(root.textContent, /Cost \$100 or \$200/);
    assert.equal(root.findAll((item) => item.tagName === 'MATH').length, 4);
    for (const tag of ['MSUP', 'MSUB', 'MFRAC', 'MSQRT']) assert.ok(root.findOne((item) => item.tagName === tag), tag);
    const html = renderMarkdown('```html\n<p>hello</p><script>bad()</script><meta http-equiv="refresh" content="0">\n```');
    const toggle = html.findOne((item) => item.textContent === 'Preview');
    toggle.dispatch('click');
    const frame = html.findOne((item) => item.tagName === 'IFRAME');
    assert.equal(frame.getAttribute('sandbox'), '');
    assert.match(frame.srcdoc, /default-src 'none'/);
    assert.doesNotMatch(frame.srcdoc, /<script|refresh/i);
    assert.equal(toggle.textContent, 'Raw');
    toggle.dispatch('click');
    assert.equal(frame.hidden, true);
    const media = renderMarkdown('![remote](https://example.org/a.png) ![x](data:image/png;base64,AAAA) ![y](data:audio/ogg;base64,AAAA) ![z](data:video/mp4;base64,AAAA)');
    assert.deepEqual(media.findAll((item) => item.src).map((item) => item.tagName), ['IMG', 'AUDIO', 'VIDEO']);
  });
});

test('worktree-drawer parses unified diffs, classifies lines, and builds colorized DOM spans without innerHTML', () => {
  const sampleDiff = [
    'diff --git a/src/app.js b/src/app.js',
    'index 1111111..2222222 100644',
    '--- a/src/app.js',
    '+++ b/src/app.js',
    '@@ -1,3 +1,4 @@',
    ' const a = 1;',
    '-const b = 2;',
    '+const b = 3;',
    '+const c = 4;',
    'diff --git a/src/new.js b/src/new.js',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/src/new.js',
    '@@ -0,0 +1,2 @@',
    '+export const ok = true;',
    '+export const v = 2;',
  ].join('\n');

  const parsed = parseUnifiedDiff(sampleDiff);
  assert.equal(parsed.length, 2);
  assert.deepEqual(
    parsed.map((f) => ({ path: f.path, status: f.status, added: f.added, removed: f.removed })),
    [
      { path: 'src/app.js', status: 'modified', added: 2, removed: 1 },
      { path: 'src/new.js', status: 'added', added: 2, removed: 0 },
    ],
  );

  assert.equal(classifyDiffLine('@@ -1,3 +1,4 @@'), 'hunk');
  assert.equal(classifyDiffLine('+added line'), 'add');
  assert.equal(classifyDiffLine('-removed line'), 'remove');
  assert.equal(classifyDiffLine('+++ b/src/app.js'), 'meta');
  assert.equal(classifyDiffLine(' context line'), 'context');

  const normalized = normalizeWorktreeFiles({ diff: sampleDiff, untracked_files: ['README.new.md'] });
  assert.deepEqual(normalized.map((f) => f.path), ['src/app.js', 'src/new.js', 'README.new.md']);
  assert.equal(normalized[2].status, 'untracked');

  withFakeDom(() => {
    const pre = buildDiffPre(parsed[0].patch);
    assert.equal(pre.tagName, 'PRE');
    assert.ok(pre.findOne((n) => n.className.includes('diff-hunk') && n.textContent.includes('@@ -1,3 +1,4 @@')));
    assert.ok(pre.findOne((n) => n.className.includes('diff-add') && n.textContent.includes('+const b = 3;')));
    assert.ok(pre.findOne((n) => n.className.includes('diff-remove') && n.textContent.includes('-const b = 2;')));
    const short = buildDiffPre('@@ -1,2 +1,2 @@\n context\n-old\n+new', true);
    assert.doesNotMatch(short.textContent, /context/);
    assert.match(short.textContent, /-old\n\+new/);
  });
});

test('worktree-drawer builds selective apply payloads, extracts 409 conflicts, and drives full interactive drawer', async () => {
  assert.deepEqual(
    buildApplyPayload({
      runId: 'run1',
      worktreePath: '/tmp/wt',
      selectedFiles: ['a.js'],
      allFiles: ['a.js', 'b.js'],
      check: true,
      threeWay: true,
    }),
    { run_id: 'run1', worktree_path: '/tmp/wt', check: true, threeWay: true, files: ['a.js'] },
  );

  // Full selection omits `files` filter
  assert.deepEqual(
    buildApplyPayload({
      runId: 'run1',
      selectedFiles: ['a.js', 'b.js'],
      allFiles: ['a.js', 'b.js'],
      exportBranch: 'feat/wt',
    }),
    { run_id: 'run1', exportBranch: 'feat/wt' },
  );

  const conflict = extractConflictInfo({
    status: 409,
    message: 'Target dirty',
    data: { code: 'target_dirty', conflicting_files: ['a.js'] },
  });
  assert.deepEqual(conflict, {
    status: 409,
    code: 'target_dirty',
    message: 'Target dirty',
    conflictingFiles: ['a.js'],
  });

  assert.equal(
    formatInlineReviewSteer({ filePath: 'src/app.js', comment: 'Handle null case' }),
    'Review comment on `src/app.js`:\nHandle null case',
  );

  await withFakeDom(async ({ document }) => {
    const calls = [];
    const transport = {
      async worktree(op, args) {
        calls.push({ kind: 'worktree', op, args });
        if (op === 'diff') {
          return {
            ok: true,
            worktree: '/tmp/wt1',
            diff: 'diff --git a/a.js b/a.js\n@@ -1 +1 @@\n-old\n+new\n',
            file_diffs: [
              { path: 'a.js', status: 'modified', added: 1, removed: 1, patch: '@@ -1 +1 @@\n-old\n+new' },
              { path: 'b.js', status: 'added', added: 2, removed: 0, patch: '@@ -0,0 +1,2 @@\n+x\n+y' },
            ],
          };
        }
        if (op === 'apply' && !args.files) {
          throw Object.assign(new Error('Dirty a.js'), {
            status: 409,
            data: { code: 'target_dirty', conflicting_files: ['a.js'] },
          });
        }
        return { ok: true, applied: true, message: 'Applied cleanly' };
      },
      async live(op, args) {
        calls.push({ kind: 'live', op, args });
        return { ok: true };
      },
    };

    const container = document.createElement('aside');
    const drawer = createWorktreeDrawer({ container, transport });
    drawer.open({ run_id: 'run_wt_1', worktree_path: '/tmp/wt1' });
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(drawer.isOpen(), true);
    assert.deepEqual(drawer.getState().selectedFiles, ['a.js', 'b.js']);
    container.findOne((item) => item.className.includes('wt-fold')).dispatch('click');
    const locate = container.findOne((item) => item.className === 'wt-locate');
    locate.value = '1';
    locate.dispatch('change');
    assert.deepEqual(container.findAll((item) => item.tagName === 'DETAILS').map((card) => card.open), [false, true]);
    container.findOne((item) => item.className.includes('wt-context')).dispatch('click');
    assert.deepEqual(drawer.getState().selectedFiles, ['a.js', 'b.js']);

    // Click Apply -> triggers 409 conflict banner
    const applyBtn = container.findOne((n) => n.tagName === 'BUTTON' && n.textContent === 'Apply');
    applyBtn.dispatch('click');
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(drawer.getState().conflicts?.conflictingFiles, ['a.js']);

    // Click "Exclude conflicting files" -> unchecks a.js, leaving b.js selected
    const excludeBtn = container.findOne((n) => n.tagName === 'BUTTON' && n.textContent === 'Exclude conflicting files');
    assert.ok(excludeBtn);
    excludeBtn.dispatch('click');
    assert.deepEqual(drawer.getState().selectedFiles, ['b.js']);

    // Click Dry-run check -> sends check: true with files: ['b.js']
    const dryRunBtn = container.findOne((n) => n.tagName === 'BUTTON' && n.textContent === 'Dry-run check');
    dryRunBtn.dispatch('click');
    await new Promise((r) => setTimeout(r, 10));
    const checkCall = calls.find((c) => c.op === 'apply' && c.args.check === true);
    assert.deepEqual(checkCall.args.files, ['b.js']);

    // Click Review on b.js and send inline review comment as steer
    const reviewBtns = container.findAll((n) => n.tagName === 'BUTTON' && n.textContent === 'Review');
    reviewBtns[1].dispatch('click');
    const textarea = container.findOne((n) => n.tagName === 'TEXTAREA');
    assert.ok(textarea);
    textarea.value = 'Please add error handling';
    textarea.dispatch('input');
    const sendSteerBtn = container.findOne((n) => n.tagName === 'BUTTON' && n.textContent === 'Send steer');
    sendSteerBtn.dispatch('click');
    await new Promise((r) => setTimeout(r, 10));
    const steerCall = calls.find((c) => c.kind === 'live' && c.op === 'steer');
    assert.equal(steerCall.args.run_id, 'run_wt_1');
    assert.match(steerCall.args.message, /b\.js/);
    assert.match(steerCall.args.message, /Please add error handling/);

    // Discard with 2-step inline confirmation
    const discardBtn = container.findOne((n) => n.tagName === 'BUTTON' && n.textContent === 'Discard worktree');
    discardBtn.dispatch('click');
    const confirmDiscardBtn = container.findOne((n) => n.tagName === 'BUTTON' && n.textContent === 'Confirm discard');
    assert.ok(confirmDiscardBtn);
    confirmDiscardBtn.dispatch('click');
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(calls.some((c) => c.kind === 'worktree' && c.op === 'discard'));
    assert.equal(drawer.isOpen(), false);
  });
});

test('live-diff strip and checkpoint rollback panel preview diff and trigger rollback API', async () => {
  await withFakeDom(async ({ document }) => {
    const strip = document.createElement('section');
    renderLiveDiffStrip(strip, {
      run_id: 'r1',
      worktree_path: '/tmp/wt',
      progress: { live_diff: { files: [{ path: 'a.js', added: 4, removed: 1 }] } },
    });
    assert.equal(strip.hidden, false);
    assert.match(strip.textContent, /a\.js/);
    assert.match(strip.textContent, /\+4/);

    const calls = [];
    const transport = {
      async live(op, args) {
        calls.push({ op, args });
        if (op === 'checkpoint-diff') {
          return { ok: true, files: ['a.js'], diff: '@@ -1 +1 @@\n-before\n+after' };
        }
        return { ok: true, rolled_back_to: 'deadbeef' };
      },
    };
    const trigger = document.createElement('button');
    const panel = document.createElement('section');
    const cp = createCheckpointPanel({ container: panel, triggerButton: trigger, transport });
    cp.syncTrigger({ run_id: 'r1', turn_checkpoint_oid: 'deadbeef1234' });
    assert.equal(trigger.hidden, false);

    trigger.dispatch('click');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(cp.isOpen(), true);
    assert.ok(calls.some((c) => c.op === 'checkpoint-diff' && c.args.run_id === 'r1'));
    assert.ok(panel.findOne((n) => n.className.includes('diff-add')));

    const confirmBtn = panel.findOne((n) => n.tagName === 'BUTTON' && n.textContent === 'Confirm rollback');
    confirmBtn.dispatch('click');
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(calls.some((c) => c.op === 'rollback' && c.args.checkpoint_oid === 'deadbeef1234'));
    assert.equal(cp.isOpen(), false);
  });
});

test('composer-input guards CJK IME composition, supports Shift+Enter newline, Cmd/Ctrl+Enter submit, and auto-resizes', () => {
  assert.equal(isImeComposing({ isComposing: true }), true);
  assert.equal(isImeComposing({ keyCode: 229 }), true);
  assert.equal(isImeComposing({ key: 'Process' }), true);
  assert.equal(isImeComposing({ key: 'Enter', isComposing: false }), false);

  // NEVER submits mid-IME composition
  assert.equal(shouldSubmitComposerKey({ key: 'Enter', isComposing: true }, { enterSubmits: true }), false);
  assert.equal(shouldSubmitComposerKey({ key: 'Enter', keyCode: 229 }, { enterSubmits: true }), false);
  assert.equal(shouldSubmitComposerKey({ key: 'Enter', metaKey: true, isComposing: true }, { enterSubmits: false }), false);
  assert.equal(shouldSubmitComposerKey({ key: 'Enter', composing: false }, { enterSubmits: true, composing: true }), false);

  // Normal submit vs Shift+Enter newline
  assert.equal(shouldSubmitComposerKey({ key: 'Enter', shiftKey: true }, { enterSubmits: true }), false);
  assert.equal(shouldSubmitComposerKey({ key: 'Enter', shiftKey: false }, { enterSubmits: true }), true);
  assert.equal(shouldSubmitComposerKey({ key: 'Enter', ctrlKey: true }, { enterSubmits: false }), true);
  assert.equal(shouldSubmitComposerKey({ key: 'Enter', metaKey: true }, { enterSubmits: false }), true);
  assert.equal(shouldSubmitComposerKey({ key: 'Enter' }, { enterSubmits: false }), false);

  withFakeDom(({ document }) => {
    const textarea = document.createElement('textarea');
    textarea.scrollHeight = 88;
    const submitted = [];
    const ctrl = enhanceComposerInput(textarea, {
      enterSubmits: true,
      minHeight: 32,
      maxHeight: 120,
      onSubmit: (val) => submitted.push(val),
    });

    assert.equal(textarea.style.height, '88px');
    textarea.value = '你好世界';
    // Simulate CJK compositionstart -> Enter -> should NOT submit
    textarea.dispatch('compositionstart');
    const imeEvent = textarea.dispatch('keydown', { key: 'Enter', isComposing: false });
    assert.equal(submitted.length, 0);
    assert.equal(imeEvent.defaultPrevented, false);

    // End composition -> Shift+Enter -> should NOT submit
    textarea.dispatch('compositionend');
    textarea.dispatch('keydown', { key: 'Enter', shiftKey: true, isComposing: false });
    assert.equal(submitted.length, 0);

    // Enter after composition -> submits cleanly
    const okEvent = textarea.dispatch('keydown', { key: 'Enter', isComposing: false });
    assert.deepEqual(submitted, ['你好世界']);
    assert.equal(okEvent.defaultPrevented, true);

    // Clamping maxHeight
    textarea.scrollHeight = 400;
    assert.equal(autoResizeTextarea(textarea, { minHeight: 32, maxHeight: 120 }), 120);
    assert.equal(textarea.style.overflowY, 'auto');

    ctrl.clear();
    assert.equal(textarea.value, '');
    ctrl.destroy();
  });
});

test('live-filters filters by instant search, state facets, and runner chips', () => {
  const sessions = [
    { key: 's1', latest: { run_id: 'r1', title: 'Fix auth bug', state: 'running', cwd: '/repo/auth', model: 'gpt-5', runner: 'codex' } },
    { key: 's2', latest: { run_id: 'r2', title: 'Refactor UI', state: 'waiting_approval', cwd: '/repo/ui', model: 'claude-4', runner: 'claude', worktree_path: '/tmp/wt2', pending_approval: { id: 'a1' } } },
    { key: 's3', latest: { run_id: 'r3', title: 'Run migration', state: 'failed', cwd: '/repo/db', model: 'gpt-5', runner: 'opencode' } },
    { key: 's4', latest: { run_id: 'r4', title: 'Done doc', state: 'finished', cwd: '/repo/docs', model: 'gemini-3', runner: 'codex' } },
  ];

  assert.deepEqual(collectRunners(sessions.map((s) => s.latest)), ['claude', 'codex', 'opencode']);
  assert.deepEqual(filterLiveSessions(sessions, { state: 'active' }).map((s) => s.key), ['s1', 's2']);
  assert.deepEqual(filterLiveSessions(sessions, { state: 'needs_action' }).map((s) => s.key), ['s2']);
  assert.deepEqual(filterLiveSessions(sessions, { state: 'failed' }).map((s) => s.key), ['s3']);
  assert.deepEqual(filterLiveSessions(sessions, { state: 'worktree' }).map((s) => s.key), ['s2']);
  assert.deepEqual(filterLiveSessions(sessions, { runner: 'codex' }).map((s) => s.key), ['s1', 's4']);
  assert.deepEqual(filterLiveSessions(sessions, { query: 'gpt-5 db' }).map((s) => s.key), ['s3']);
  assert.equal(matchesLiveFilter(sessions[0], { query: 'r1', state: 'active', runner: 'codex' }), true);

  const counts = countStateFacets(sessions, {});
  assert.equal(counts.all, 4);
  assert.equal(counts.active, 2);
  assert.equal(counts.needs_action, 1);
  assert.equal(counts.failed, 1);
  assert.equal(counts.worktree, 1);

  withFakeDom(({ document }) => {
    const bar = document.createElement('div');
    let latestState = null;
    const filters = mountLiveFilters({ container: bar, onChange: (st) => { latestState = st; } });
    filters.updateFacets(sessions, sessions.map((s) => s.latest));
    const search = bar.findOne((n) => n.id === 'live-search');
    search.value = 'auth';
    search.dispatch('input');
    assert.equal(latestState.query, 'auth');
    const wtPill = bar.findOne((n) => n.dataset?.stateFilter === 'worktree');
    wtPill.dispatch('click');
    assert.equal(latestState.state, 'worktree');
    const claudeChip = bar.findOne((n) => n.dataset?.runner === 'claude');
    claudeChip.dispatch('click');
    assert.equal(latestState.runner, 'claude');
  });
});

test('shortcuts handles /, j/k, Enter, Esc, ignores inputs, and drives Cmd/Ctrl+K command palette', () => {
  assert.equal(isEditableTarget({ tagName: 'INPUT' }), true);
  assert.equal(isEditableTarget({ tagName: 'TEXTAREA' }), true);
  assert.equal(isEditableTarget({ tagName: 'DIV', isContentEditable: true }), true);
  assert.equal(isEditableTarget({ tagName: 'BUTTON' }), false);

  const ranked = rankPaletteItems([
    { kind: 'run', label: 'Fix auth bug', subtitle: 'r1' },
    { kind: 'tab', label: 'Overview', subtitle: '#overview' },
    { kind: 'swarm', label: 'UI Overhaul Swarm', subtitle: 'sw-1' },
  ], 'swarm');
  assert.equal(ranked.length, 1);
  assert.equal(ranked[0].kind, 'swarm');

  withFakeDom(({ document }) => {
    const events = [];
    let selectedPalette = null;
    const fakeWin = document.createElement('div');
    const sc = mountShortcuts({
      target: fakeWin,
      rootContainer: document.body,
      getContext: () => ({ appTab: 'live', viewMode: 'list', drawerOpen: false }),
      getPaletteItems: () => [
        { kind: 'tab', label: 'Swarm', subtitle: '#swarm', onSelect: () => { selectedPalette = 'swarm-tab'; } },
        { kind: 'run', label: 'Auth Run', subtitle: 'run1', onSelect: () => { selectedPalette = 'run1'; } },
      ],
      onFocusSearch: () => events.push('search'),
      onMoveSelection: (d) => events.push(`move:${d}`),
      onOpenSelected: () => { events.push('open'); return true; },
      onEscape: () => { events.push('esc'); return true; },
    });

    // Ignored when typing inside an input
    fakeWin.dispatch('keydown', { key: '/', target: { tagName: 'INPUT' } });
    fakeWin.dispatch('keydown', { key: 'j', target: { tagName: 'TEXTAREA' } });
    assert.deepEqual(events, []);

    // Works when focus is on non-editable element
    fakeWin.dispatch('keydown', { key: '/', target: { tagName: 'BODY' } });
    fakeWin.dispatch('keydown', { key: 'j', target: { tagName: 'BODY' } });
    fakeWin.dispatch('keydown', { key: 'k', target: { tagName: 'BODY' } });
    fakeWin.dispatch('keydown', { key: 'Enter', target: { tagName: 'BODY' } });
    fakeWin.dispatch('keydown', { key: 'Escape', target: { tagName: 'BODY' } });
    assert.deepEqual(events, ['search', 'move:1', 'move:-1', 'open', 'esc']);

    // Cmd/Ctrl+K opens palette even from inside an input
    fakeWin.dispatch('keydown', { key: 'k', metaKey: true, target: { tagName: 'INPUT' } });
    assert.equal(sc.isPaletteOpen(), true);
    const input = document.body.findOne((n) => n.id === 'shortcut-palette-input');
    assert.ok(input);
    input.value = 'Auth';
    input.dispatch('input');
    input.dispatch('keydown', { key: 'Enter', isComposing: false });
    assert.equal(selectedPalette, 'run1');
    assert.equal(sc.isPaletteOpen(), false);
    sc.destroy();
  });
});

test('zero-polling on terminal runs and adaptive polling backoff', () => {
  for (const state of ['finished', 'failed', 'interrupted', 'cancelled', 'canceled', 'stopped']) {
    assert.equal(isTerminalRunState(state), true, state);
    assert.equal(computeDetailPollDelay({ runState: state, hasSnapshot: true, sseOpen: false }), null, state);
    assert.equal(computeDetailPollDelay({ runState: state, hasSnapshot: true, sseOpen: true }), null, state);
  }
  assert.equal(isRetryableRunState('failed'), true);
  assert.equal(isRetryableRunState('interrupted'), true);
  assert.equal(isRetryableRunState('cancelled'), true);
  assert.equal(isRetryableRunState('finished'), false);

  // Active runs poll quickly without SSE, slowly with SSE
  assert.equal(computeDetailPollDelay({ runState: 'running', hasSnapshot: true, sseOpen: false }), 1200);
  assert.equal(computeDetailPollDelay({ runState: 'running', hasSnapshot: true, sseOpen: true }), 10_000);
  assert.equal(computeDetailPollDelay({ runState: 'waiting_approval', hasSnapshot: true, sseOpen: false }), 1200);

  // Adaptive list backoff when idle without SSE
  const d0 = computeListPollDelay({ hasActiveRuns: false, sseOpen: false, idleStreak: 0 });
  const d1 = computeListPollDelay({ hasActiveRuns: false, sseOpen: false, idleStreak: 1 });
  const d2 = computeListPollDelay({ hasActiveRuns: false, sseOpen: false, idleStreak: 2 });
  assert.ok(d0 < d1 && d1 < d2);
  assert.equal(computeListPollDelay({ hasActiveRuns: false, sseOpen: true, idleStreak: 0 }), 30_000);
});

test('http.js SSE subscriber handles live events, backoff reconnect, fallback when blocked, and Wave 2 routes', async () => {
  const instances = [];
  class FakeEventSource {
    constructor(url) {
      this.url = url;
      this.closed = false;
      this.listeners = new Map();
      instances.push(this);
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    emit(type, ev = {}) {
      for (const fn of this.listeners.get(type) || []) fn(ev);
    }
    close() { this.closed = true; }
  }

  const states = [];
  const received = [];
  const timers = [];
  const sub = createEventSubscriber('./api/live/events', {
    eventName: 'live',
    EventSourceCtor: FakeEventSource,
    maxFailures: 2,
    baseDelayMs: 500,
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimer: () => {},
    onStateChange: (s) => states.push(s),
    onEvent: (p) => received.push(p),
  });

  assert.equal(instances.length, 1);
  instances[0].emit('open');
  assert.equal(sub.getState(), 'open');
  instances[0].emit('live', { data: JSON.stringify({ seq: 7, kind: 'runs' }) });
  assert.deepEqual(received, [{ seq: 7, kind: 'runs' }]);

  // First error schedules reconnect; second error hits maxFailures -> fallback
  instances[0].emit('error');
  assert.equal(sub.getState(), 'reconnecting');
  assert.equal(timers[0].ms, 500);
  timers[0].fn();
  assert.equal(instances.length, 2);
  instances[1].emit('error');
  assert.equal(sub.getState(), 'fallback');
  sub.close();
  assert.equal(sub.getState(), 'closed');

  // Unavailable EventSource falls back immediately
  const fallbackStates = [];
  const disabledSub = createEventSubscriber('./api/live/events', {
    EventSourceCtor: undefined,
    onStateChange: (s) => fallbackStates.push(s),
  });
  assert.deepEqual(fallbackStates, ['fallback']);
  disabledSub.close();

  // Wave 2 transport endpoints
  const seen = [];
  const transport = createHttpTransport('k1', async (path, opts) => {
    seen.push({ path, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : undefined });
    return new Response(JSON.stringify({ ok: true }));
  });
  await transport.live('checkpoint-diff', { run_id: 'r1' });
  await transport.live('retry', { run_id: 'r1', model: 'gpt-5' });
  await transport.live('approve', { run_id: 'r1', decision: 'approve_once' });
  await transport.live('rollback', { run_id: 'r1', checkpoint_oid: 'abc' });
  await transport.worktree('diff', { run_id: 'r1' });
  await transport.worktree('apply', { run_id: 'r1', check: true, threeWay: true });
  await transport.worktree('discard', { run_id: 'r1' });
  await transport.getModels();

  assert.deepEqual(
    seen.map((s) => `${s.method} ${s.path}`),
    [
      'GET ./api/live/checkpoint-diff?run_id=r1',
      'POST ./api/live/retry',
      'POST ./api/live/approve',
      'POST ./api/live/rollback',
      'GET ./api/worktree/diff?run_id=r1',
      'POST ./api/worktree/apply',
      'POST ./api/worktree/discard',
      'GET ./api/models',
    ],
  );
});

test('mcp-app deep-link helpers, launcher.html badges/deep-link/fallback-copy, and http-entry hash+query routing', () => {
  assert.equal(buildSidecarDeepLink({ run_id: 'run_42' }), `${SIDECAR_URI}#live/run_42`);
  assert.equal(buildSidecarDeepLink({ swarm_id: 'sw_9' }), `${SIDECAR_URI}#swarm/sw_9`);
  assert.equal(buildSidecarDeepLink({}), SIDECAR_URI);
  assert.equal(buildLauncherFallbackCommand({ run_id: 'run_42' }), 'gempt logs run_42');
  assert.equal(buildLauncherFallbackCommand({ swarm_id: 'sw_9' }), 'gempt watch');

  const meta = buildLauncherMetadata({
    run_id: 'run_42',
    model: 'gpt-5.4',
    worktree_path: '/tmp/wt',
    state: 'waiting_approval',
  });
  assert.equal(meta.deep_link, `${SIDECAR_URI}#live/run_42`);
  assert.equal(meta.has_worktree, true);
  assert.equal(meta.needs_approval, true);
  assert.equal(meta.needs_reply, false);
  assert.equal(meta.fallback_command, 'gempt logs run_42');

  // Deep-link parsing & hashchange
  assert.deepEqual(parseDeepLinkHash('#live/abc123', ''), { tab: 'live', id: 'abc123' });
  assert.deepEqual(parseDeepLinkHash('#swarm/sw_99', ''), { tab: 'swarm', id: 'sw_99' });
  assert.deepEqual(resolveDeepLinkLocation({ hash: '', search: '?run=r_query' }), { tab: 'live', id: 'r_query' });
  assert.deepEqual(resolveDeepLinkLocation({ hash: '', search: '?swarm=s_query' }), { tab: 'swarm', id: 's_query' });

  let replacedUrl = '';
  const synced = syncQueryDeepLinkToHash(
    { pathname: '/', search: '?run=r_77', hash: '' },
    { replaceState: (_s, _t, url) => { replacedUrl = url; } },
  );
  assert.deepEqual(synced, { tab: 'live', id: 'r_77' });
  assert.equal(replacedUrl, '/?run=r_77#live/r_77');

  const routed = [];
  const fakeWin = {
    location: { hash: '#swarm/sw_88', search: '' },
    listeners: new Map(),
    addEventListener(t, fn) { this.listeners.set(t, fn); },
    removeEventListener(t) { this.listeners.delete(t); },
  };
  const unbind = bindDeepLinkHashChange(fakeWin, (route) => routed.push(route));
  fakeWin.listeners.get('hashchange')();
  assert.deepEqual(routed, [{ tab: 'swarm', id: 'sw_88' }]);
  unbind();

  // Launcher HTML VM execution with deep-link + badges + copy fallback
  const launcherSource = readFileSync(join(REPO_ROOT, 'core/assets/mcp-app/launcher.html'), 'utf8')
    .match(/<script>([\s\S]+)<\/script>/)[1];
  const { document } = createFakeDom();
  const ids = ['card', 'title', 'badge', 'meta', 'hint', 'copy-cmd', 'open'];
  const elements = Object.fromEntries(ids.map((id) => {
    const el = document.createElement(id === 'open' || id === 'copy-cmd' ? 'button' : 'span');
    el.id = id;
    el.offsetHeight = 48;
    return [id, el];
  }));
  const messages = [];
  let onMsg = null;
  let copiedCmd = '';
  const parent = { postMessage: (m) => messages.push(JSON.parse(JSON.stringify(m))) };
  runInNewContext(launcherSource, {
    window: { parent, addEventListener: (name, fn) => { if (name === 'message') onMsg = fn; } },
    document: {
      documentElement: { dataset: {}, style: { setProperty() {}, removeProperty() {} } },
      getElementById: (id) => elements[id],
      createElement: (tag) => document.createElement(tag),
    },
    navigator: { clipboard: { writeText: async (txt) => { copiedCmd = txt; } } },
    Date: { now: () => 10_000 },
    setTimeout() {},
    clearTimeout() {},
  });
  const emit = (data) => onMsg({ source: parent, data: { jsonrpc: '2.0', ...data } });
  emit({ id: 1, result: { protocolVersion: '2026-01-26', hostContext: { theme: 'dark', locale: 'en-US' } } });
  emit({
    method: 'ui/notifications/tool-result',
    params: {
      structuredContent: {
        kind: 'run',
        run_id: 'abcdef1234',
        title: 'Build feature',
        state: 'waiting_approval',
        model: 'gpt-5.4',
        worktree_path: '/tmp/wt',
        auto_open_panel: true,
        created_at_ms: 9999,
      },
    },
  });
  const toggleCall = messages.find((m) => m.method === 'com.google.antigravity/toggle-aux-pane');
  assert.equal(toggleCall.params.uri, `${SIDECAR_URI}#live/abcdef1234`);
  assert.equal(elements.meta.hidden, false);
  assert.match(elements.meta.textContent, /gpt-5\.4/);
  assert.match(elements.meta.textContent, /Worktree/);
  assert.match(elements.meta.textContent, /Needs approval/);

  // Simulate aux-pane error -> shows copy CLI fallback button
  emit({ id: toggleCall.id, result: { isError: true } });
  assert.equal(elements['copy-cmd'].hidden, false);
  elements['copy-cmd'].dispatch('click');
  assert.equal(copiedCmd, 'gempt logs abcdef1234');
});

test('mcp_app/index.html, http-entry, live-ui, and Wave 2 modules preserve ZERO innerHTML and required interactive controls', () => {
  const html = readFileSync(join(REPO_ROOT, 'mcp_app/index.html'), 'utf8');
  assert.match(html, /<button id="detail-worktree"[^>]*type="button"/);
  assert.match(html, /<textarea id="steer"/);
  assert.match(html, /<textarea id="reply-message"/);
  assert.match(html, /id="live-filter-bar"/);
  assert.match(html, /id="approval-bar"/);
  assert.match(html, /id="retry-bar"/);
  assert.match(html, /id="worktree-drawer"/);
  assert.match(html, /id="checkpoint-rollback-btn"/);
  assert.match(html, /id="checkpoint-panel"/);
  assert.match(html, /id="live-diff-strip"/);
  assert.deepEqual(
    [...html.matchAll(/<dialog id="([^"]+)"/g)].map((m) => m[1]),
    ['swarm-frame-dialog', 'console-copy-dialog'],
  );

  for (const rel of [
    'mcp_app/worktree-drawer.js',
    'mcp_app/composer-input.js',
    'mcp_app/live-filters.js',
    'mcp_app/shortcuts.js',
    'mcp_app/live-ui.js',
    'mcp_app/http-entry.js',
  ]) {
    const src = readFileSync(join(REPO_ROOT, rel), 'utf8');
    assert.doesNotMatch(src, /\.\s*innerHTML\b|\[\s*['"]innerHTML['"]\s*\]/, `${rel} must not use innerHTML`);
  }

  const entrySrc = readFileSync(join(REPO_ROOT, 'mcp_app/http-entry.js'), 'utf8');
  assert.match(entrySrc, /syncQueryDeepLinkToHash/);
  assert.match(entrySrc, /initialRoute/);
  const liveUiSrc = readFileSync(join(REPO_ROOT, 'mcp_app/live-ui.js'), 'utf8');
  assert.match(liveUiSrc, /addEventListener\("hashchange"/);
  assert.match(liveUiSrc, /subscribeEvents\("live"/);
  assert.match(liveUiSrc, /computeDetailPollDelay/);
});

test('Wave 3 QA regressions: narrow topbar, worktree summary spacing, waiting_approval overview label, KPI wrap & checkbox list CSS', () => {
  // Defect 3, 6, 8: mcp_app/styles.css narrow topbar, worktree-drawer summary spacing, markdown checkbox list
  const appCss = readFileSync(join(REPO_ROOT, 'mcp_app/styles.css'), 'utf8');
  assert.match(appCss, /@media\s*\(max-width:\s*390px\)[\s\S]*:root\[lang="en"\]\s+\.app-tabs\s+button/);
  assert.match(appCss, /\.worktree-drawer-summary\s*\{[^}]*display:\s*flex;[^}]*align-items:\s*center;[^}]*gap:\s*8px;[^}]*flex-wrap:\s*wrap;/s);
  assert.match(appCss, /\.wt-file-stats\s*\{[^}]*display:\s*inline-flex;[^}]*gap:\s*6px;/s);
  assert.match(appCss, /\.md\s+li:has\(>\s*input\[type="checkbox"\]\)[^}]*list-style:\s*none;/);

  // Defect 6: worktree-drawer.js wraps summary diff stats in .wt-file-stats
  const wtSrc = readFileSync(join(REPO_ROOT, 'mcp_app/worktree-drawer.js'), 'utf8');
  assert.match(wtSrc, /summaryStats\s*=\s*el\('span',\s*'',\s*'wt-file-stats'\)/);

  // Defect 7: console-controller.js maps waiting_approval (<= 670 lines), i18n translates it, and KPI subtitle wraps
  const consoleCtrlSrc = readFileSync(join(REPO_ROOT, 'magpie_plugin/ui/modules/console-controller.js'), 'utf8');
  assert.match(consoleCtrlSrc, /waiting_approval:\s*'等待审批'/);
  assert.match(consoleCtrlSrc, /activeRunStates\s*=\s*new\s+Set\(\[[^\]]*'waiting_approval'/);
  assert.ok(consoleCtrlSrc.trimEnd().split('\n').length <= 670, `console-controller.js exceeds 670 lines`);

  const i18nSrc = readFileSync(join(REPO_ROOT, 'magpie_plugin/ui/i18n.js'), 'utf8');
  assert.match(i18nSrc, /"等待审批":\s*"Awaiting approval"/);

  const consoleCss = readFileSync(join(REPO_ROOT, 'magpie_plugin/ui/styles.css'), 'utf8');
  assert.match(consoleCss, /\.economist-kpi-sub\s*\{[^}]*white-space:\s*normal;[^}]*overflow-wrap:\s*anywhere;/s);
});
