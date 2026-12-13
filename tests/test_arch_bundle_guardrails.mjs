import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { installAgy } from '../core/agy-install.mjs';
import { agyInstallPaths } from '../core/bundle-paths.mjs';
import { resolvePath } from '../core/state.mjs';
import { BUNDLE_PARITY_FILES, verifyInstalledBundleParity } from '../scripts/sync-local.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const REAL_HOME = userInfo().homedir;
const CACHE_ROOT = join(REAL_HOME, '.cache');

function cacheFixture(t, prefix) {
  mkdirSync(CACHE_ROOT, { recursive: true });
  const root = mkdtempSync(join(CACHE_ROOT, prefix));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 }));
  return root;
}

function sourceFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.isFile() && /\.(?:mjs|js)$/.test(entry.name) ? [path] : [];
  });
}

test('core and magpie_plugin never import the source plugin tree', () => {
  const violations = [];
  for (const base of ['core', 'magpie_plugin']) {
    for (const file of sourceFiles(join(ROOT, base))) {
      const source = readFileSync(file, 'utf8');
      for (const match of source.matchAll(/['"]((?:\.\.\/){1,2}plugin\/[^'"]+)['"]/g)) {
        violations.push(`${relative(ROOT, file)}: ${match[1]}`);
      }
    }
  }
  assert.deepEqual(violations, []);
});

test('agyInstallPaths resists only genuine Step runner HOME overrides', () => {
  const stepHome = join(REAL_HOME, '.cache', 'gempt-test', 'step-home');
  assert.deepEqual(agyInstallPaths(undefined, undefined, { HOME: stepHome }), {
    target: resolvePath(join(REAL_HOME, '.gemini', 'config', 'plugins', 'gempt')),
    binDir: resolvePath(join(REAL_HOME, 'bin')),
  });
  const explicit = join(REAL_HOME, '.cache', 'gempt-explicit-target');
  assert.equal(agyInstallPaths(explicit, undefined, { HOME: stepHome }).target, resolvePath(explicit));
  assert.equal(agyInstallPaths(undefined, undefined, { HOME: stepHome, GEMPT_AGY_PLUGIN_DIR: explicit }).target, resolvePath(explicit));
  for (const HOME of [
    join(REAL_HOME, '.cache', 'gempt-worker'),
    join(REAL_HOME, '.cache', 'custom-home'),
    '/home/cvgluser/.cache/gempt-test-tmp/foo',
  ]) {
    assert.deepEqual(agyInstallPaths(undefined, undefined, { HOME }), {
      target: resolvePath(join(HOME, '.gemini', 'config', 'plugins', 'gempt')),
      binDir: resolvePath(join(HOME, 'bin')),
    });
  }
});

test('installed bundle parity verifies required files and rejects SHA-256 drift', (t) => {
  const root = cacheFixture(t, 'gempt-bundle-parity-');
  const target = join(root, 'installed-plugin');
  for (const file of BUNDLE_PARITY_FILES) {
    const destination = join(target, 'runtime', file);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(join(ROOT, file), destination);
  }
  assert.deepEqual(verifyInstalledBundleParity(target, {}).files, [...BUNDLE_PARITY_FILES]);
  appendFileSync(join(target, 'runtime', 'core/assets/http-ui/app.js'), '\n// drift\n');
  assert.throws(() => verifyInstalledBundleParity(target, {}),
    /parity check failed[\s\S]*core\/assets\/http-ui\/app\.js/);
});

test('sidecar transport injects workspaceUris into every API request', async () => {
  const source = readFileSync(join(ROOT, 'mcp_app/http-entry.js'), 'utf8')
    .replace(/^(?:import|export) .*;\r?\n/gm, '');
  const requests = [];
  let sendRequest;
  let mountedSidecar;
  let workspaceListener;
  const fetchPage = async (url, options) => {
    requests.push({ url, options });
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const bridge = {
    conversationId: 'conversation',
    ui: {},
    fetch: fetchPage,
    onWorkspaceChange(listener) { workspaceListener = listener; },
  };
  const document = {
    documentElement: { dataset: { settingsKey: 'settings-key' }, hasAttribute: () => true },
    querySelector: () => null,
    getElementById: () => ({ textContent: '', hidden: false, setAttribute() {} }),
  };
  runInNewContext(source, {
    window: { sidecar: bridge },
    self: { origin: 'null' },
    location: { search: '?token=token', href: 'file:///sidecar/', hash: '' },
    history: { replaceState() {} },
    document,
    URLSearchParams,
    AbortController,
    AbortSignal: {},
    setTimeout,
    clearTimeout,
    console,
    fetch: fetchPage,
    tr: (key) => key,
    syncQueryDeepLinkToHash: () => null,
    createHttpTransport(_key, fetch) {
      sendRequest = fetch;
      return {};
    },
    mountLive({ sidecar }) { mountedSidecar = sidecar; },
  }, { filename: join(ROOT, 'mcp_app/http-entry.js') });

  await sendRequest('./api/summary', {});
  mountedSidecar.onWorkspaceChange(() => {});
  workspaceListener(['file:///workspace/']);
  await sendRequest('./api/summary', {});
  await sendRequest('./api/live/runs?scope=all', {});
  await sendRequest('./api/health', { body: JSON.stringify({ probe: true }) });
  assert.deepEqual(requests.map(({ options }) => JSON.parse(options.body).workspaceUris), [
    [],
    ['file:///workspace/'],
    ['file:///workspace/'],
    ['file:///workspace/'],
  ]);
});

test('installed bundle cold-boots the page API and sidecar with empty stderr', { timeout: 60_000 }, async (t) => {
  const sdk = join(REAL_HOME, '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'index.mjs');
  if (!existsSync(sdk)) return t.skip('Antigravity Sidecar SDK is unavailable');
  const root = cacheFixture(t, 'gempt-bundle-cold-boot-');
  const target = join(root, 'installed-plugin');
  const binDir = join(root, 'bin');
  const env = {
    ...process.env,
    HOME: REAL_HOME,
    USERPROFILE: REAL_HOME,
    GEMPT_RUN_ID: '',
    GEMPT_SWARM_ID: '',
    GEMPT_AGENT_NAME: '',
    GEMPT_WORKER_CONTEXT: '',
    GEMPT_CONFIG: join(root, 'config.json'),
    GEMPT_SESSIONS_DIR: join(root, 'sessions'),
    GEMPT_AGY_BRAIN_DIR: join(root, 'brain'),
    GEMPT_APP_SERVER_STATE: join(root, 'app-server.json'),
    MAGPIE_CONFIG_DIR: join(root, 'magpie'),
    MAGPIE_ADDR: 'http://127.0.0.1:0',
    ANTIGRAVITY_CSRF_TOKEN: '',
    ANTIGRAVITY_LS_ADDRESS: '',
  };
  const installed = await installAgy({ target, binDir, env });
  assert.equal(installed.plugin_installed, true);
  assert.deepEqual(verifyInstalledBundleParity(target, env).files, [...BUNDLE_PARITY_FILES]);

  const pageApiUrl = pathToFileURL(join(target, 'runtime', 'magpie_plugin', 'lib', 'page-api.mjs'));
  pageApiUrl.searchParams.set('cold-boot', randomBytes(8).toString('hex'));
  const pageApi = await import(pageApiUrl.href);
  assert.equal(typeof pageApi.dispatchPageApi, 'function');

  const sidecarEntry = join(target, 'sidecars', 'gempt_live', 'main.mjs');
  const child = spawn(process.execPath, [sidecarEntry], {
    cwd: dirname(sidecarEntry),
    env: {
      ...env,
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:0',
      ANTIGRAVITY_CSRF_TOKEN: 'fixture',
      ANTIGRAVITY_PROJECT_ID: 'bundle-guardrails',
      ANTIGRAVITY_CONVERSATION_ID: 'bundle-guardrails',
      ANTIGRAVITY_SIDECAR_WEB_PORT: '0',
      ANTIGRAVITY_SIDECAR_UI_TOKEN: randomBytes(24).toString('hex'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const exited = once(child, 'exit');
  let scanner;
  try {
    scanner = createInterface({ input: child.stdout });
    const linePromise = once(scanner, 'line', { signal: AbortSignal.timeout(15_000) });
    const exitPromise = exited.then(([code, signal]) => {
      throw new Error(`sidecar exited before listening (code=${code}, signal=${signal})\n${stderr}`);
    });
    const [line] = await Promise.race([linePromise, exitPromise]);
    assert.match(line, /\[sidecar\] listening on 127\.0\.0\.1:\d+/);
    await sleep(100);
    assert.equal(stderr, '');
    const port = line.match(/127\.0\.0\.1:(\d+)/)[1];
    const response = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /id="view-console"/);
    assert.equal(stderr, '');
  } finally {
    scanner?.close();
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await Promise.race([exited, sleep(2000)]);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
});
