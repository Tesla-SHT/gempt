import { existsSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export function cleanupHookState(current) {
  const directory = dirname(current);
  const stamp = join(directory, '.cleanup');
  const now = Date.now();
  try {
    if (now - statSync(stamp, { throwIfNoEntry: false })?.mtimeMs < 3_600_000) return;
    writeFileSync(stamp, '');
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const file = join(directory, entry.name);
      if (file === current || existsSync(`${file}.node.lock`)) continue;
      try {
        if (now - statSync(file).mtimeMs > 7 * 86_400_000) unlinkSync(file);
      } catch {}
    }
  } catch {}
}

function scratchDiagnostic(segment, cwd) {
  const match = /^(?:node|python3?)(?:\.exe)?\s+(?:"([^"]+)"|'([^']+)'|([^\s'"]+))$/.exec(segment);
  if (!match) return false;
  const scratch = /\/\.gemini\/antigravity\/brain\/[^/]+\/scratch\/(?:[^/]+\/)*[^/]+\.(?:[cm]?js|py)$/;
  const path = resolve(cwd || '.', match[1] || match[2] || match[3]);
  if (!scratch.test(path.replaceAll('\\', '/'))) return false;
  try {
    const file = realpathSync(path);
    const stat = statSync(file);
    if (!scratch.test(file.replaceAll('\\', '/')) || !stat.isFile() || stat.size > 32_768) return false;
    const source = readFileSync(file, 'utf8')
      .replace(/require\(['"](?:node:)?(?:fs|path)['"]\)/g, '')
      .replace(/\bopen\(\s*(?:"[^"\n]*"|'[^'\n]*')\s*(?:,\s*['"]r[bt]?['"]\s*)?\)/g, 'file');
    const calls = [...source.matchAll(/([\w$]+)\s*\(/g)];
    return calls.length > 0 && calls.every(([, name]) => /^(?:log|print|readFileSync|existsSync|statSync|readdirSync|read|readlines|read_text|read_bytes|Path|len|parse|stringify|split|strip|trim|slice|join|resolve|keys|values|entries|loads|dumps)$/.test(name))
      && !/\b(?:require|eval|exec|subprocess|child_process|os|sys)\b|`/.test(source);
  } catch { return false; }
}

export function gitDirectoryCommand(segment) {
  return segment.replace(/^(git(?:\.exe)?)\s+(-C)\s+("[^"]+"|'[^']+'|[^\s"']+)\s+/i, (prefix, git, flag, path) => {
    const quoted = path[0] === '"' || path[0] === "'";
    const dir = quoted ? path.slice(1, -1) : path;
    // Git's lowercase -c sets config, and a trailing backslash can escape the delimiter.
    return flag === '-C' && !dir.endsWith('\\') && (quoted || !/[*?\[\]]/.test(dir)) ? `${git} ` : prefix;
  });
}

export function stripDiagnosticRedirects(segment) {
  if (!segment.includes('>')) return segment;
  const tokens = /((?:\d*|&)>[ \t]*(?:\/dev\/null|[Nn][Uu][Ll])|\d*>&\d+)(?=\s|$)|(?:[^\s'"\\]|\\.|"(?:[^"\\]|\\.)*"|'[^']*')+|\s+/gy;
  let clean = '';
  let end = 0;
  for (const [token, redirect] of segment.matchAll(tokens)) {
    end += token.length;
    if (!redirect) clean += token;
  }
  return end === segment.length ? clean.trim() : segment;
}

export function metadataSegment(segment, cwd) {
  segment = stripDiagnosticRedirects(segment);
  // Nested shell evaluation and redirection can read content inside a listing.
  if (/[&`$(){}<>]/.test(segment)) return false;
  if (/^node(?:\.exe)?\s+--check(?:\s+(?:--\s+)?(?:"[^"\r\n]+"|'[^'\r\n]+'|[^\s'"-][^\s'"]*))?$/.test(segment)) return true;
  if (scratchDiagnostic(segment, cwd)) return true;
  const [, verb, rawArgs = ''] = /^git(?:\.exe)?\s+(status|branch|log|rev-parse|tag|diff|worktree)(?:\s+(.*))?$/i.exec(gitDirectoryCommand(segment)) || [];
  if (!verb) return false;
  if (verb.toLowerCase() === 'rev-parse') return true;
  const rest = rawArgs.trim();
  const words = [...rest.matchAll(/(?:^|\s+)(?:(--(?:format|pretty)=)?(?:"([^"\\]*)"|'([^']*)')|([^\s"'\\*?\[\]]+))(?=\s|$)/g)];
  if (words.map(([word]) => word).join('') !== rest) return false;
  if (verb.toLowerCase() !== 'log' && words.some(([, prefix]) => prefix)) return false;
  const args = words.map(([, prefix = '', doubleQuoted, singleQuoted, bare]) => prefix + (doubleQuoted ?? singleQuoted ?? bare));
  if (verb.toLowerCase() === 'worktree') return args[0] === 'list'
    && args.slice(1).every(arg => /^(?:--porcelain|--verbose|-v|-z)$/.test(arg));
  if (verb.toLowerCase() === 'diff') return args.every(arg => !arg.startsWith('-')
    || /^(?:--|-U\d*|--(?:stat|shortstat|numstat|cached|staged|check|name-only|name-status|summary|quiet|exit-code|no-color|no-ext-diff|no-textconv))$/.test(arg));
  if (verb.toLowerCase() === 'status') return args.every(arg => !arg.startsWith('-') || arg === '--'
    || /^-[sbz]+$|^-u(?:no|normal|all)?$|^-M\d*%?$/.test(arg)
    || /^--(?:short|long|branch|show-stash|(?:no-)?ahead-behind|null|no-renames|no-column)$/.test(arg)
    || /^--(?:porcelain|untracked-files|ignored|ignore-submodules|column|find-renames)(?:=[\w,%.-]+)?$/.test(arg));
  if (verb.toLowerCase() === 'log') {
    // Options such as -p, -L and --stat turn a history probe into a diff.
    return args.every(arg => /^--(?:format|pretty)=.+$/.test(arg)
      || /^(?:[^-]\S*|-\d+|-n\d*|--(?:oneline|graph|all|decorate|no-decorate|first-parent|merges|no-merges|reverse|date-order|topo-order)|--(?:max-count|date|since|until|author)=\S+|--)$/.test(arg));
  }
  // Bare branch/tag names create refs. Only exempt listing forms.
  return args.every(arg => /^(?:-a|-r|-v{1,2}|-l|--(?:list|all|remotes|show-current)|--(?:sort|format)=\S+)$/.test(arg)
    || (args.includes('--list') || args.includes('-l')) && !arg.startsWith('-'));
}
