import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { readPageAsset } from '../magpie_plugin/lib/page-assets.mjs';
import { bindLanguage, english as uiEnglish, tr, trAction } from '../magpie_plugin/ui/i18n.js';
import { fmtUsd, renderEconomistTelemetry } from '../magpie_plugin/ui/modules/console-economics.js';
import { findLocalBuildModules } from '../mcp_app/build.mjs';
import { english as swarmEnglish, tr as swarmTr } from '../mcp_app/swarm/i18n.js';
import {
  THEME_STORAGE_KEY,
  applyTheme,
  mountThemeControls,
  nextThemeMode,
  normalizeThemeMode,
  readStoredTheme,
  resolveEffectiveTheme,
} from '../mcp_app/theme.js';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));

function makeMockElement(tagName = 'div', id = '') {
  const listeners = new Map();
  const classes = new Set();
  const el = {
    tagName: tagName.toUpperCase(),
    id,
    className: '',
    textContent: '',
    title: '',
    type: '',
    checked: false,
    disabled: false,
    hidden: false,
    open: false,
    tabIndex: -1,
    parentNode: null,
    dataset: {},
    style: {},
    attributes: {},
    children: [],
    classList: {
      add: (...names) => { for (const n of names) classes.add(n); },
      remove: (...names) => { for (const n of names) classes.delete(n); },
      contains: (name) => classes.has(name),
    },
    setAttribute(name, val) { this.attributes[name] = String(val); },
    getAttribute(name) { return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null; },
    removeAttribute(name) { delete this.attributes[name]; },
    append(...nodes) {
      for (const n of nodes) {
        if (n == null) continue;
        if (typeof n === 'string') {
          this.children.push({ nodeType: 3, textContent: n });
        } else {
          n.parentNode = this;
          this.children.push(n);
        }
      }
    },
    insertBefore(node, ref) {
      const idx = this.children.indexOf(ref);
      node.parentNode = this;
      if (idx === -1) this.children.push(node);
      else this.children.splice(idx, 0, node);
      return node;
    },
    replaceChildren(...nodes) {
      this.children = [];
      this.append(...nodes);
    },
    createTHead() {
      const thead = makeMockElement('thead');
      this.append(thead);
      return thead;
    },
    createTBody() {
      const tbody = makeMockElement('tbody');
      this.append(tbody);
      return tbody;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx !== -1) list.splice(idx, 1);
    },
    dispatchEvent(event) {
      for (const fn of [...(listeners.get(event.type) || [])]) fn(event);
    },
    scrollIntoView() { this.scrolledIntoView = true; },
    focus() { this.focused = true; },
    querySelectorAll() { return []; },
  };
  return el;
}

function collectTreeText(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (node.nodeType === 3) return node.textContent || '';
  return [node.textContent || '', ...(node.children || []).map(collectTreeText)].join('');
}

function findNodes(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (predicate(node)) out.push(node);
  for (const child of node.children || []) findNodes(child, predicate, out);
  return out;
}

function makeMockDocument(byId = {}, selectors = {}) {
  const docEl = makeMockElement('html');
  return {
    documentElement: docEl,
    createElement: (tag) => makeMockElement(tag),
    createElementNS: (_ns, tag) => makeMockElement(tag),
    createTreeWalker: () => ({ nextNode: () => false }),
    querySelector: (sel) => selectors[sel] || null,
    querySelectorAll: () => [],
    getElementById: (id) => byId[id] || null,
  };
}

function setLanguage(lang) {
  const prevDoc = globalThis.document;
  const prevFilter = globalThis.NodeFilter;
  globalThis.document = makeMockDocument();
  globalThis.NodeFilter = { SHOW_TEXT: 4 };
  try {
    const apply = bindLanguage(globalThis.document.documentElement);
    apply(lang);
  } finally {
    globalThis.document = prevDoc;
    globalThis.NodeFilter = prevFilter;
  }
}

test('mcp_app/markdown.js renders code blocks, tables, and checkboxes bilingually (EN & ZH)', (t) => {
  const mdSource = readFileSync(join(REPO_ROOT, 'mcp_app/markdown.js'), 'utf8');
  assert.doesNotMatch(mdSource, /\.\s*innerHTML\b|\[\s*['"]innerHTML['"]\s*\]/);
  assert.match(mdSource, /import\s*\{\s*tr\s*\}\s*from\s*["']\.\.\/magpie_plugin\/ui\/i18n\.js["']/);

  const stripped = mdSource
    .replace(/^import .*;\r?\n/gm, '')
    .replace(/^export function renderMarkdown/m, 'function renderMarkdown')
    + '\nrenderMarkdown;';

  const sampleTokens = [
    { type: 'code', lang: '', text: 'hello world' },
    {
      type: 'table',
      header: [{ tokens: [{ type: 'text', text: 'Col' }] }],
      rows: [[{ tokens: [{ type: 'text', text: 'Val' }] }]],
    },
    {
      type: 'list',
      ordered: false,
      start: 1,
      items: [
        { tokens: [{ type: 'checkbox', checked: true }, { type: 'text', text: 'done item' }] },
        { tokens: [{ type: 'checkbox', checked: false }, { type: 'text', text: 'todo item' }] },
      ],
    },
  ];

  const doc = makeMockDocument();
  const renderMarkdown = runInNewContext(stripped, {
    document: doc,
    tr,
    decodeHTML: (s) => String(s ?? ''),
    lexer: () => sampleTokens,
    icon: (name) => makeMockElement('svg', `icon-${name}`),
    linkTarget: () => null,
  }, { filename: join(REPO_ROOT, 'mcp_app/markdown.js') });

  t.after(() => setLanguage('auto'));

  setLanguage('en');
  const enRoot = renderMarkdown('sample', { copy: () => {}, openLink: () => {} });
  const enCopyBtn = findNodes(enRoot, (n) => n.className === 'copy-btn')[0];
  const enCodeHead = findNodes(enRoot, (n) => n.className === 'code-head')[0];
  const enTableWrap = findNodes(enRoot, (n) => n.className === 'md-table')[0];
  const enChecks = findNodes(enRoot, (n) => n.tagName === 'INPUT' && n.type === 'checkbox');
  assert.equal(enCodeHead.children[0].textContent, 'Plain text');
  assert.ok(collectTreeText(enCopyBtn).includes('Copy'));
  assert.equal(enCopyBtn.getAttribute('aria-label'), 'Copy code');
  assert.equal(enTableWrap.getAttribute('aria-label'), 'Table');
  assert.equal(enChecks[0].getAttribute('aria-label'), 'Completed');
  assert.equal(enChecks[1].getAttribute('aria-label'), 'Incomplete');

  setLanguage('zh');
  const zhRoot = renderMarkdown('sample', { copy: () => {}, openLink: () => {} });
  const zhCopyBtn = findNodes(zhRoot, (n) => n.className === 'copy-btn')[0];
  const zhCodeHead = findNodes(zhRoot, (n) => n.className === 'code-head')[0];
  const zhTableWrap = findNodes(zhRoot, (n) => n.className === 'md-table')[0];
  const zhChecks = findNodes(zhRoot, (n) => n.tagName === 'INPUT' && n.type === 'checkbox');
  assert.equal(zhCodeHead.children[0].textContent, '纯文本');
  assert.ok(collectTreeText(zhCopyBtn).includes('复制'));
  assert.equal(zhCopyBtn.getAttribute('aria-label'), '复制代码');
  assert.equal(zhTableWrap.getAttribute('aria-label'), '表格');
  assert.equal(zhChecks[0].getAttribute('aria-label'), '已完成');
  assert.equal(zhChecks[1].getAttribute('aria-label'), '未完成');
});

test('mcp_app/theme.js manages system/light/dark state, localStorage persistence, topbar mount, and clickable #magpie-status', (t) => {
  const themeSource = readFileSync(join(REPO_ROOT, 'mcp_app/theme.js'), 'utf8');
  assert.doesNotMatch(themeSource, /\.\s*innerHTML\b|\[\s*['"]innerHTML['"]\s*\]/);
  t.after(() => setLanguage('auto'));
  setLanguage('en');

  assert.equal(normalizeThemeMode('dark'), 'dark');
  assert.equal(normalizeThemeMode('bogus'), 'system');
  assert.equal(nextThemeMode('system'), 'light');
  assert.equal(nextThemeMode('light'), 'dark');
  assert.equal(nextThemeMode('dark'), 'system');

  const storeMap = new Map();
  const storage = {
    getItem: (k) => (storeMap.has(k) ? storeMap.get(k) : null),
    setItem: (k, v) => { storeMap.set(k, String(v)); },
    removeItem: (k) => { storeMap.delete(k); },
  };
  const matchDark = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
  assert.equal(resolveEffectiveTheme('system', matchDark), 'dark');
  assert.equal(resolveEffectiveTheme('light', matchDark), 'light');

  const tools = makeMockElement('div');
  const langBtn = makeMockElement('button', 'language-toggle');
  const statusDot = makeMockElement('span', 'magpie-status');
  statusDot.dataset.state = 'offline';
  const advanced = makeMockElement('details', 'advanced-settings');
  const gatewayUrl = makeMockElement('input', 'gateway-url');
  tools.append(statusDot, langBtn);

  const byId = {
    'language-toggle': langBtn,
    'magpie-status': statusDot,
    'advanced-settings': advanced,
    'gateway-url': gatewayUrl,
  };
  const doc = makeMockDocument(byId, { '.app-tools': tools });
  doc.getElementById = (id) => {
    if (byId[id]) return byId[id];
    return tools.children.find((c) => c.id === id) || null;
  };

  const navCalls = [];
  const ctrl = mountThemeControls({
    doc,
    storage,
    matchMedia: matchDark,
    navigate: (tab, opts) => navCalls.push({ tab, opts }),
  });

  // Button mounted right before #language-toggle and idempotent on second call.
  const toggleBtn = doc.getElementById('theme-toggle');
  assert.ok(toggleBtn);
  assert.equal(tools.children.indexOf(toggleBtn), tools.children.indexOf(langBtn) - 1);
  assert.equal(ctrl.getMode(), 'system');
  assert.equal(ctrl.getEffective(), 'dark');
  assert.equal(doc.documentElement.getAttribute('data-theme'), null);
  assert.match(toggleBtn.getAttribute('aria-label'), /Switch theme.*System/);

  // Cycle: system -> light -> dark -> system
  toggleBtn.dispatchEvent({ type: 'click' });
  assert.equal(ctrl.getMode(), 'light');
  assert.equal(doc.documentElement.getAttribute('data-theme'), 'light');
  assert.equal(storeMap.get(THEME_STORAGE_KEY), 'light');
  assert.equal(readStoredTheme(storage), 'light');

  toggleBtn.dispatchEvent({ type: 'click' });
  assert.equal(ctrl.getMode(), 'dark');
  assert.equal(doc.documentElement.getAttribute('data-theme'), 'dark');
  assert.equal(storeMap.get(THEME_STORAGE_KEY), 'dark');

  toggleBtn.dispatchEvent({ type: 'click' });
  assert.equal(ctrl.getMode(), 'system');
  assert.equal(doc.documentElement.getAttribute('data-theme'), null);
  assert.equal(storeMap.has(THEME_STORAGE_KEY), false);

  // Language switch updates tooltip cleanly.
  setLanguage('zh');
  ctrl.updateLabels();
  assert.match(toggleBtn.getAttribute('aria-label'), /切换主题.*跟随系统/);

  // Clicking offline #magpie-status navigates to Overview and opens Gateway diagnostics.
  assert.equal(statusDot.getAttribute('role'), 'button');
  assert.equal(statusDot.tabIndex, 0);
  assert.equal(statusDot.classList.contains('is-clickable'), true);
  statusDot.dispatchEvent({ type: 'click' });
  assert.deepEqual(navCalls, [{ tab: 'overview', opts: { focus: true } }]);
  assert.equal(advanced.open, true);
  assert.equal(gatewayUrl.focused, true);

  // Blocked localStorage (opaque iframe) does not throw.
  const brokenStorage = {
    getItem() { throw new Error('SecurityError'); },
    setItem() { throw new Error('SecurityError'); },
    removeItem() { throw new Error('SecurityError'); },
  };
  assert.equal(readStoredTheme(brokenStorage), 'system');
  assert.equal(applyTheme('dark', { doc, storage: brokenStorage }).mode, 'dark');

  ctrl.destroy();
});

test('Live follows sidecar colors after leaving an explicit theme and shares one controller with Console', () => {
  const panel = makeMockElement('div');
  const doc = makeMockDocument({ 'view-console': panel });
  const root = doc.documentElement;
  root.hasAttribute = (key) => key === 'data-sidecar';
  root.style = { getPropertyValue: () => '#fafafa' };
  doc.defaultView = { getComputedStyle: () => ({ backgroundColor: root.getAttribute('data-theme') === 'dark' ? 'rgb(20, 20, 20)' : 'rgb(250, 250, 250)' }) };
  const options = { doc, storage: null, matchMedia: () => ({ matches: true }) };
  const controller = mountThemeControls(options);
  assert.equal(controller, mountThemeControls(options));
  assert.equal(controller.getEffective(), 'light');
  controller.setMode('dark');
  assert.equal(panel.dataset.theme, 'dark');
  controller.setMode('system');
  assert.equal(panel.dataset.theme, 'light');
  assert.equal(root.getAttribute('data-theme'), null);
  controller.destroy();
});

test('console-economics.js surfaces real $USD spend, savings, and baseline in KPIs and recent rows', (t) => {
  assert.equal(fmtUsd({}, null), '—');
  assert.equal(fmtUsd({}, 0), '$0.00');
  assert.equal(fmtUsd({}, 1.234), '$1.23');
  assert.equal(fmtUsd({}, 0.0042), '$0.0042');
  assert.equal(fmtUsd({}, 0.00001), '<$0.0001');
  assert.equal(fmtUsd({ shortCost: (v) => `USD ${v}` }, 2), 'USD 2');

  const prevDoc = globalThis.document;
  t.after(() => {
    globalThis.document = prevDoc;
    setLanguage('auto');
  });
  setLanguage('en');
  globalThis.document = makeMockDocument();

  const dom = {
    'economist-card': makeMockElement('article', 'economist-card'),
    'economist-body': makeMockElement('div', 'economist-body'),
    'economist-mode-badge': makeMockElement('span', 'economist-mode-badge'),
  };
  const ctx = {
    $: (id) => dom[id] || null,
    number: (v) => String(v),
    formatCompactTokens: (v) => `${Math.round(v / 1000)}k`,
    cacheRateText: (v) => `${(v * 100).toFixed(1)}%`,
  };
  const report = {
    range: '7d',
    economist: { enabled: true, mode: 'active' },
    summary: {
      total_decisions: 4,
      by_action: { continue: 3, fork: 1, compact: 0, fresh: 0 },
      total_baseline_cost: 80000,
      total_chosen_cost: 30000,
      total_est_savings_tokens: 50000,
      avg_savings_ratio: 0.625,
      avg_cache_hit_ratio: 0.88,
      total_actual_cached_tokens: 60000,
      total_actual_fresh_tokens: 8000,
      est_cost_usd: 0.045,
      est_savings_usd: 0.095,
      total_baseline_cost_usd: 0.14,
      classifier_calls: 0,
      classifier_fallbacks: 0,
    },
    recent: [
      {
        run_id: 'b'.repeat(32),
        mode: 'active',
        chosen_action: 'continue',
        applied_action: 'continue',
        selected_model: 'codex/gpt-6.2-sol',
        selected_effort: 'medium',
        est_savings_tokens: 20000,
        est_savings_ratio: 0.65,
        actual_cache_hit_ratio: 0.9,
        est_cost_usd: 0.012,
        est_savings_usd: 0.031,
      },
    ],
  };

  renderEconomistTelemetry(ctx, report, { economist: { enabled: true, mode: 'active' } });
  assert.equal(dom['economist-body'].children.length, 4);
  const kpiTexts = dom['economist-body'].children[0].children.map((tile) => collectTreeText(tile));
  assert.ok(kpiTexts.some((txt) => txt.includes('Est. savings (USD)') && txt.includes('$0.10') && txt.includes('$0.04') && txt.includes('$0.14')));

  const recentList = dom['economist-body'].children[3].children[1];
  const recentMetaText = collectTreeText(recentList.children[0]);
  assert.ok(recentMetaText.includes('Cost $0.01'));
  assert.ok(recentMetaText.includes('Saved $0.03'));
});

test('sidecar main.mjs policyRoute covers /api/economics and Wave 2 routes and watches HTML/CSS/JS', () => {
  const source = readFileSync(join(REPO_ROOT, 'plugin/sidecars/gempt_live/main.mjs'), 'utf8');
  const match = source.match(/const policyRoute\s*=\s*(\/[^;]+\/)\.test\(url\.pathname\);/);
  assert.ok(match, 'policyRoute regex must exist in plugin/sidecars/gempt_live/main.mjs');
  const policyRouteRe = new RegExp(match[1].slice(1, -1));

  const requiredRoutes = [
    '/api/overview',
    '/api/summary',
    '/api/token-ratio',
    '/api/state',
    '/api/settings',
    '/api/tier',
    '/api/profiles',
    '/api/economics',
    '/api/live/events',
    '/api/swarm/events',
    '/api/live/approve',
    '/api/live/retry',
    '/api/live/rollback',
    '/api/live/checkpoint-diff',
    '/api/worktree/discard',
    '/api/swarm/add',
  ];
  for (const route of requiredRoutes) {
    assert.equal(policyRouteRe.test(route), true, `policyRoute must match ${route}`);
  }
  for (const excluded of ['/api/ping', '/api/live/runs', '/api/requests', '/api/sessions', '/api/economics/extra']) {
    assert.equal(policyRouteRe.test(excluded), false, `policyRoute must not match ${excluded}`);
  }

  assert.match(source, /core\/assets\/http-ui\/index\.html/);
  assert.match(source, /core\/assets\/http-ui\/styles\.css/);
  assert.match(source, /core\/assets\/http-ui\/app\.js/);
});

test('CSS @scope (.console-host) encapsulates all rules, chart palette is theme-aware, and Wave 2 / narrow styles exist', () => {
  const consoleCss = readFileSync(join(REPO_ROOT, 'magpie_plugin/ui/styles.css'), 'utf8');
  const scopeStart = consoleCss.indexOf('@scope (.console-host)');
  assert.ok(scopeStart >= 0, 'magpie_plugin/ui/styles.css must declare @scope (.console-host)');
  const openBrace = consoleCss.indexOf('{', scopeStart);
  let depth = 0;
  let closeIndex = -1;
  for (let i = openBrace; i < consoleCss.length; i += 1) {
    const ch = consoleCss[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        closeIndex = i;
        break;
      }
    }
  }
  assert.ok(closeIndex > openBrace, '@scope block must be balanced');
  assert.equal(consoleCss.slice(closeIndex + 1).trim(), '', 'No unscoped CSS rules may appear outside @scope (.console-host)');
  const scopedBody = consoleCss.slice(openBrace, closeIndex + 1);
  for (const selector of ['.advanced-settings', '.runner-cli-list', '.economist-card', '.economist-kpis', '--chart-c1', '--chart-c6']) {
    assert.ok(scopedBody.includes(selector), `Expected ${selector} inside @scope (.console-host)`);
  }

  const controllerSrc = readFileSync(join(REPO_ROOT, 'magpie_plugin/ui/modules/console-controller.js'), 'utf8');
  const analyticsSrc = readFileSync(join(REPO_ROOT, 'magpie_plugin/ui/modules/console-activity-analytics.js'), 'utf8');
  assert.match(controllerSrc, /var\(--chart-c1/);
  assert.doesNotMatch(controllerSrc, /#fde047|#67e8f9|#6ee7b7/);
  assert.match(analyticsSrc, /var\(--chart-line/);
  assert.match(analyticsSrc, /var\(--chart-dot/);

  const appCss = readFileSync(join(REPO_ROOT, 'mcp_app/styles.css'), 'utf8');
  for (const token of [
    ':root[data-theme="light"]',
    ':root[data-theme="dark"]',
    '.theme-toggle-btn',
    '.connection-dot.is-clickable',
    '.worktree-drawer',
    '.live-filter-bar',
    '.approval-bar',
    '.shortcut-palette',
    '.collision-banner',
    'textarea.steer-input',
  ]) {
    assert.ok(appCss.includes(token), `Expected ${token} in mcp_app/styles.css`);
  }
});

test('page-assets.mjs drops dead /http.js route while serving core UI assets', async () => {
  assert.equal(await readPageAsset('/http.js'), null);
  const index = await readPageAsset('/');
  const styles = await readPageAsset('/styles.css');
  const app = await readPageAsset('/app.js');
  assert.ok(index?.data?.length > 0);
  assert.ok(styles?.data?.length > 0);
  assert.ok(app?.data?.length > 0);
});

test('mcp_app/build.mjs resolves local node_modules offline without hitting npm and Console HTML fragment is clean', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gempt-build-resolve-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }));

  const nm = join(root, 'node_modules');
  for (const pkg of ['esbuild', 'marked', 'entities']) {
    const dir = join(nm, pkg);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: pkg, version: '1.0.0' }));
  }

  const found = findLocalBuildModules({ rootDir: root, homeDir: root, env: {}, execPath: '' });
  assert.equal(found.ok, true);
  assert.deepEqual(found.missing, []);
  assert.equal(found.packageDirs.esbuild, join(nm, 'esbuild'));
  assert.equal(found.packageDirs.marked, join(nm, 'marked'));
  assert.equal(found.packageDirs.entities, join(nm, 'entities'));

  rmSync(join(nm, 'entities'), { recursive: true, force: true });
  const partial = findLocalBuildModules({ rootDir: root, homeDir: root, env: {}, execPath: '' });
  assert.equal(partial.ok, false);
  assert.deepEqual(partial.missing, ['entities']);

  const overrideNm = join(root, 'override-modules');
  mkdirSync(join(overrideNm, 'entities'), { recursive: true });
  writeFileSync(join(overrideNm, 'entities', 'package.json'), JSON.stringify({ name: 'entities', version: '7.0.1' }));
  const viaEnv = findLocalBuildModules({
    rootDir: root,
    homeDir: root,
    env: { GEMPT_BUILD_NODE_MODULES: overrideNm },
    execPath: '',
  });
  assert.equal(viaEnv.ok, true);
  assert.equal(viaEnv.packageDirs.entities, join(overrideNm, 'entities'));

  const consoleHtml = readFileSync(join(REPO_ROOT, 'magpie_plugin/ui/index.html'), 'utf8');
  const consoleMarkup = consoleHtml.match(/<!-- CONSOLE START -->([\s\S]*?)<!-- CONSOLE END -->/)?.[1].trim();
  assert.ok(consoleMarkup?.startsWith('<div id="view-console" class="console-host">'));
});

test('i18n dictionaries include missing EN translations and package.json wires Wave 1/2 tests', (t) => {
  t.after(() => setLanguage('auto'));
  setLanguage('zh');
  assert.equal(tr('跟随全局'), '跟随全局');
  assert.equal(trAction('跟随全局'), '跟随全局');
  setLanguage('en');
  assert.equal(tr('跟随全局'), 'Following global defaults');
  assert.equal(trAction('跟随全局'), 'Follow global');

  for (const key of ['30天', '正在加载…', '纯文本', '复制代码', '表格', '未完成', '估算节省 (USD)', '文件冲突警告', '等待审批', '丢弃 Worktree']) {
    assert.ok(Object.hasOwn(uiEnglish, key), `Missing EN key in magpie_plugin/ui/i18n.js: ${key}`);
    assert.notEqual(tr(key), key);
  }
  assert.ok(Object.hasOwn(swarmEnglish, '正在加载…'));
  assert.equal(swarmTr('正在加载…'), 'Loading…');

  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
  for (const testFile of [
    'tests/test_overhaul_hygiene.mjs',
    'tests/test_overhaul_economist_failover.mjs',
    'tests/test_overhaul_storage_worktree.mjs',
    'tests/test_overhaul_cli_doctor.mjs',
    'tests/test_overhaul_theme_i18n_sidecar.mjs',
  ]) {
    assert.ok(pkg.scripts.test.includes(testFile), `package.json test script missing ${testFile}`);
  }
  assert.equal(pkg.devDependencies.esbuild, '0.28.2');
  assert.equal(pkg.devDependencies.marked, '18.2.0');
  assert.equal(pkg.devDependencies.entities, '7.0.1');
});
