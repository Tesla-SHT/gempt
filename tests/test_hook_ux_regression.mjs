import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { hookStatePath } from '../core/config.mjs';
import { metadataSegment } from '../core/hook-diagnostics.mjs';
import { turnQuotas } from '../core/host-fresh.mjs';

async function fixture(t, work_split) {
  const root = mkdtempSync(join(tmpdir(), 'gempt-hook-ux-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'ZCodeProject');
  mkdirSync(join(cwd, '.git'), { recursive: true });
  const config = join(root, 'config.json');
  writeFileSync(config, JSON.stringify({ routing_policy: { work_split } }));
  const server = join(root, 'app-server.json');
  writeFileSync(server, JSON.stringify({ status: 'running', pid: process.pid, ws_url: 'ws://127.0.0.1:1' }));
  const env = { GEMPT_CONFIG: config, GEMPT_SESSIONS_DIR: join(root, 'sessions'), GEMPT_APP_SERVER_STATE: server,
    GEMPT_WORKSPACE_ROOT: cwd, GEMPT_WORKER_CONTEXT: '', GEMPT_RUN_ID: '', GEMPT_AGENT_NAME: '', GEMPT_SWARM_ID: '' };
  for (const [key, value] of Object.entries(env)) {
    const original = process.env[key];
    t.after(() => { if (original === undefined) delete process.env[key]; else process.env[key] = original; });
    process.env[key] = value;
  }
  const { handle } = await import(`../plugin/work_split_hook.mjs?fixture=${encodeURIComponent(root)}`);
  const conversationId = 'hook-ux';
  const run = CommandLine => handle({ cwd, conversationId, workspacePaths: [cwd], turnId: 'one',
    toolCall: { name: 'run_command', args: { CommandLine } } });
  const counts = () => {
    const state = JSON.parse(readFileSync(hookStatePath(config, conversationId), 'utf8'));
    return [state.cmd_count || 0, state.explore_count || 0];
  };
  return { run, counts };
}

const history = 'git -C ~/agent-config log --format="%h %ad %s%n%b" --date=short -n 5 -- scripts';
const diagnostics = ['ls ~/.gemini/antigravity 2>/dev/null', 'echo "---分隔---"', `${history} 2>/dev/null`,
  'ls ~/.gemini/agents 2>/dev/null', 'cat ~/.gemini/settings.json 2>/dev/null || true'].join('; ');

test('git history accepts quoted formats and complete fd/null redirects only', () => {
  for (const redirect of ['2>/dev/null', '2>&1', '1>/dev/null', '>/dev/null', '&>/dev/null', '2>nul', '> /dev/null 2>&1']) {
    assert.equal(metadataSegment(`${history} ${redirect}`), true, redirect);
  }
  assert.equal(metadataSegment("git log --pretty='%h %s'"), true);
  for (const extra of ['-p', '--patch', '-L1,3:a', '--stat', '-Sfoo', '-Gfoo', '"-p"', '2>/dev/null.log',
    '> out.txt', '2>&1file', '2>nul.txt', '$(pwd)', '`pwd`', '<(cat foo)', '>(cat foo)', '"2>/dev/null"']) {
    assert.equal(metadataSegment(`${history} ${extra}`), false, extra);
  }
});

for (const mode of ['copilot', 'balanced']) {
  test(`${mode} diagnostics and host maintenance preserve both counters even at the limit`, async t => {
    const { run, counts } = await fixture(t, mode);
    for (const line of [diagnostics, 'du -sh ~/.gemini && ~/bin/prune-agent-sessions.py',
      '/usr/bin/python3 /home/cvgluser/agent-config/scripts/prune-agent-sessions.py --config /home/cvgluser/agent-config/sessions-retention.json --dry-run',
      'false || : ; printf "%s" ok; df -h; pwd; whoami; id; uname -a; date; which git; command -v git; printenv; env; env -0',
      'crontab -l; journalctl --user -u demo -n 10 --no-pager',
      ...['status', 'list-timers', 'list-units', 'cat', 'is-active'].map(verb => `systemctl --user ${verb} demo`),
      'agentctl status', 'curl "$ANTIGRAVITY_LS_ADDRESS"', 'curl -H "token: ${ANTIGRAVITY_CSRF_TOKEN}"',
      'find ~/.gemini/antigravity -maxdepth 1 -type f', "sed -n '1,5p' ~/.gemini/settings.json"]) {
      assert.equal((await run(line)).decision, 'allow', line);
      assert.deepEqual(counts(), [0, 0], line);
    }
    assert.equal((await run('node a; node b && npm test | cat src/a.js; ls; rg text')).decision, 'allow');
    assert.deepEqual(counts(), [1, 1]);
    const limit = mode === 'copilot' ? 4 : 1;
    for (let index = 1; index < limit; index++) assert.equal((await run('npm test')).decision, 'allow');
    assert.equal((await run(diagnostics)).decision, 'allow');
    assert.equal((await run('du -sh ~/.gemini && /usr/bin/python3 ~/agent-config/scripts/prune-agent-sessions.py')).decision, 'allow');
    for (const line of ['env FOO=1 npm test', 'env npm test', 'env -0 npm test', 'systemctl --user restart demo',
      'journalctl --user --vacuum-time=1d', 'date -s now', 'echo $(pwd)', 'printf `pwd`', 'du <(pwd)',
      'agentctl status && npm test; node build.mjs',
      'pytest tests/ # $ANTIGRAVITY_LS_ADDRESS',
      'curl -o out.txt "$ANTIGRAVITY_LS_ADDRESS"',
      './agentctl status',
      'python3 ./prune-agent-sessions.py']) {
      assert.match((await run(line)).reason, new RegExp(`Attempt ${limit + 1} .*limit ${limit}`), line);
    }
    const exploreBefore = counts()[1];
    assert.equal((await run('rg secret src/ # $ANTIGRAVITY_CSRF_TOKEN')).decision, 'allow');
    assert.equal(counts()[1], exploreBefore + 1, 'rg with ANTIGRAVITY_CSRF_TOKEN comment must charge explore_count');
    const readLimit = turnQuotas({ profile: mode, status: 'no_data' }).workspace_reads;
    if (readLimit !== null) {
      while (counts()[1] < readLimit) assert.equal((await run('rg text')).decision, 'allow');
      assert.match((await run('rg secret src/ # $ANTIGRAVITY_CSRF_TOKEN')).reason, new RegExp(`Attempt ${readLimit + 1} .*limit ${readLimit}`));
    }
  });
}

test('balanced checks every write target before granting diagnostic or host exemptions', async t => {
  const { run } = await fixture(t, 'balanced');
  for (const line of ['echo hi > src/a.js', 'ls /repo > out.txt', 'true; agentctl status 2>/dev/null && echo hi >src/a.js',
    'curl "$ANTIGRAVITY_LS_ADDRESS" > src/a.js', 'git log --pretty="%h %s" 2>/dev/null > src/a.js']) {
    assert.match((await run(line)).reason, /Write Gate/, line);
  }
});

test('copilot charges redirected commands and retains the profile budget when under target', async t => {
  const { run, counts } = await fixture(t, 'copilot');
  await run('ls /repo > out.txt');
  assert.deepEqual(counts(), [0, 1]);
  await run('echo hi > src/a.js');
  assert.deepEqual(counts(), [1, 1]);
  const quotas = turnQuotas({ profile: 'copilot', status: 'under_target' });
  assert.deepEqual([quotas.non_metadata_commands, quotas.workspace_reads], [4, 8]);
});

for (const mode of ['delegate', 'autopilot']) {
  test(`${mode} keeps the strict shell gate`, async t => {
    const { run } = await fixture(t, mode);
    for (const line of [diagnostics, 'git status 2>/dev/null', 'echo hi', 'du -sh .', 'env', 'agentctl status',
      'prune-agent-sessions.py', '/usr/bin/python3 /home/cvgluser/agent-config/scripts/prune-agent-sessions.py',
      'curl "$ANTIGRAVITY_LS_ADDRESS"', 'echo hi > src/a.js']) {
      assert.equal((await run(line)).decision, 'deny', line);
    }
  });
}
