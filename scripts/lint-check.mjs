import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const skipDirs = new Set(['.git', 'node_modules', 'coverage', 'dist', 'http-ui']);
const sourceFiles = [];

function collectSources(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name.startsWith('.') || skipDirs.has(entry.name)) continue;
      collectSources(join(dir, entry.name));
    } else if (entry.isFile() && /\.(?:cjs|js|mjs)$/.test(entry.name)) {
      sourceFiles.push(join(dir, entry.name));
    }
  }
}

function runNodeCheck(file) {
  return new Promise((done) => {
    const child = spawn(process.execPath, ['--check', file], {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => done(`${error.message}`));
    child.on('close', (code) => done(code === 0 ? '' : stderr.trim() || `node --check exited ${code}`));
  });
}

async function checkSyntax(files) {
  const failures = [];
  let cursor = 0;
  const worker = async () => {
    while (cursor < files.length) {
      const file = files[cursor++];
      const error = await runNodeCheck(file);
      if (error) failures.push(`${relative(root, file)}: ${error}`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(8, files.length) }, worker));
  return failures;
}

const importPatterns = [
  /(?:\bimport\s*|\bexport\s+)(?:[^'";]*?\s+from\s*)?(['"])(\.[^'"]+)\1/g,
  /\bimport\s*\(\s*(['"])(\.[^'"]+)\1\s*\)/g,
  /\brequire\s*\(\s*(['"])(\.[^'"]+)\1\s*\)/g,
];

function maskCommentsAndTemplates(source, maskStrings = false) {
  let result = '';
  let state = 'code';
  let quote = '';
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    const next = source[i + 1];
    if (state === 'line-comment') {
      result += char === '\n' ? '\n' : ' ';
      if (char === '\n') state = 'code';
    } else if (state === 'block-comment') {
      if (char === '*' && next === '/') {
        result += '  ';
        i += 1;
        state = 'code';
      } else result += char === '\n' ? '\n' : ' ';
    } else if (state === 'template') {
      if (char === '\\') {
        result += ' ';
        if (i + 1 < source.length) {
          result += source[i + 1] === '\n' ? '\n' : ' ';
          i += 1;
        }
      } else {
        result += char === '\n' ? '\n' : ' ';
        if (char === '`') state = 'code';
      }
    } else if (state === 'string') {
      if (maskStrings) {
        result += char === '\n' ? '\n' : ' ';
        if (char === '\\' && i + 1 < source.length) {
          result += source[i + 1] === '\n' ? '\n' : ' ';
          i += 1;
        } else if (char === quote) state = 'code';
      } else {
        result += char;
        if (char === '\\' && i + 1 < source.length) result += source[++i];
        else if (char === quote) state = 'code';
      }
    } else if (char === '/' && next === '/') {
      result += '  ';
      i += 1;
      state = 'line-comment';
    } else if (char === '/' && next === '*') {
      result += '  ';
      i += 1;
      state = 'block-comment';
    } else if (char === '`') {
      result += ' ';
      state = 'template';
    } else if (char === "'" || char === '"') {
      result += maskStrings ? ' ' : char;
      quote = char;
      state = 'string';
    } else result += char;
  }
  return result;
}

function relativeImports(source) {
  const found = new Set();
  const code = maskCommentsAndTemplates(source);
  const codeMask = maskCommentsAndTemplates(source, true);
  for (const pattern of importPatterns) {
    pattern.lastIndex = 0;
    for (let match; (match = pattern.exec(code));) {
      if (codeMask[match.index] !== ' ') found.add(match[2]);
    }
  }
  return [...found];
}

function resolveImport(sourceFile, specifier) {
  const clean = specifier.split(/[?#]/, 1)[0];
  const base = resolve(dirname(sourceFile), clean);
  const candidates = [base];
  if (!extname(base)) candidates.push(`${base}.js`, `${base}.mjs`, `${base}.cjs`, `${base}.json`);
  candidates.push(join(base, 'index.js'), join(base, 'index.mjs'), join(base, 'index.cjs'));
  return candidates.find((candidate) => existsSync(candidate) && statSync(candidate).isFile());
}

const lineCount = (text) => text === '' ? 0 : text.split(/\r?\n/).length - (text.endsWith('\n') ? 1 : 0);
const refactoredModules = [
  ['magpie_plugin/ui/app.js', 2772],
  ['magpie_plugin/ui/modules/console-controller.js', 2622],
  ['mcp_app/swarm-ui.js', 2322],
  ['mcp_app/swarm/swarm-controller.js', 2013],
  ['magpie_plugin/lib/tools.mjs', 1562],
  ['core/runs.mjs', 1532],
];

function headSource(file) {
  try {
    return execFileSync('git', ['show', `HEAD:${file}`], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
}

function baselineLines(file) {
  const source = headSource(file);
  return source === null ? null : lineCount(source);
}

function addedLines(file, source) {
  if (headSource(file) === null) return source.split(/\r?\n/);
  try {
    const diff = execFileSync('git', ['diff', '--unified=0', '--no-color', '--no-ext-diff', '--no-textconv', 'HEAD', '--', file], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return diff.split(/\r?\n/)
      .filter((line) => line.startsWith('+') && !line.startsWith('+++'))
      .map((line) => line.slice(1));
  } catch {
    return source.split(/\r?\n/);
  }
}

function unescapeJsString(raw) {
  return raw.replace(/\\(?:u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|([nrtbfv0'"\\])|(\r?\n))/g, (_, u, x, esc, nl) => {
    if (u) return String.fromCharCode(parseInt(u, 16));
    if (x) return String.fromCharCode(parseInt(x, 16));
    if (nl) return '';
    return { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', 0: '\0', "'": "'", '"': '"', '\\': '\\' }[esc] ?? esc;
  });
}

function staticTrKeys(source) {
  const found = [];
  const code = maskCommentsAndTemplates(source);
  const codeMask = maskCommentsAndTemplates(source, true);
  const pattern = /\btr\(\s*(['"])((?:\\.|(?!\1)[^\\\r\n])*)\1/g;
  for (let match; (match = pattern.exec(code));) {
    if (codeMask[match.index] === ' ') continue;
    const prev = codeMask[match.index - 1] || '';
    if (prev === '.' || prev === '$') continue;
    found.push(unescapeJsString(match[2]));
  }
  return found;
}

const CJK_RE = /[\u4e00-\u9fff]/;

async function checkI18nParity(sourcesMap) {
  const parityFailures = [];
  const uiI18nPath = join(root, 'magpie_plugin/ui/i18n.js');
  const swarmI18nPath = join(root, 'mcp_app/swarm/i18n.js');
  if (!existsSync(uiI18nPath)) return parityFailures;
  const uiMod = await import(pathToFileURL(uiI18nPath).href);
  const swarmMod = existsSync(swarmI18nPath) ? await import(pathToFileURL(swarmI18nPath).href) : {};
  const uiKeys = new Set(Object.keys(uiMod.english || {}));
  const swarmKeys = new Set(Object.keys(swarmMod.english || {}));

  for (const [file, source] of sourcesMap) {
    const rel = relative(root, file).replaceAll('\\', '/');
    if (rel.startsWith('tests/') || rel.startsWith('scripts/') || rel.endsWith('/i18n.js')) continue;
    const isSwarm = rel.startsWith('mcp_app/swarm/');
    const missing = new Set();
    for (const key of staticTrKeys(source)) {
      if (!CJK_RE.test(key)) continue;
      if (uiKeys.has(key) || (isSwarm && swarmKeys.has(key))) continue;
      missing.add(key);
    }
    for (const key of missing) {
      parityFailures.push(`${rel}: missing EN i18n translation for tr(${JSON.stringify(key)})`);
    }
  }
  return parityFailures;
}

collectSources(root);
sourceFiles.sort();
const failures = await checkSyntax(sourceFiles);
const sources = new Map(sourceFiles.map((file) => [file, readFileSync(file, 'utf8')]));

for (const [file, source] of sources) {
  const rel = relative(root, file).replaceAll('\\', '/');
  for (const specifier of relativeImports(source)) {
    const target = resolveImport(file, specifier);
    if (!target) failures.push(`${rel}: unresolved relative import ${JSON.stringify(specifier)}`);
    const targetRel = relative(root, target || resolve(dirname(file), specifier)).replaceAll('\\', '/');
    if ((rel.startsWith('core/') || rel.startsWith('magpie_plugin/')) && targetRel.startsWith('plugin/')) {
      failures.push(`${rel}: forbidden cross-boundary import ${JSON.stringify(specifier)}`);
    }
  }
  if (rel !== 'mcp_app/narrator-bootstrap.js' && /\.\s*innerHTML\b|\[\s*['"]innerHTML['"]\s*\]/.test(source)) {
    const regression = addedLines(rel, source).some((line) => /\.\s*innerHTML\b|\[\s*['"]innerHTML['"]\s*\]/.test(line));
    if (regression) failures.push(`${rel}: new innerHTML usage is only allowed in mcp_app/narrator-bootstrap.js`);
  }
}

for (const [file, fallbackLines] of refactoredModules) {
  const fullPath = join(root, file);
  if (!existsSync(fullPath)) {
    failures.push(`${file}: expected refactored module is missing`);
    continue;
  }
  const baseline = baselineLines(file) ?? fallbackLines;
  const current = lineCount(readFileSync(fullPath, 'utf8'));
  if (current > baseline) failures.push(`${file}: line-count regression (${current} > ${baseline})`);
}

failures.push(...await checkI18nParity(sources));

if (failures.length) {
  for (const failure of failures) console.error(`[lint-check] ${failure}`);
  process.exitCode = 1;
} else {
  console.log(`[lint-check] OK: ${sourceFiles.length} source files passed syntax, import, boundary, innerHTML, i18n parity, and size guards.`);
}
