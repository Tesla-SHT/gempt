import { execFile, spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, lstatSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { agyInstallPaths, resolveHomeDir } from './bundle-paths.mjs';
import {
  GEMPT_VERSION, getExecutionConfig, hasRuntimeConfig, readJsonSafe,
  readPluginMcpToolsOption, readPluginOptions, resolveConfigPath,
  resolveMagpieConfigDir, resolveSessionsDir,
} from './config.mjs';
import { compactRunsDatabase } from './db-compact.mjs';
import { formatBytes } from './cli-format.mjs';
import { defaultGatewayFromEnv, findMagpieCli, probeMagpie, resolveExcludedTokens, resolveMagpieApiKey } from './magpie.mjs';
import { resolveRunDbPath } from './run-store.mjs';
import { findExecutable, resolveExecutableInvocation } from './runners/detect.mjs';
import { detectAvailableRunners } from './runners/registry.mjs';
import { listActiveRoster } from './runs.mjs';
import { resolvePath } from './state.mjs';
import { resolveSwarmDbPath } from './swarm-bus.mjs';
import { pruneWorktreeMetadata, worktreesRoot } from './worktrees.mjs';
import { pidAlive } from '../magpie_plugin/lib/app-server-process.mjs';
import { detectClients } from '../magpie_plugin/lib/backend.mjs';

export const MIN_NODE_VERSION = [22, 13, 0];
const DEFAULT_CONSOLE_PORT = 3498;
const STALE_CURSOR_MS = 7 * 24 * 3600 * 1000;
const STALE_LOCK_MS = 120_000;
const AUTO_COMPACT_THRESHOLD_BYTES = 10 * 1024 * 1024;

export function parseSemver(raw) {
  const match = String(raw || '').trim().replace(/^v/i, '').match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareSemver(left, right) {
  for (let i = 0; i < 3; i++) {
    const diff = (left[i] || 0) - (right[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function sqliteBytes(dbPath) {
  let total = 0;
  for (const suffix of ['', '-wal', '-shm']) {
    total += statSync(`${dbPath}${suffix}`, { throwIfNoEntry: false })?.size || 0;
  }
  return total;
}

function readLockPid(lockPath) {
  try {
    const raw = readFileSync(lockPath, 'utf8').trim();
    if (!raw) return null;
    if (/^\d+$/.test(raw)) return Number(raw);
    const parsed = JSON.parse(raw);
    const pid = Number(parsed?.pid);
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function isStaleLockFile(lockPath, nowMs = Date.now()) {
  const st = statSync(lockPath, { throwIfNoEntry: false });
  if (!st || !st.isFile()) return false;
  const pid = readLockPid(lockPath);
  if (pid && !pidAlive(pid)) return true;
  if (pid && pid === process.pid) return false;
  return nowMs - st.mtimeMs > STALE_LOCK_MS;
}

export function resolveLiveConsoleInfo({ configPath, magpieConfigDir, env = process.env } = {}) {
  const resolvedConfig = resolveConfigPath(configPath);
  const configDir = dirname(resolvedConfig);
  const resolvedMagpieDir = resolveMagpieConfigDir(magpieConfigDir);

  let activeIpc = null;
  try {
    for (const entry of readdirSync(configDir, { withFileTypes: true })) {
      if (!entry.isFile() || !/^page-server-\d+\.ipc$/.test(entry.name)) continue;
      const ipc = readJsonSafe(join(configDir, entry.name));
      if (ipc?.service === 'gempt-magpie-plugin' && Number.isInteger(ipc.port) && ipc.port > 0 && ipc.port <= 65535 && pidAlive(ipc.pid)) {
        activeIpc = ipc;
        break;
      }
    }
  } catch { /* ignore */ }

  const pluginPort = Number(readPluginOptions(resolvedMagpieDir)?.port);
  const envPort = Number(env.GEMPT_MAGPIE_PLUGIN_PORT);
  const port = activeIpc?.port
    || (Number.isInteger(pluginPort) && pluginPort > 0 && pluginPort <= 65535 ? pluginPort : null)
    || (Number.isInteger(envPort) && envPort > 0 && envPort <= 65535 ? envPort : null)
    || DEFAULT_CONSOLE_PORT;

  return {
    port,
    url: `http://127.0.0.1:${port}/`,
    ipc_pid: activeIpc?.pid || null,
    ipc_detected: Boolean(activeIpc),
  };
}

export async function probeLiveConsole(url, timeoutMs = 500) {
  const pingUrl = `${String(url).replace(/\/+$/, '')}/api/ping`;
  try {
    const res = await fetch(pingUrl, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
    await res.body?.cancel();
    return { reachable: res.ok, status: res.status };
  } catch (error) {
    return { reachable: false, error: error?.message || 'unreachable' };
  }
}

function probeBinaryVersion(binPath, { env = process.env, platform = process.platform, timeoutMs = 1500 } = {}) {
  return new Promise((resolveProbe) => {
    try {
      const invocation = resolveExecutableInvocation(binPath, { env, platform });
      execFile(invocation.command, invocation.buildArgs(['--version']), {
        env,
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 256 * 1024,
        windowsHide: true,
        ...invocation.options,
      }, (error, stdout, stderr) => {
        const text = `${stdout || ''}\n${stderr || ''}`.trim();
        const firstLine = text.split(/\r?\n/).map((line) => line.trim()).find(Boolean) || '';
        const semver = firstLine.match(/\b\d+\.\d+\.\d+(?:[-+][\w.-]+)?\b/)?.[0] || firstLine.slice(0, 48);
        if (error && !semver) {
          resolveProbe({ ok: false, version: '', error: error.killed ? 'timed out' : (firstLine || error.message) });
          return;
        }
        resolveProbe({ ok: !error || Boolean(semver), version: semver, raw: firstLine });
      });
    } catch (error) {
      resolveProbe({ ok: false, version: '', error: error.message });
    }
  });
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasHelpToken(text, token) {
  const re = new RegExp(`(?:^|[\\s,:|(\\["'])${escapeRegExp(token)}(?=$|[\\s,:|)\\]"'=])`);
  return re.test(text);
}

function probeCliHelp(binPath, { env = process.env, platform = process.platform, timeoutMs = 5000 } = {}) {
  return new Promise((resolveProbe) => {
    try {
      const invocation = resolveExecutableInvocation(binPath, { env, platform });
      execFile(invocation.command, invocation.buildArgs(['--help']), {
        env,
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 512 * 1024,
        windowsHide: true,
        ...invocation.options,
      }, (error, stdout, stderr) => {
        const text = `${stdout || ''}\n${stderr || ''}`.trim();
        if (error?.killed) {
          resolveProbe({ ok: false, text: '', error: 'timed out' });
          return;
        }
        if (error && !/\b(?:usage|options|commands|subcommands|--help)\b/i.test(text)) {
          resolveProbe({ ok: false, text: '', error: error.message });
          return;
        }
        resolveProbe({ ok: text.length > 0, text, error: text.length > 0 ? null : 'empty --help output' });
      });
    } catch (error) {
      resolveProbe({ ok: false, text: '', error: error.message });
    }
  });
}

export const CLI_CONTRACT_SPECS = {
  codex: {
    required: ['app-server', 'exec'],
    optional: ['resume', 'fork'],
  },
  claude: {
    required: ['--print', '--output-format', '--resume', '--permission-mode'],
    optional: ['--json-schema'],
  },
  gemini: {
    required: ['--output-format', '--resume', '--approval-mode'],
    optional: ['--prompt'],
  },
  opencode: {
    required: ['serve', 'run'],
    optional: ['session'],
  },
  pi: {
    required: ['--mode', '--print'],
    optional: ['--session', '--thinking'],
  },
};

export async function runCliContractChecks({
  runners = null,
  configData = null,
  env = process.env,
  platform = process.platform,
  timeoutMs = 5000,
  probeHelpFn = probeCliHelp,
} = /** @type {Record<string, any>} */ ({})) {
  const detected = Array.isArray(runners) ? runners : detectAvailableRunners(configData || {}, env);
  const targets = detected.filter((r) => (r.available || r.status === 'ready' || r.status === 'unauthenticated') && r.status !== 'unsupported' && r.path && Object.hasOwn(CLI_CONTRACT_SPECS, r.id));
  const results = await Promise.all(targets.map(async (r) => {
    const spec = CLI_CONTRACT_SPECS[r.id];
    const probed = await probeHelpFn(r.path, { env, platform, timeoutMs, id: r.id });
    if (!probed?.ok) {
      return {
        id: r.id,
        path: r.path,
        status: 'fail',
        missing_required: [...spec.required],
        missing_optional: [],
        error: probed?.error || 'help probe failed',
      };
    }
    const text = String(probed.text || '');
    const missingRequired = spec.required.filter((token) => !hasHelpToken(text, token));
    const missingOptional = (spec.optional || []).filter((token) => !hasHelpToken(text, token));
    const status = missingRequired.length > 0 ? 'fail' : (missingOptional.length > 0 ? 'warn' : 'pass');
    return {
      id: r.id,
      path: r.path,
      status,
      missing_required: missingRequired,
      missing_optional: missingOptional,
      error: null,
    };
  }));

  const failCount = results.filter((r) => r.status === 'fail').length;
  const warnCount = results.filter((r) => r.status === 'warn').length;
  const passCount = results.filter((r) => r.status === 'pass').length;
  const status = results.length === 0 ? 'skip' : (failCount > 0 ? 'fail' : (warnCount > 0 ? 'warn' : 'pass'));
  const details = results.map((r) => {
    if (r.error) return `${r.id}: FAIL (${r.error})`;
    if (r.missing_required.length) return `${r.id}: FAIL missing required flags: ${r.missing_required.join(', ')}`;
    if (r.missing_optional.length) return `${r.id}: WARN missing optional flags: ${r.missing_optional.join(', ')}`;
    return `${r.id}: PASS (${CLI_CONTRACT_SPECS[r.id].required.join(', ')})`;
  });
  return {
    id: 'cli_contracts',
    title: 'CLI Contract Audit (zero-token --help)',
    status,
    summary: results.length === 0
      ? 'no supported runner CLIs installed to audit'
      : `${passCount} pass, ${warnCount} warn, ${failCount} fail (${results.length} audited, 0 tokens)`,
    details,
    ...(failCount > 0 ? { hint: 'Upgrade the failing runner CLI(s) whose --help contract drifted from GemPT expectations' } : {}),
    data: {
      audited: results.length,
      pass: passCount,
      warn: warnCount,
      fail: failCount,
      runners: results,
    },
  };
}

const RUNNER_AUTH_SPECS = {
  codex: {
    envVars: ['OPENAI_API_KEY', 'CODEX_API_KEY'],
    files: (home, configDir) => [join(home, '.codex', 'auth.json'), join(configDir, 'codex-home', 'auth.json')],
    magpieRouted: true,
    loginHint: 'Run `codex login` or connect Codex in Magpie',
  },
  opencode: {
    envVars: ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'OPENCODE_API_KEY'],
    files: (home) => [join(home, '.local', 'share', 'opencode', 'auth.json'), join(home, '.config', 'opencode', 'auth.json')],
    magpieRouted: true,
    loginHint: 'Run `opencode auth login` or start local Magpie gateway',
  },
  claude: {
    envVars: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
    files: (home) => [join(home, '.claude', '.credentials.json'), join(home, '.claude.json')],
    magpieRouted: true,
    loginHint: 'Run `claude login` or start local Magpie gateway',
  },
  gemini: {
    envVars: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
    files: (home) => [join(home, '.gemini', 'oauth_creds.json'), join(home, '.gemini', 'google_accounts.json')],
    magpieRouted: true,
    loginHint: 'Run `gemini` to sign in, set GEMINI_API_KEY, or start Magpie',
  },
  pi: {
    envVars: ['PI_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY'],
    files: (home) => [join(home, '.pi', 'agent', 'auth.json'), join(home, '.pi', 'auth.json')],
    magpieRouted: true,
    loginHint: 'Configure Pi auth or start local Magpie gateway',
  },
  step: {
    envVars: ['STEP_API_KEY', 'STEPFUN_API_KEY', 'OPENAI_API_KEY'],
    files: (home) => [join(home, '.stepcode', 'agent', 'auth.json'), join(home, '.stepcode', 'config.json')],
    magpieRouted: true,
    loginHint: 'Run `step` to login, set STEP_API_KEY, or start Magpie',
  },
  acp: {
    envVars: ['ACP_API_KEY', 'OPENAI_API_KEY'],
    files: () => [],
    magpieRouted: true,
    loginHint: 'Configure execution.cli_paths.acp and credentials',
  },
  cursor: {
    envVars: ['CURSOR_API_KEY'],
    files: (home) => [join(home, '.cursor', 'cli-config.json'), join(home, '.config', 'cursor', 'auth.json')],
    magpieRouted: false,
    loginHint: 'Run `cursor-agent login` or export CURSOR_API_KEY',
  },
  kimi: {
    envVars: ['KIMI_API_KEY', 'MOONSHOT_API_KEY'],
    files: (home) => [join(home, '.kimi', 'config.toml'), join(home, '.kimi', 'credentials.json')],
    magpieRouted: false,
    loginHint: 'Run `kimi login` or export KIMI_API_KEY',
  },
  grok: {
    envVars: ['XAI_API_KEY', 'GROK_API_KEY'],
    files: (home) => [join(home, '.grok', 'user-settings.json')],
    magpieRouted: false,
    loginHint: 'Export XAI_API_KEY or GROK_API_KEY',
  },
  kilo: {
    envVars: ['KILO_API_KEY', 'KILOCODE_API_KEY', 'OPENAI_API_KEY'],
    files: (home) => [join(home, '.kilocode', 'auth.json'), join(home, '.kilo', 'auth.json')],
    magpieRouted: true,
    loginHint: 'Run `kilo auth` or start local Magpie gateway',
  },
  copilot: {
    envVars: ['GITHUB_TOKEN', 'GH_TOKEN', 'COPILOT_GITHUB_TOKEN'],
    files: (home) => [join(home, '.config', 'github-copilot', 'hosts.json'), join(home, '.config', 'gh', 'hosts.yml')],
    magpieRouted: false,
    loginHint: 'Run `copilot auth login` or export GITHUB_TOKEN',
  },
  qoder: {
    envVars: ['QODER_API_KEY'],
    files: (home) => [join(home, '.qoder', 'config.json'), join(home, '.qoder', 'auth.json')],
    magpieRouted: false,
    loginHint: 'Run `qodercli login` or export QODER_API_KEY',
  },
};

function checkRunnerAuth(id, { env, home, configDir, magpieReachable, magpieCodexReady }) {
  const spec = RUNNER_AUTH_SPECS[id] || { envVars: [], files: () => [], magpieRouted: false, loginHint: `Authenticate ${id}` };
  const matchedEnv = spec.envVars.find((key) => String(env[key] || '').trim().length > 0);
  if (matchedEnv) return { authenticated: true, note: `env:${matchedEnv}` };
  const matchedFile = spec.files(home, configDir).find((file) => existsSync(file));
  if (matchedFile) return { authenticated: true, note: 'local auth' };
  if (id === 'codex' && magpieCodexReady) return { authenticated: true, note: 'via Magpie Codex' };
  if (spec.magpieRouted && magpieReachable) return { authenticated: true, note: 'via Magpie' };
  return { authenticated: false, note: 'unauthenticated', loginHint: spec.loginHint };
}

function defaultListProcesses(platform = process.platform) {
  if (platform === 'win32') return [];
  const res = spawnSync('ps', ['-eo', 'pid=,ppid=,rss=,args='], {
    encoding: 'utf8',
    timeout: 2000,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (res.status !== 0 || !res.stdout) return [];
  const rows = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+([\s\S]+)$/);
    if (!match) continue;
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      rssKb: Number(match[3]),
      args: match[4],
    });
  }
  return rows;
}

function detectOrphanOpenCode({ env = process.env, platform = process.platform, listProcesses = defaultListProcesses } = {}) {
  const poolDir = resolve(env.GEMPT_OPENCODE_POOL_DIR?.trim() || join(tmpdir(), 'gempt-opencode-pool'));
  const poolOrphans = [];
  const seenPids = new Set();
  const idleLimitMs = Math.max(1000, Number(env.GEMPT_OPENCODE_POOL_IDLE_MS) || 300_000);
  try {
    for (const name of readdirSync(poolDir)) {
      if (!name.endsWith('.json')) continue;
      const entry = readJsonSafe(join(poolDir, name));
      if (!entry?.pid) continue;
      const alive = pidAlive(entry.pid);
      const ownerDead = entry.owner_pid ? !pidAlive(entry.owner_pid) : false;
      const idleMs = Date.now() - Number(entry.last_used_at || 0);
      if (alive && (ownerDead || idleMs > idleLimitMs)) {
        seenPids.add(entry.pid);
        poolOrphans.push({ pid: entry.pid, ppid: entry.owner_pid || 1, rss_mb: 0, source: 'pool' });
      }
    }
  } catch { /* pool dir absent */ }

  let procRows = [];
  try { procRows = listProcesses(platform) || []; } catch { procRows = []; }
  const liveOrphans = [];
  let totalRssKb = 0;
  for (const row of procRows) {
    if (!/\bopencode\b[^\n]*\bserve\b/i.test(row.args || '')) continue;
    if (row.ppid === 1 || seenPids.has(row.pid)) {
      seenPids.add(row.pid);
      totalRssKb += row.rssKb || 0;
      liveOrphans.push({
        pid: row.pid,
        ppid: row.ppid,
        rss_mb: Number(((row.rssKb || 0) / 1024).toFixed(1)),
        source: row.ppid === 1 ? 'ppid=1' : 'pool',
      });
    }
  }
  for (const p of poolOrphans) {
    if (!liveOrphans.some((item) => item.pid === p.pid)) liveOrphans.push(p);
  }
  return {
    count: liveOrphans.length,
    total_rss_mb: Number((totalRssKb / 1024).toFixed(1)),
    pids: liveOrphans.map((p) => p.pid),
    processes: liveOrphans,
  };
}

function defaultRunIcacls(targetPath, env = process.env) {
  const icacls = join(env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe');
  const res = spawnSync(icacls, [targetPath], { encoding: 'utf8', timeout: 3000, windowsHide: true });
  return { status: res.status ?? 1, stdout: res.stdout || '', stderr: res.stderr || '' };
}

function checkWindowsSandboxAcl({ platform, configPath, env, runIcacls = defaultRunIcacls }) {
  if (platform !== 'win32') {
    return {
      id: 'windows_sandbox_acl',
      title: 'Windows Sandbox ACL',
      status: 'skip',
      summary: `not applicable on ${platform}`,
      details: [],
    };
  }
  const configDir = dirname(resolveConfigPath(configPath));
  const candidates = [];
  const privateCodexHome = env.GEMPT_CODEX_HOME?.trim() || join(configDir, 'codex-home');
  candidates.push(join(privateCodexHome, '.sandbox-bin'));
  if (env.USERPROFILE) {
    const userSandbox = join(env.USERPROFILE, '.codex', '.sandbox-bin');
    if (userSandbox.toLowerCase() !== candidates[0].toLowerCase()) candidates.push(userSandbox);
  }
  const existing = candidates.filter((p) => existsSync(p));
  if (!existing.length) {
    return {
      id: 'windows_sandbox_acl',
      title: 'Windows Sandbox ACL',
      status: 'pass',
      summary: 'no .sandbox-bin directories present yet',
      details: [],
    };
  }
  const locked = [];
  const details = [];
  for (const dir of existing) {
    const res = runIcacls(dir, env);
    const out = `${res.stdout}\n${res.stderr}`;
    const hasDeny = /\(DENY\)|:\(N\)|:\(D[,)]/i.test(out);
    const accessDenied = res.status !== 0 || /Access is denied|拒绝访问/i.test(out);
    if (hasDeny || accessDenied) {
      const repair = `icacls "${dir}" /grant "%USERNAME%:(OI)(CI)F" /t`;
      locked.push({ path: dir, repair_command: repair, reason: accessDenied ? 'access denied' : 'restrictive DENY ACL detected' });
      details.push(`${dir}: ${accessDenied ? 'access denied' : 'restrictive DENY ACL detected'}`);
    } else {
      details.push(`${dir}: ACL OK`);
    }
  }
  if (locked.length) {
    return {
      id: 'windows_sandbox_acl',
      title: 'Windows Sandbox ACL',
      status: 'warn',
      summary: `${locked.length} .sandbox-bin path(s) have restrictive ACLs`,
      details,
      hint: locked[0].repair_command,
      locked_paths: locked,
    };
  }
  return {
    id: 'windows_sandbox_acl',
    title: 'Windows Sandbox ACL',
    status: 'pass',
    summary: `${existing.length} .sandbox-bin path(s) readable`,
    details,
  };
}

export async function runDoctor({
  configPath,
  sessionsDir,
  magpieConfigDir,
  antigravityPluginDir,
  agyBinDir,
  cwd = process.cwd(),
  fix = false,
  compact = false,
  check = false,
  probeTimeoutMs = 1500,
  env = process.env,
  platform = process.platform,
  nodeVersion = process.versions.node,
  probeVersionFn = probeBinaryVersion,
  probeHelpFn = probeCliHelp,
  listProcesses = defaultListProcesses,
  runIcacls = defaultRunIcacls,
  probeGatewayFn = probeMagpie,
  probeConsoleFn = probeLiveConsole,
} = {}) {
  const startedAt = Date.now();
  const resolvedConfigPath = resolveConfigPath(configPath);
  const resolvedSessionsDir = resolveSessionsDir(sessionsDir || env.GEMPT_SESSIONS_DIR);
  const resolvedMagpieDir = resolveMagpieConfigDir(magpieConfigDir || env.MAGPIE_CONFIG_DIR);
  const home = resolveHomeDir(env);
  const checks = [];
  const fixesApplied = [];
  const manualRemediations = [];
  const addManual = (title, command) => {
    if (!manualRemediations.some((item) => item.command === command)) {
      manualRemediations.push({ title, command });
    }
  };

  // 1. Node.js >= 22.13.0 & Git availability
  const parsedNode = parseSemver(nodeVersion);
  const nodeOk = Boolean(parsedNode && compareSemver(parsedNode, MIN_NODE_VERSION) >= 0);
  const gitRes = spawnSync('git', ['--version'], { env, encoding: 'utf8', timeout: 3000, windowsHide: true });
  const gitOk = gitRes.status === 0 && !gitRes.error;
  const gitVersion = gitOk ? String(gitRes.stdout || '').trim() : '';
  checks.push({
    id: 'node_git',
    title: 'Node.js & Git',
    status: nodeOk && gitOk ? 'pass' : 'fail',
    summary: `Node v${nodeVersion} ${nodeOk ? '(OK)' : `(requires >=${MIN_NODE_VERSION.join('.')})`}, ${gitOk ? gitVersion : 'git missing'}`,
    details: [
      `Node.js: v${nodeVersion} (required >=${MIN_NODE_VERSION.join('.')})`,
      `Git: ${gitOk ? gitVersion : 'not found on PATH'}`,
    ],
    ...(!nodeOk ? { hint: 'Upgrade Node.js to >=22.13.0 (e.g. via nvm/fnm/volta or nodejs.org)' } : {}),
    ...(nodeOk && !gitOk ? { hint: 'Install Git and ensure `git` is on PATH' } : {}),
    data: { node_version: nodeVersion, node_ok: nodeOk, git_ok: gitOk, git_version: gitVersion },
  });
  if (!nodeOk) addManual('Upgrade Node.js', 'nvm install 22 && nvm use 22');
  if (!gitOk) addManual('Install Git', 'https://git-scm.com/downloads');

  // 2. GemPT config & sessions directory health
  const configExists = existsSync(resolvedConfigPath);
  let configData = null;
  let configParseError = '';
  if (configExists) {
    try {
      const parsed = JSON.parse(readFileSync(resolvedConfigPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) configData = parsed;
      else configParseError = 'config.json must be a JSON object';
    } catch (error) {
      configParseError = error.message;
    }
  }
  const configured = hasRuntimeConfig(configData);
  const sessionsExists = existsSync(resolvedSessionsDir);
  let sessionsWritable = false;
  if (sessionsExists) {
    try {
      accessSync(resolvedSessionsDir, constants.R_OK | constants.W_OK);
      sessionsWritable = true;
    } catch { sessionsWritable = false; }
  }
  const configStatus = configParseError
    ? 'fail'
    : !configExists || !configured
      ? 'warn'
      : (sessionsExists && !sessionsWritable) ? 'fail' : 'pass';
  const configHint = configParseError
    ? `Fix invalid JSON in ${resolvedConfigPath} or regenerate with \`gempt init\``
    : (!configExists || !configured)
      ? 'Run `gempt init` to initialize GemPT configuration from Magpie'
      : (sessionsExists && !sessionsWritable)
        ? `Check write permissions on ${resolvedSessionsDir}`
        : undefined;
  checks.push({
    id: 'config_sessions',
    title: 'GemPT Config & Sessions',
    status: configStatus,
    summary: configParseError
      ? 'config.json invalid JSON'
      : !configExists
        ? 'config.json missing'
        : !configured
          ? 'config incomplete'
          : `configured · sessions ${sessionsExists ? (sessionsWritable ? 'writable' : 'read-only') : 'not created yet'}`,
    details: [
      `Config: ${resolvedConfigPath} (${configParseError ? `error: ${configParseError}` : configExists ? (configured ? 'valid' : 'partial') : 'missing'})`,
      `Sessions: ${resolvedSessionsDir} (${sessionsExists ? (sessionsWritable ? 'writable' : 'not writable') : 'will be created on first run'})`,
    ],
    ...(configHint ? { hint: configHint } : {}),
    data: { config_path: resolvedConfigPath, config_exists: configExists, configured, config_error: configParseError || null, sessions_dir: resolvedSessionsDir, sessions_exists: sessionsExists, sessions_writable: sessionsWritable },
  });
  if (!configExists || !configured || configParseError) addManual('Initialize GemPT config', 'gempt init');

  // 3. Magpie gateway reachability, auth/models probe, and live panel URL
  const baseUrl = String(configData?.magpie?.base_url || defaultGatewayFromEnv()).replace(/\/+$/, '');
  const apiKey = resolveMagpieApiKey({ magpie: { ...configData?.magpie, base_url: baseUrl } });
  const excluded = resolveExcludedTokens(configData || {});
  const magpieCli = findMagpieCli(configData?.magpie?.cli_path);
  const consoleInfo = resolveLiveConsoleInfo({ configPath: resolvedConfigPath, magpieConfigDir: resolvedMagpieDir, env });

  const [magpieProbe, consoleProbe] = await Promise.all([
    probeGatewayFn(baseUrl, apiKey, probeTimeoutMs, excluded, { magpieConfigDir: resolvedMagpieDir }),
    probeConsoleFn(consoleInfo.url, Math.min(probeTimeoutMs, 600)),
  ]);
  const modelCount = Array.isArray(magpieProbe?.models) ? magpieProbe.models.length : 0;
  const codexModelCount = Array.isArray(magpieProbe?.codex_models) ? magpieProbe.codex_models.length : 0;
  const magpieOk = Boolean(magpieProbe?.reachable);
  const magpieStatus = !magpieOk ? 'fail' : modelCount === 0 ? 'warn' : 'pass';
  checks.push({
    id: 'magpie_gateway',
    title: 'Magpie Gateway & Live Panel',
    status: magpieStatus,
    summary: magpieOk
      ? `reachable (${modelCount} models, ${codexModelCount} codex) · panel ${consoleProbe.reachable ? 'online' : 'stopped'}`
      : `unreachable at ${baseUrl}`,
    details: [
      `Gateway URL: ${baseUrl} (${magpieOk ? 'reachable' : `offline: ${magpieProbe?.error || 'connection refused'}`})`,
      `Auth / Models: ${apiKey ? 'API key present' : 'local loopback (no key)'} · ${modelCount} total / ${codexModelCount} Codex`,
      `Magpie CLI: ${magpieCli || 'not found on PATH'}`,
      `Live Panel: ${consoleInfo.url} (${consoleProbe.reachable ? 'listening' : 'not listening'})`,
    ],
    ...(!magpieOk ? { hint: 'Start Magpie locally (or update magpie.base_url), then run `gempt doctor`' } : {}),
    ...(magpieOk && modelCount === 0 ? { hint: 'Connect at least one model provider in Magpie, then run `gempt init`' } : {}),
    data: {
      url: baseUrl,
      reachable: magpieOk,
      error: magpieProbe?.error || null,
      models_count: modelCount,
      codex_models_count: codexModelCount,
      codex_ready: Boolean(magpieProbe?.codex_ready),
      cli_path: magpieCli || '',
      panel_url: consoleInfo.url,
      panel_port: consoleInfo.port,
      panel_reachable: Boolean(consoleProbe.reachable),
    },
  });
  if (!magpieOk) addManual('Start Magpie gateway', 'magpie start  # or launch the Magpie app');

  // 4. All runner CLIs (binary presence, --version probe, fast auth/env check)
  const rawRunners = detectAvailableRunners(configData || {}, env);
  const configDir = dirname(resolvedConfigPath);
  const execPaths = getExecutionConfig(configData || {}).cli_paths || {};
  const runnerResults = await Promise.all(rawRunners.map(async (info) => {
    if (!info.available) {
      const configuredExplicit = execPaths[info.id] || (info.id === 'codex' ? configData?.codex?.cli_path : '');
      const isUnsupported = Boolean(info.error && (configuredExplicit || /--ws-token-file|unsupported|incompatible/i.test(info.error)));
      return {
        id: info.id,
        label: info.label,
        status: isUnsupported ? 'unsupported' : 'missing',
        path: info.path || '',
        version: '',
        auth_note: isUnsupported ? (info.error || 'unsupported') : '',
        install_hint: info.install_hint || '',
        error: info.error || null,
      };
    }
    const ver = await probeVersionFn(info.path, { env, platform, timeoutMs: 1500 });
    if (!ver.ok && !ver.version) {
      return {
        id: info.id,
        label: info.label,
        status: 'unsupported',
        path: info.path,
        version: '',
        auth_note: ver.error || 'version probe failed',
        install_hint: info.install_hint || '',
        error: ver.error || 'version probe failed',
      };
    }
    const auth = checkRunnerAuth(info.id, {
      env,
      home,
      configDir,
      magpieReachable: magpieOk,
      magpieCodexReady: Boolean(magpieProbe?.codex_ready),
    });
    return {
      id: info.id,
      label: info.label,
      status: auth.authenticated ? 'ready' : 'unauthenticated',
      path: info.path,
      version: ver.version || '',
      auth_note: auth.note,
      login_hint: auth.loginHint || '',
      install_hint: info.install_hint || '',
      error: null,
    };
  }));

  const counts = { ready: 0, unauthenticated: 0, missing: 0, unsupported: 0 };
  for (const r of runnerResults) counts[r.status] = (counts[r.status] || 0) + 1;
  const runnersStatus = counts.ready > 0 ? 'pass' : 'warn';
  checks.push({
    id: 'runner_clis',
    title: `Runner CLIs (${runnerResults.length} supported)`,
    status: runnersStatus,
    summary: `${counts.ready} ready, ${counts.unauthenticated} unauthenticated, ${counts.unsupported} unsupported, ${counts.missing} missing`,
    details: [],
    runners: runnerResults,
    ...(counts.ready === 0 ? { hint: 'Install and authenticate at least one runner CLI (e.g. `npm install -g @openai/codex`)' } : {}),
    data: { counts, runners: runnerResults },
  });
  for (const r of runnerResults) {
    if (r.status === 'unauthenticated' && r.login_hint) {
      addManual(`Authenticate ${r.id}`, r.login_hint);
    } else if (r.status === 'unsupported') {
      addManual(`Upgrade/fix ${r.id} CLI`, r.install_hint || `Check ${r.path}`);
    }
  }

  // 5. gempt-wait / gempt PATH shim check
  const { target: agyTarget, binDir } = agyInstallPaths(antigravityPluginDir, agyBinDir, env);
  const fold = (p) => (platform === 'win32' ? p.toLowerCase() : p);
  const pathEntries = String(env.PATH || env.Path || '').split(delimiter).filter(Boolean).map((dir) => {
    try { return resolvePath(dir); } catch { return dir; }
  });
  const binOnPath = pathEntries.some((dir) => fold(dir) === fold(binDir));
  const waitShimFile = join(binDir, platform === 'win32' ? 'gempt-wait.cmd' : 'gempt-wait');
  const cliShimFile = join(binDir, platform === 'win32' ? 'gempt.cmd' : 'gempt');
  const waitShimExists = existsSync(waitShimFile);
  const cliShimExists = existsSync(cliShimFile);
  const gemptOnPath = findExecutable({ binaryNames: ['gempt'], env, platform, includeFallbackDirs: false });
  const waitOnPath = findExecutable({ binaryNames: ['gempt-wait'], env, platform, includeFallbackDirs: false });
  const shimsOk = Boolean((waitShimExists || waitOnPath) && (cliShimExists || gemptOnPath) && (binOnPath || (gemptOnPath && waitOnPath)));
  checks.push({
    id: 'path_shims',
    title: 'PATH Shims (gempt / gempt-wait)',
    status: shimsOk ? 'pass' : 'warn',
    summary: shimsOk ? 'gempt & gempt-wait on PATH' : 'shims missing or bin dir not on PATH',
    details: [
      `Bin dir: ${binDir} (${binOnPath ? 'on PATH' : 'NOT on PATH'})`,
      `gempt: ${gemptOnPath || (cliShimExists ? `${cliShimFile} (off PATH)` : 'missing')}`,
      `gempt-wait: ${waitOnPath || (waitShimExists ? `${waitShimFile} (off PATH)` : 'missing')}`,
    ],
    ...(!shimsOk ? {
      hint: (!waitShimExists || !cliShimExists)
        ? 'Run `gempt install-agy` to install gempt and gempt-wait shims'
        : (platform === 'win32' ? `Add ${binDir} to your User PATH` : `export PATH="${binDir}:$PATH"`),
    } : {}),
    data: { bin_dir: binDir, bin_on_path: binOnPath, gempt_path: gemptOnPath || null, wait_path: waitOnPath || null, cli_shim_exists: cliShimExists, wait_shim_exists: waitShimExists },
  });
  if (!waitShimExists || !cliShimExists) addManual('Install PATH shims', 'gempt install-agy');
  else if (!shimsOk) addManual('Add GemPT bin dir to PATH', platform === 'win32' ? `setx PATH "%PATH%;${binDir}"` : `export PATH="${binDir}:$PATH"`);

  // 6. Antigravity plugin sync & version skew + dual-install mcpTools collision
  const clients = detectClients({
    magpieConfigDir: resolvedMagpieDir,
    antigravityPluginDir: agyTarget,
    agyBinDir: binDir,
  });
  const agyInstalled = Boolean(clients.antigravity_installed);
  const installedVersion = clients.agy_install?.installed_version || null;
  const versionSkew = Boolean(agyInstalled && installedVersion !== GEMPT_VERSION);
  const magpiePluginsJson = readJsonSafe(join(resolvedMagpieDir, 'plugins.json'));
  const magpieHasGemptPlugin = Array.isArray(magpiePluginsJson?.plugins)
    && magpiePluginsJson.plugins.some((item) => String(item?.spec || '').toLowerCase().includes('gempt'));
  const mcpToolsEnabled = readPluginMcpToolsOption(resolvedMagpieDir);
  const dualInstallCollision = Boolean(agyInstalled && mcpToolsEnabled && (magpieHasGemptPlugin || clients.native_tools_registered));
  const pluginStatus = dualInstallCollision || versionSkew || !agyInstalled ? 'warn' : 'pass';
  const pluginDetails = [
    `Antigravity plugin: ${agyInstalled ? `installed v${installedVersion} at ${agyTarget}` : `not installed (${agyTarget})`}`,
    `Bundled version: v${GEMPT_VERSION}${versionSkew ? ' (VERSION SKEW)' : ''}`,
    `Magpie mcpTools: ${mcpToolsEnabled ? 'enabled' : 'disabled'}${dualInstallCollision ? ' (COLLISION with Antigravity plugin)' : ''}`,
  ];
  let pluginHint;
  if (dualInstallCollision) {
    pluginHint = `Dual-install MCP collision: set "mcpTools": false for gempt in ${join(resolvedMagpieDir, 'plugins.json')}`;
    addManual('Disable duplicate Magpie mcpTools', `Set "mcpTools": false in ${join(resolvedMagpieDir, 'plugins.json')}`);
  }
  if (!agyInstalled || versionSkew) {
    pluginHint = pluginHint || 'Run `gempt install-agy` to install/sync the Antigravity plugin';
    addManual('Sync Antigravity plugin', 'gempt install-agy');
  }
  checks.push({
    id: 'agy_plugin_sync',
    title: 'Antigravity Plugin & MCP Dedup',
    status: pluginStatus,
    summary: !agyInstalled
      ? 'Antigravity plugin not installed'
      : dualInstallCollision
        ? 'dual-install mcpTools collision detected'
        : versionSkew
          ? `version skew (installed v${installedVersion} vs v${GEMPT_VERSION})`
          : `synced v${installedVersion}, no collision`,
    details: pluginDetails,
    ...(pluginHint ? { hint: pluginHint } : {}),
    data: {
      installed: agyInstalled,
      installed_version: installedVersion,
      bundled_version: GEMPT_VERSION,
      version_skew: versionSkew,
      mcp_tools_enabled: mcpToolsEnabled,
      dual_install_collision: dualInstallCollision,
      target: agyTarget,
    },
  });

  // 7. Storage & hygiene check (+ --fix safe auto-remediation)
  const runDbPath = resolveRunDbPath(resolvedSessionsDir);
  const swarmDbPath = resolveSwarmDbPath(resolvedSessionsDir);
  const runsDbBytes = sqliteBytes(runDbPath);
  const swarmDbBytes = sqliteBytes(swarmDbPath);
  const nowMs = Date.now();

  // .fresh-cursors scan
  const cursorsDir = join(resolvedSessionsDir, '.fresh-cursors');
  let cursorTotal = 0;
  const staleCursors = [];
  try {
    for (const entry of readdirSync(cursorsDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      cursorTotal++;
      if (entry.name === 'run-receipts-v2.jsonl' || entry.name.endsWith('.lock')) continue;
      const full = join(cursorsDir, entry.name);
      const st = statSync(full, { throwIfNoEntry: false });
      if (st && nowMs - st.mtimeMs > STALE_CURSOR_MS) staleCursors.push(full);
    }
  } catch { /* absent */ }

  // stale .lock scan across sessionsDir, .fresh-cursors, configDir
  const staleLocks = [];
  for (const dir of [resolvedSessionsDir, cursorsDir, configDir]) {
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.lock')) continue;
        const full = join(dir, entry.name);
        if (isStaleLockFile(full, nowMs)) staleLocks.push(full);
      }
    } catch { /* ignore */ }
  }

  // orphaned share worktrees scan
  const wtRoot = worktreesRoot(env);
  let activeWtPaths = new Set();
  try {
    const active = listActiveRoster({ limit: Infinity, sessionsDir: resolvedSessionsDir, includeUnconfirmed: true });
    activeWtPaths = new Set(active.map((r) => r.worktree_path).filter(Boolean).map((p) => resolvePath(p)));
  } catch { /* ignore */ }
  let totalWorktrees = 0;
  const orphanedWorktrees = [];
  try {
    for (const entry of readdirSync(wtRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === 'branches') continue;
      totalWorktrees++;
      const wtPath = resolvePath(join(wtRoot, entry.name));
      if (!activeWtPaths.has(wtPath)) {
        const gitMarker = lstatSync(join(wtPath, '.git'), { throwIfNoEntry: false });
        orphanedWorktrees.push({ path: wtPath, broken: !gitMarker });
      }
    }
  } catch { /* absent */ }

  // live orphaned opencode serve processes (non-destructive)
  const opencodeOrphans = detectOrphanOpenCode({ env, platform, listProcesses });

  // Apply safe low-risk auto-fixes when --fix is enabled
  let fixedLocks = 0;
  let fixedCursors = 0;
  let prunedMetadata = false;
  let compactedStats = null;
  if (fix) {
    for (const lockFile of staleLocks) {
      try { rmSync(lockFile, { force: true }); fixedLocks++; } catch { /* ignore */ }
    }
    if (fixedLocks > 0) fixesApplied.push(`Removed ${fixedLocks} stale .lock file(s)`);

    for (const cursorFile of staleCursors) {
      try { rmSync(cursorFile, { force: true }); fixedCursors++; } catch { /* ignore */ }
    }
    if (fixedCursors > 0) fixesApplied.push(`Pruned ${fixedCursors} stale .fresh-cursors file(s) (>7d)`);

    if (gitOk && cwd) {
      prunedMetadata = pruneWorktreeMetadata(cwd, env);
      if (prunedMetadata) fixesApplied.push(`Pruned dead Git worktree metadata in ${cwd}`);
    }

    if (existsSync(runDbPath) && (compact || runsDbBytes >= AUTO_COMPACT_THRESHOLD_BYTES)) {
      try {
        compactedStats = compactRunsDatabase(resolvedSessionsDir, { dryRun: false, archiveCommands: true });
        if (compactedStats?.ok) {
          fixesApplied.push(`Compacted runs.sqlite (${formatBytes(compactedStats.before_bytes)} -> ${formatBytes(compactedStats.after_bytes)}, saved ${formatBytes(compactedStats.saved_bytes)})`);
        }
      } catch { /* non-fatal */ }
    }
  }

  const remainingLocks = staleLocks.length - fixedLocks;
  const remainingCursors = staleCursors.length - fixedCursors;
  const effectiveRunsBytes = compactedStats?.after_bytes ?? runsDbBytes;
  const storageHasWarn = remainingLocks > 0 || remainingCursors > 50 || orphanedWorktrees.length > 0 || opencodeOrphans.count > 0 || effectiveRunsBytes > 50 * 1024 * 1024;
  const storageDetails = [
    `SQLite DBs: runs.sqlite ${formatBytes(effectiveRunsBytes)}, swarm.sqlite ${formatBytes(swarmDbBytes)}`,
    `.fresh-cursors: ${cursorTotal - fixedCursors} files (${remainingCursors} stale >7d)`,
    `Stale .lock files: ${remainingLocks}`,
    `Share worktrees: ${totalWorktrees} total (${orphanedWorktrees.length} inactive/orphaned)`,
    `Orphaned opencode serve: ${opencodeOrphans.count}${opencodeOrphans.count ? ` (~${opencodeOrphans.total_rss_mb} MB RSS)` : ''}`,
  ];
  let storageHint;
  if (remainingLocks > 0 || remainingCursors > 50) {
    storageHint = 'Run `gempt doctor --fix` to clean stale locks and expired cursors';
    addManual('Clean stale locks & cursors', 'gempt doctor --fix');
  }
  if (orphanedWorktrees.length > 0) {
    addManual('Inspect / prune old share worktrees', 'gempt worktree list && gempt worktree prune');
  }
  if (effectiveRunsBytes > 50 * 1024 * 1024) {
    addManual('Compact runs.sqlite', 'gempt compact-db');
  }
  if (opencodeOrphans.count > 0) {
    const killCmd = platform === 'win32'
      ? `taskkill /PID ${opencodeOrphans.pids.slice(0, 5).join(' /PID ')} /F`
      : opencodeOrphans.count <= 10
        ? `kill ${opencodeOrphans.pids.join(' ')}`
        : `pkill -f "opencode.*serve"  # ${opencodeOrphans.count} orphaned daemons (~${opencodeOrphans.total_rss_mb} MB RSS)`;
    storageHint = storageHint || `Found ${opencodeOrphans.count} orphaned opencode serve process(es); inspect before terminating`;
    addManual(`Terminate ${opencodeOrphans.count} orphaned opencode serve daemon(s)`, killCmd);
  }
  checks.push({
    id: 'storage_hygiene',
    title: 'Storage & Runtime Hygiene',
    status: storageHasWarn ? 'warn' : 'pass',
    summary: `runs.sqlite ${formatBytes(effectiveRunsBytes)}, ${remainingLocks} stale locks, ${orphanedWorktrees.length} orphaned worktrees, ${opencodeOrphans.count} opencode orphans`,
    details: storageDetails,
    ...(storageHint ? { hint: storageHint } : {}),
    data: {
      runs_db_bytes: effectiveRunsBytes,
      swarm_db_bytes: swarmDbBytes,
      fresh_cursors_total: cursorTotal - fixedCursors,
      fresh_cursors_stale: remainingCursors,
      stale_locks: remainingLocks,
      worktrees_total: totalWorktrees,
      worktrees_orphaned: orphanedWorktrees.length,
      opencode_orphans: opencodeOrphans,
      compacted: compactedStats,
    },
  });

  // 8. Proactive Windows .sandbox-bin ACL check
  const aclCheck = checkWindowsSandboxAcl({ platform, configPath: resolvedConfigPath, env, runIcacls });
  checks.push(aclCheck);
  if (aclCheck.status === 'warn' && aclCheck.hint) {
    addManual('Repair Windows Codex sandbox ACL', aclCheck.hint);
  }

  // 9. Optional zero-token CLI contract audit (`gempt doctor --check`)
  if (check) {
    const contractCheck = await runCliContractChecks({
      runners: runnerResults,
      configData,
      env,
      platform,
      timeoutMs: Math.max(probeTimeoutMs, 5000),
      probeHelpFn,
    });
    checks.push(contractCheck);
    if (contractCheck.status === 'fail' && contractCheck.hint) {
      addManual('Audit/upgrade runner CLI contracts', contractCheck.hint);
    }
  }

  const summary = { pass: 0, warn: 0, fail: 0, skip: 0 };
  for (const check of checks) {
    summary[check.status] = (summary[check.status] || 0) + 1;
  }

  return {
    ok: summary.fail === 0,
    version: GEMPT_VERSION,
    platform,
    elapsed_ms: Date.now() - startedAt,
    fix_mode: Boolean(fix),
    summary,
    checks,
    fixes_applied: fixesApplied,
    manual_remediations: manualRemediations,
  };
}
