import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const budgets = [
  ['magpie_plugin/ui/app.js', 1_000],
  ['mcp_app/swarm-ui.js', 950],
  ['magpie_plugin/lib/tools.mjs', 650],
  ['magpie_plugin/ui/modules/console-controller.js', 1_000],
  ['mcp_app/swarm/swarm-controller.js', 950],
];

function lineCount(path) {
  return readFileSync(join(repoRoot, path), 'utf8').trimEnd().split(/\r?\n/).length;
}

test('modular entrypoints stay within their line budgets', () => {
  for (const [path, budget] of budgets) {
    const lines = lineCount(path);
    assert.ok(lines < budget, `${path} has ${lines} lines; expected fewer than ${budget}`);
  }
});

test('build:mcp-app bundles the extracted UI modules cleanly', (t) => {
  const cacheRoot = join(homedir(), '.cache', 'gempt-arch-modularity');
  mkdirSync(cacheRoot, { recursive: true });
  const fixture = mkdtempSync(join(cacheRoot, 'build-'));
  const tempDir = join(fixture, 'tmp');
  mkdirSync(tempDir, { recursive: true });
  t.after(() => rmSync(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }));

  for (const path of ['package.json', 'THIRD_PARTY_LICENSES.txt', 'mcp_app', 'magpie_plugin', 'core']) {
    cpSync(join(repoRoot, path), join(fixture, path), {
      recursive: true,
      dereference: true,
      filter: (candidate) => !/^(?:node_modules|\.git|__pycache__)$/.test(candidate.split(/[\\/]/).at(-1)),
    });
  }

  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const result = spawnSync(npm, ['run', 'build:mcp-app'], {
    cwd: fixture,
    env: { ...process.env, TMPDIR: tempDir, TMP: tempDir, TEMP: tempDir },
    encoding: 'utf8',
    timeout: 180_000,
    maxBuffer: 10 * 1024 * 1024,
    windowsHide: true,
  });
  assert.equal(result.signal, null, result.stderr || result.stdout);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const bundle = readFileSync(join(fixture, 'core', 'assets', 'http-ui', 'app.js'), 'utf8');
  for (const marker of ['FEEDBACK_INTENT', 'token-ratio-card', 'sw-overview-history']) {
    assert.ok(bundle.includes(marker), `built bundle is missing ${marker}`);
  }
});
