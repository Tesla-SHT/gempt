import { createHash } from 'node:crypto';
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';

const runtime = existsSync(new URL('./runtime/core/host-context.mjs', import.meta.url)) ? './runtime/' : '../';
const [
  { WORKLOAD },
  { bindToolCwd, readHostContext, updateHostContext },
  { atomicJson, parseToolArguments, resolvePath, withLock, withinPath },
  { checkWorkSplitDispatch, GEMPT_VERSION, hookStatePath, getConcurrency, resolveEffectiveConfig, getWorkSplit, isWorkSplitExecEnabled, readJsonSafe, resolveConfigPath, resolveSessionsDir },
  { normalizeWorkspaceCwd },
] = await Promise.all([
  import(`${runtime}core/assets.mjs`),
  import(`${runtime}core/host-context.mjs`),
  import(`${runtime}core/state.mjs`),
  import(`${runtime}core/config.mjs`),
  import(`${runtime}core/workspace-cwd.mjs`),
]);
const configPath = resolveConfigPath();
const gemptTools = new Set(['gpt_run', 'gpt_swarm', 'gpt_ask', 'gpt_ctl', 'gpt_board']);
const readTools = new Set('read_file view_file view_file_outline view_code_item grep_search'.split(' '));
const assetExts = new Set('png jpg jpeg webp gif bmp ico svg mp4 mov webm wav mp3 pdf'.split(' '));
const docExts = new Set('md mdx txt rst adoc'.split(' '));
const configExts = new Set('json toml yaml yml ini cfg conf env'.split(' '));
const sourceExts = new Set('py pyi js mjs cjs ts tsx jsx go rs java kt scala c cc cpp cxx h hpp cs rb php sh bash zsh ps1 psm1 bat cmd css scss less html htm vue svelte sql lua gd swift m mm r jl dart ex exs zig'.split(' '));
const exemptParts = [
  '/.gemini/antigravity/mcp/', '/.gemini/antigravity/brain/', '/.gemini/config/plugins/',
  '/.zcode/skills/', '/agent-skills/', '/.config/gempt/',
];
const override = /自己(?:改|查|做|跑|执行|测)|不用\s*gpt|别用\s*gpt|别派\s*gpt|不要\s*gpt|别转\s*gpt|gemini\s*(?:自己|直接)?(?:做|改|查|处理)|\b(?:no\s+gpt|skip\s+gempt|bypass\s+gempt|don'?t\s+use\s+gpt)\b/i;
const parallelOverride = /并行|多工位|多路|并发|开几个\s*worker|多个\s*(?:worker|swarm|工位)|\b(?:parallel\s+workers?|multi[-\s]*workers?|fan[-\s]*out)\b/i;
const readCommand = /^(?:(?:sudo|command|time)\s+)?(?:Get-Content|Select-String|Get-ChildItem|gc|sls|gci|cat|head|tail|rg|ripgrep|grep|findstr|find|ls|dir|tree|sed|awk|wc|git(?:\.exe)?\s+(?:diff|show|log|grep|status|branch|rev-parse|tag)|type)(?:\.exe)?(?=\s|$)/i;

function gemptCliDispatch(command) {
  const invocation = command.replace(/^&[ \t]+/, '').trim();
  const unquoted = invocation.replace(/"[^"`$]*"|'[^']*'/g, '');
  if (/["';&|<>\r\n`$()]/.test(unquoted)) return null;
  const words = [...invocation.matchAll(/"[^"]*"|'[^']*'|[^\s"']+/g)]
    .map(([word]) => word.replace(/^(['"])(.*)\1$/, '$2'));
  if (!words.length) return null;
  const executable = words[0].split(/[/\\]/).at(-1);
  let subcommand = '';
  if (/^gempt(?:\.(?:cmd|exe|bat))?$/i.test(executable)) {
    subcommand = (words[1] || '').toLowerCase();
  } else if (/^node(?:\.exe)?$/i.test(executable) && /(?:^|[/\\])bin[/\\]gempt\.mjs$/i.test(words[1] || '')) {
    subcommand = (words[2] || '').toLowerCase();
  }
  if (subcommand === 'run') return 'gpt_run';
  if (subcommand === 'ask') return 'gpt_ask';
  return null;
}

function gemptCommand(command) {
  const invocation = command.replace(/^&[ \t]+/, '');
  // A GemPT launcher exempts its own invocation, including quoted payloads. Other shell steps still use the gates.
  const unquoted = invocation.replace(/"[^"`$]*"|'[^']*'/g, '');
  if (/["';&|<>\r\n`$()]/.test(unquoted)) return false;
  const [, launcher = '', script = ''] = /^("[^"]*"|'(?:[^']|'')*'|[^\s"']+)(?=\s|$)(?:[ \t]+("[^"]*"|'(?:[^']|'')*'|[^\s"']+)(?=\s|$))?/.exec(invocation) || [];
  const executable = launcher.replace(/^(['"])(.*)\1$/, '$2').split(/[/\\]/).at(-1);
  return /^gempt(?:-wait)?(?:\.(?:cmd|exe|bat))?$/i.test(executable)
    || /^node(?:\.exe)?$/i.test(executable)
      && /(?:^|[/\\])(?:bin[/\\]gempt\.mjs|core[/\\]wait\.mjs|gempt-wait\.mjs)$/i.test(script.replace(/^(['"])(.*)\1$/, '$2'));
}

function gitDirectoryCommand(segment) {
  return segment.replace(/^(git(?:\.exe)?)\s+(-C)\s+("[^"]+"|'[^']+'|[^\s"']+)\s+/i, (prefix, git, flag, path) => {
    const quoted = path[0] === '"' || path[0] === "'";
    const dir = quoted ? path.slice(1, -1) : path;
    // Git's lowercase -c sets config, and a trailing backslash can escape the delimiter.
    return flag === '-C' && !dir.endsWith('\\') && (quoted || !/[*?\[\]]/.test(dir)) ? `${git} ` : prefix;
  });
}

function metadataSegment(segment) {
  // Nested shell evaluation and redirection can read content inside a listing.
  if (/[&`$(){}<>]/.test(segment)) return false;
  if (/^(?:ls|dir|Get-ChildItem|gci|tree)(?:\.exe)?(?:\s|$)/i.test(segment)) return true;
  if (/^rg(?:\.exe)?\s+(?:(?:--hidden|--no-ignore|-uu?)\s+)*--files(?:\s|$)/i.test(segment)) return true;
  const [, verb, rawArgs = ''] = /^git(?:\.exe)?\s+(status|branch|log|rev-parse|tag)(?:\s+(.*))?$/i.exec(gitDirectoryCommand(segment)) || [];
  if (!verb) return false;
  if (verb.toLowerCase() === 'rev-parse') return true;
  const rest = rawArgs.trim();
  const words = [...rest.matchAll(/(?:^|\s+)(?:"([^"\\]*)"|'([^']*)'|([^\s"'\\*?\[\]]+))(?=\s|$)/g)];
  if (words.map(([word]) => word).join('') !== rest) return false;
  const args = words.map(([, doubleQuoted, singleQuoted, bare]) => doubleQuoted ?? singleQuoted ?? bare);
  if (verb.toLowerCase() === 'status') return args.every((arg) => !/^(?:-\w*v\w*|--verbose)$/.test(arg));
  if (verb.toLowerCase() === 'log') {
    // Options such as -p, -L and --stat turn a history probe into a diff.
    return args.every(arg => /^(?:[^-]\S*|-\d+|-n\d*|--(?:oneline|graph|all|decorate|no-decorate|first-parent|merges|no-merges|reverse|date-order|topo-order)|--(?:max-count|format|pretty|date|since|until|author)=\S+|--)$/.test(arg));
  }
  // Bare branch/tag names create refs. Only exempt listing forms.
  return args.every(arg => /^(?:-a|-r|-v{1,2}|-l|--(?:list|all|remotes|show-current)|--(?:sort|format)=\S+)$/.test(arg)
    || (args.includes('--list') || args.includes('-l')) && !arg.startsWith('-'));
}

function outsideWorkspace(target, roots, cwd) {
  if (!target || !roots.length || (!isAbsolute(target) && !cwd)) return false;
  try {
    const path = resolvePath(isAbsolute(target) ? target : resolve(cwd, target));
    return roots.every((root) => !withinPath(path, resolvePath(root)));
  } catch {
    return false;
  }
}

function externalReadSegment(segment, outside) {
  // Exempt only statically identifiable operands. Expansions, redirections,
  // and options with unknown operands keep the normal exploration gate.
  if (/[`$(){}<>*?]/.test(segment)) return false;
  const words = segment.match(/"[^"]*"|'[^']*'|[^\s"']+/g);
  if (!words?.length || words.some((word) => word.includes('\\') && process.platform !== 'win32')) return false;
  const [verb, ...args] = words.map((word) => word.replace(/^(['"])(.*)\1$/, '$2'));
  if (/^sed(?:\.exe)?$/i.test(verb)) {
    const [quiet, script, ...paths] = args;
    return quiet === '-n' && /^\d+(?:,\d+)?p$/.test(script)
      && paths.length > 0 && paths.every((path) => !path.startsWith('-') && outside(path));
  }
  const read = /^(?:cat|head|tail|wc|Get-Content|gc|type)(?:\.exe)?$/i.test(verb);
  const search = /^(?:rg|ripgrep|grep)(?:\.exe)?$/i.test(verb);
  if (!read && !search) return false;
  const paths = [];
  let flags = true;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (flags && arg === '--') {
      flags = false;
    } else if (flags && arg.startsWith('-')) {
      if (/^(?:head|tail)(?:\.exe)?$/i.test(verb) && ['-n', '-c', '--lines', '--bytes'].includes(arg)) {
        if (!/^[+-]?\d+$/.test(args[++i])) return false;
        continue;
      }
      const known = search ? /^(?:-[inlFvwrHUS]+|--(?:hidden|no-ignore|line-number|ignore-case|fixed-strings))$/
        : /^(?:-\d+|-[lwc]+|--(?:lines|bytes)=\d+)$/;
      if (!known.test(arg)) return false;
    } else {
      paths.push(arg);
    }
  }
  if (search) paths.shift(); // The first operand is the pattern.
  return paths.length > 0 && paths.every((path) => path !== '-' && outside(path));
}

function exploreCommand(segments) {
  return segments.some((segment) => readCommand.test(gitDirectoryCommand(segment)));
}

const reviewRoute = 'For review or analysis of 1–5 known files, use synchronous gpt_ask(file_paths) (fast, cached).';
const waitHint = 'Run the returned gempt-wait command via run_command(WaitMsBeforeAsync=500, NotificationTimeoutSeconds=600).';
const milestones = [120, 200, 280];
const offBanner = '[GemPT OFF] GemPT is turned OFF. Handle all work directly in Gemini. Do not call gpt_run, gpt_swarm, or gpt_ask (blocked by policy).';
const assistBanner = 'Handle reads, edits, and commands directly in Gemini. Only synchronous gpt_ask(file_paths) is allowed for expert review, math, or hard questions; gpt_run and gpt_swarm are disabled.';
const workSplitBanners = {
  balanced: 'Coordinate conversation, investigation, and commands in Gemini. Delegate source edits and engineering.',
  delegate: 'Delegate source edits, workspace reads, and non-meta commands to GPT. Gemini gets 0 workspace reads & 0 non-meta commands/turn.',
};
const modeTags = {
  gemini: 'OFF',
  assist: 'Assist',
  balanced: 'Balanced',
  delegate: 'Delegate',
};
const concurrencyBanners = {
  solo: 'Keep at most 1 active GPT worker. Use gpt_run or a single gpt_swarm worker and skip helper fan-out unless the user explicitly requests parallel workers for this turn.',
  auto: 'Use 0 or 1 worker for localized work (gpt_run or one gpt_swarm worker). For parallelizable or high-risk work, use 2–3 workers (scout -> fork + workspace="share" -> verifier) with @peer [handoff] on gpt_board.',
  parallel: 'Proactively use 2–4 workers where work can run independently, up to 6 active GPT workers. Use 1-to-N gpt_swarm and @peer [handoff] on gpt_board to close the loop without waking Gemini.',
};
const now = () => Date.now() / 1000;
const text = (value) => typeof value === 'string' ? value.trim() : '';
const step = (systemMessage) => ({ systemMessage: { systemMessage } });


function truthyEnv(value) {
  const raw = text(value).toLowerCase();
  return Boolean(raw) && !['0', 'false', 'no', 'off', 'solo', 'none'].includes(raw);
}

function envSwarmSignal(env = process.env) {
  return truthyEnv(env.GEMPT_SWARM_MODE) || truthyEnv(env.GEMPT_IS_SWARM) || truthyEnv(env.GEMPT_SWARM_ROLE);
}

function workerSignal(payload) {
  const parent = text(payload.parentConversationId) || text(payload.parent_conversation_id);
  const role = [payload.swarmRole, payload.swarm_role, payload.agentRole, payload.agent_role, payload.role, process.env.GEMPT_SWARM_ROLE]
    .map((value) => text(value).toLowerCase()).find(Boolean);
  return payload.isSubagent === true || payload.is_subagent === true || Boolean(text(payload.subagentType) || text(payload.subagent_type))
    || Boolean(parent && parent !== (payload.conversationId || payload.conversation_id)) || ['worker', 'verifier', 'narrator', 'subagent', 'member'].includes(role)
    || (!role && envSwarmSignal()) || hostSubagentSignal(payload.conversationId || payload.conversation_id);
}

function hostSubagentSignal(conversation) {
  if (!text(conversation)) return false;
  const ctx = readHostContext(configPath);
  return Array.isArray(ctx?.subagent_conversations) && ctx.subagent_conversations.includes(conversation);
}

function stateFilePath(conversation) {
  return hookStatePath(configPath, conversation);
}

async function updateState(conversation, operation) {
  if (!text(conversation)) return operation({});
  const file = stateFilePath(conversation);
  try {
    return await withLock(`${file}.node.lock`, async () => {
      const stored = readJsonSafe(file);
      const state = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
      const previous = JSON.stringify(state);
      const result = await operation(state);
      if (JSON.stringify(state) !== previous) {
        try { atomicJson(file, state); } catch {}
      }
      return result;
    });
  } catch {
    return operation(readJsonSafe(file) || {});
  }
}

function resetCounts(state, key) {
  state.explore_count = 0;
  state.cmd_count = 0;
  state.turn_key = key;
}

async function healthy(family, cfg) {
  const { resolveRunnerId } = await import(`${runtime}core/runners/registry.mjs`);

  const policy = cfg?.routing_policy;
  const pairing = policy?.pairings?.[family];
  const tier = cfg?.tiers?.[policy?.default_tier || 'sonnet'];
  const model = pairing && pairing !== 'default' ? pairing : tier?.exec_model || tier?.consult_model;
  const runner = resolveRunnerId({ cfg: cfg || {}, model });
  if (!runner.ok && !['auto', 'codex'].includes(cfg?.execution?.default_cli || 'auto')) return false;
  if (!runner.ok || runner.cli === 'codex') {
    const overridePath = text(process.env.GEMPT_APP_SERVER_STATE);
    let state;
    try {
      state = readJsonSafe(overridePath ? resolvePath(overridePath) : join(dirname(configPath), 'app-server.json'));
    } catch {
      return false;
    }
    const pid = Math.trunc(Number(state?.pid));
    if (state?.status !== 'running' || state.healthy === false || !state.ws_url || !(pid > 0)) return false;
    try { process.kill(pid, 0); } catch (error) { if (error.code !== 'EPERM') return false; }
  }
  const runs = join(resolveSessionsDir(), 'runs');
  let files;
  try {
    files = readdirSync(runs, { withFileTypes: true }).filter((entry) => entry.isDirectory())
      .map((entry) => {
        const path = join(runs, entry.name, 'state.json');
        return { path, mtime: statSync(path, { throwIfNoEntry: false })?.mtimeMs };
      }).filter(({ mtime }) => mtime !== undefined).sort((left, right) => right.mtime - left.mtime);
  } catch {
    return true;
  }
  const configuredWindow = Number(text(process.env.GEMPT_CIRCUIT_WINDOW_SEC) || 600);
  const window = Number.isNaN(configuredWindow) ? 600 : configuredWindow;
  let failures = 0;
  for (const { path, mtime } of files.slice(0, 10)) {
    const record = readJsonSafe(path);
    if (!['finished', 'failed', 'outcome_unknown'].includes(record?.state)) continue;
    const finished = typeof record.finished_at === 'number' ? record.finished_at : mtime / 1000;
    if (now() - finished > window || record.state === 'finished') break;
    if (++failures >= 2) return false;
  }
  return true;
}

function normalizedPath(path) {
  return path.replaceAll('\\', '/').toLowerCase();
}

function exemptPath(path) {
  const normalized = normalizedPath(path);
  return basename(normalized) === 'skill.md' || exemptParts.some((part) => normalized.includes(part))
    || assetExts.has(extname(normalized).slice(1));
}

function sourceWrite(path, args) {
  if (!path || exemptPath(path)) return false;
  const normalized = normalizedPath(path);
  const suffix = extname(normalized).slice(1);
  if (docExts.has(suffix)) return false;
  if (configExts.has(suffix)) {
    return ['Target', 'Replacement', 'Content', 'OldString', 'NewString'].some((key) => {
      if (typeof args[key] !== 'string' || !args[key]) return false;
      const lines = args[key].split(/\r\n|[\r\n\v\f\x1c-\x1e\x85\u2028\u2029]/);
      return lines.length - (lines.at(-1) === '' ? 1 : 0) > 15;
    });
  }
  return sourceExts.has(suffix) || ['dockerfile', 'makefile', 'cmakelists.txt', 'justfile', 'procfile'].includes(basename(normalized));
}

function contextTokens(path) {
  if (!text(path)) return 0;
  let fd;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    const tail = Buffer.alloc(Math.min(size, 65_536));
    const length = readSync(fd, tail, 0, tail.length, size - tail.length);
    for (const line of tail.toString('utf8', 0, length).split(/\r?\n/).reverse()) {
      if (!line.includes('PLANNER_RESPONSE')) continue;
      let value;
      try { value = JSON.parse(line); } catch { continue; }
      if (value?.type === 'PLANNER_RESPONSE') {
        return ['input_tokens', 'output_tokens', 'cache_read_tokens']
          .reduce((sum, key) => sum + (Math.trunc(Number(value[key])) || 0), 0);
      }
    }
  } catch {
    return 0;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return 0;
}

async function handle(payload) {
  const { workspacePaths = payload.workspace_paths, modelName, hookEventName = payload.hook_event_name, toolCall } = payload;
  const conversationId = text(payload.conversationId) || text(payload.conversation_id);
  const family = modelName === 'gemini-pro-orchestrator' ? 'carbon'
    : /(?:^|[^a-z0-9])(hydrogen|neon|carbon)(?:$|[^a-z0-9])/i.exec(String(modelName))?.[1]?.toLowerCase();
  if (hookEventName !== 'PreToolUse' || workspacePaths?.length) {
    await updateHostContext(conversationId, workspacePaths, { geminiFamily: family, configPath });
  }
  const cfg = resolveEffectiveConfig(readJsonSafe(configPath), conversationId);
  const policy = cfg?.routing_policy;
  const ordinary = getWorkSplit(cfg);
  const execEnabled = isWorkSplitExecEnabled(ordinary);
  const modeTag = modeTags[ordinary] || 'Balanced';
  const concurrency = getConcurrency(cfg);
  const concurrencyHint = concurrencyBanners[concurrency] ?? concurrencyBanners.auto;
  const scoped = Boolean(cfg.scope_meta.profile || cfg.scope_meta.has_overrides);
  const bindingHint = scoped ? ' Include host_conversation_id=' + JSON.stringify(conversationId)
    + (family ? ' and gemini_family=' + JSON.stringify(family) : '') + ' on new GemPT dispatches.' : '';
  const guidance = execEnabled ? `${workSplitBanners[ordinary]} ${reviewRoute} ${concurrencyHint} ${waitHint}${bindingHint}` : '';
  let isWorker = workerSignal(payload);
  let existing;
  if (text(conversationId)) {
    existing = readJsonSafe(stateFilePath(conversationId));
    if (isWorker && !existing?.is_worker) {
      await updateState(conversationId, (state) => { state.is_worker = true; });
    }
    isWorker ||= Boolean(existing?.is_worker);
  }
  const userInput = String(payload.lastUserInput || '');
  const bypass = override.test(userInput);
  const key = userInput.trim() ? createHash('sha1').update(userInput.trim()).digest('hex').slice(0, 16) : '';
  if (key && conversationId && ['PreInvocation', 'PreToolUse'].includes(hookEventName)) {
    const active = parallelOverride.test(userInput);
    await updateState(conversationId, (state) => {
      if (active || state.parallel_bypass?.turn_key !== key) {
        state.parallel_bypass = { active, turn_key: key, at: now() };
      }
    });
  }
  if (bypass && key && conversationId && execEnabled) {
    const entry = payload.initialNumSteps != null ? `${payload.initialNumSteps}:${key}`
      : existing?.last_entry_key?.endsWith(`:${key}`) ? existing.last_entry_key : `:${key}`;
    if (!existing?.bypass_turns?.[entry]) {
      await updateState(conversationId, (state) => {
        const at = now();
        const turns = state.bypass_turns ||= {};
        if (turns[entry]) return;
        for (const [prior, time] of Object.entries(turns)) {
          if (time < at - 7 * 86400) delete turns[prior];
        }
        turns[entry] = at;
        state.bypass_count = (Number(state.bypass_count) || 0) + 1;
        state.updated_at = at;
      });
    }
  }
  if (Object.hasOwn(payload, 'toolCall') || hookEventName === 'PreToolUse') {
    const allow = { decision: 'allow' };
    const { name, args = {} } = toolCall || { name: payload.tool_name, args: payload.tool_input };
    const input = args || {};
    const toolName = name === 'call_mcp_tool' && input.ServerName === 'gempt_gempt'
      ? input.ToolName
      : typeof name === 'string' && name.startsWith('mcp_gempt_gempt_')
        ? name.slice('mcp_gempt_gempt_'.length)
        : name;
    if (gemptTools.has(toolName)) {
      const toolInput = name === 'call_mcp_tool' ? parseToolArguments(input.Arguments) : input;
      const policyCheck = checkWorkSplitDispatch(ordinary, toolName, toolInput);
      if (!policyCheck.allowed) return { decision: 'deny', reason: policyCheck.reason };
      const parentId = text(toolInput?.host_conversation_id);
      if (toolName !== 'gpt_ctl' && parentId && parentId !== conversationId) {
        await updateHostContext(conversationId, workspacePaths, { parentId, geminiFamily: family, configPath });
      }
      if (conversationId && !isWorker && (!parentId || parentId === conversationId) && text(toolInput?.cwd)) {
        const root = text(process.env.GEMPT_WORKSPACE_ROOT);
        const cwd = root ? resolve(root, text(toolInput.cwd)) : text(toolInput.cwd);
        let validatedCwd;
        try {
          validatedCwd = normalizeWorkspaceCwd(cwd, { configPath });
        } catch {
          // Invalid working directories must not create a conversation binding.
        }
        if (validatedCwd) await bindToolCwd(conversationId, validatedCwd, { geminiFamily: family, configPath });
      }
      return allow;
    }
    if (name === 'run_command') {
      const cliDispatch = gemptCliDispatch(text(input.CommandLine));
      if (cliDispatch) {
        const policyCheck = checkWorkSplitDispatch(ordinary, cliDispatch);
        if (!policyCheck.allowed) return { decision: 'deny', reason: policyCheck.reason };
      }
    }
    if (name === 'call_mcp_tool') return allow;
    if (!execEnabled || bypass) return allow;
    const target = ['Path', 'TargetFile', 'AbsolutePath', 'SearchPath', 'DirectoryPath'].map((key) => text(input[key])).find(Boolean) || '';
    const cwd = text(payload.cwd) || text(workspacePaths?.[0]) || (extname(target) ? dirname(target) : target) || '.';
    if (['edit_file', 'write_file'].includes(name)) {
      if (!sourceWrite(target, input) || !(await healthy(family, cfg))) return allow;
      return { decision: 'deny', reason: `[GemPT ${modeTag} Write Gate] Source edit (${target}) routed to GemPT execution. `
        + `Use gpt_run or gpt_swarm with cwd=${JSON.stringify(cwd)} and access="change". ${concurrencyHint} ${waitHint} (User can say "自己改" to bypass.)` };
    }
    if (ordinary === 'balanced') return allow;
    if (name !== 'run_command' && !readTools.has(name)) return allow;
    const command = name === 'run_command' ? text(input.CommandLine) : '';
    if (name === 'run_command') {
      if (!command || gemptCommand(command)) return allow;
      // Manual Swarm workers can pass a file as the goal on stdin without exempting arbitrary shell pipelines.
      const stdin = isWorker && /^((?:cat|Get-Content|gc)\s+[^|;&\r\n]+)\|\s*(gempt(?:\.cmd)?\s+run\s+(?:.*\s)?--goal\s+-)$/i.exec(command);
      if (stdin && externalReadSegment(stdin[1].trim(), () => true) && gemptCommand(stdin[2])) return allow;
    }
    const host = readHostContext(configPath);
    const context = Object.values(host.by_workspace || {}).find((entry) => entry?.conversation_id === conversationId)
      || (host.conversation_id === conversationId ? host : null);
    const roots = [workspacePaths, context?.workspace_paths, [text(process.env.GEMPT_WORKSPACE_ROOT)], [text(payload.cwd)]]
      .map((paths) => Array.isArray(paths) ? paths.map(text).filter(Boolean) : []).find((paths) => paths.length) || [];
    const readCwd = text(input.Cwd) || text(input.WorkingDirectory) || text(payload.cwd) || roots[0];
    const outside = (path) => outsideWorkspace(path, roots, readCwd);
    const targets = ['Path', 'TargetFile', 'AbsolutePath', 'SearchPath', 'DirectoryPath']
      .map((key) => text(input[key])).filter(Boolean);
    let exploring = true;
    if (name === 'run_command') {
      const segments = (command.match(/(?:"[^"]*"|'[^']*'|[^"';&|\r\n])+|["']/g) || [])
        .map((segment) => segment.trim())
        .filter((segment) => segment && !metadataSegment(segment) && !externalReadSegment(segment, outside));
      if (!segments.length) return allow;
      exploring = exploreCommand(segments);
    } else if (targets.length && targets.every((path) => exemptPath(path) || outside(path))) {
      return allow;
    }
    if (!(await healthy(family, cfg))) return allow;
    const limit = 0;
    const counter = exploring ? 'explore_count' : 'cmd_count';
    const count = await updateState(conversationId, (state) => {
      if (key && state.turn_key && key !== state.turn_key) resetCounts(state, key);
      if (key) state.turn_key = key;
      state[counter] = (Number(state[counter]) || 0) + 1;
      state.updated_at = now();
      return state[counter];
    });
    if (count <= limit) return allow;
    const gate = exploring ? 'Explore Stop-Loss' : 'Command Gate';
    const activity = exploring ? 'workspace content read/search' : 'non-meta command';
    const hint = exploring ? 'Use access="inspect" for exploration. (Say "自己查" to bypass.)'
      : 'Say "自己跑" or "自己查" to bypass.';
    return { decision: 'deny', reason: `[GemPT ${modeTag} ${gate}] Attempt ${count} for a ${activity} this turn (limit ${limit}). ${reviewRoute} `
      + `For repo work, use gpt_swarm or gpt_run (cwd=${JSON.stringify(cwd)}). ${concurrencyHint} ${waitHint} ${hint}` };
  }
  const routingKey = (execEnabled ? `${ordinary}:${concurrency}` : ordinary) + (scoped ? ':scoped' : '');
  const rememberRouting = (state) => {
    if (state.routing_key === routingKey) return false;
    state.routing_key = routingKey;
    state.updated_at = now();
    return true;
  };
  if (hookEventName === 'SessionStart') {
    if (!await updateState(conversationId, rememberRouting)) return {};
    if (ordinary === 'gemini') return { injectSteps: [step(offBanner)] };
    if (ordinary === 'assist') {
      return { injectSteps: [step(`GemPT v${GEMPT_VERSION} active: assist (Gemini leads; gpt_ask only${family ? `, family=${family}` : ''}).\n`
        + assistBanner + bindingHint)] };
    }
    return { injectSteps: [step(`GemPT v${GEMPT_VERSION} active: ${ordinary} (concurrency=${concurrency}${family ? `, family=${family}` : ''}).\n`
      + guidance)] };
  }
  const tokens = Math.floor(contextTokens(payload.transcriptPath) / 1000);
  const steps = await updateState(conversationId, async (state) => {
    const result = [];
    const shown = new Set((Array.isArray(state.milestones_shown) ? state.milestones_shown : []).filter(Number.isFinite));
    const highest = milestones.findLast((value) => tokens >= value && !shown.has(value));
    if (highest) {
      milestones.filter((value) => value <= highest).forEach((value) => shown.add(value));
      state.milestones_shown = [...shown].sort((left, right) => left - right);
      state.updated_at = now();
      result.push({ systemMessage: { systemMessage: '', metadata: {
        user_markdown: `⚠️ 当前会话上下文已达 **${tokens}k tokens**（越过 ${highest}k 里程碑），继续多轮对话将成倍重放 Gemini 缓存。建议输入 \`/compact\` 压缩上下文，或开新对话继续。`,
      } } });
    }
    const entry = `${payload.initialNumSteps ?? ''}:${key}`;
    if (hookEventName === 'PreInvocation' && [0, 1].includes(payload.invocationNum) &&
        !(conversationId && state.last_entry_key === entry && (entry !== ':' || now() - state.last_entry_at < 15))) {
      resetCounts(state, key);
      state.last_entry_key = entry;
      state.last_entry_at = now();
      state.updated_at = state.last_entry_at;
    }
    if (state.routing_key !== routingKey) {
      if (ordinary === 'gemini') {
        rememberRouting(state);
        result.push(step(offBanner));
      } else if (ordinary === 'assist' && !bypass) {
        rememberRouting(state);
        result.push(step(`[GemPT Assist] ${assistBanner}${bindingHint}`));
      } else if (execEnabled && !bypass && await healthy(family, cfg)) {
        rememberRouting(state);
        result.push(step(`[GemPT ${modeTag}] concurrency=${concurrency}. ${guidance}`));
      }
    }
    return result;
  });
  return steps.length ? { injectSteps: steps } : {};
}

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
console.log(JSON.stringify(await handle(JSON.parse(Buffer.concat(chunks).toString('utf8')))));
