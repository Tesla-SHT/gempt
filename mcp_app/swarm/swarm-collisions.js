import { locale } from '../../magpie_plugin/ui/i18n.js';
import { node } from './board.js';
import { workerVisualState } from './overview.js';

const SYSTEM_ROLES = new Set(['coordinator', 'narrator', 'monitor']);
const ACTIVE_STATES = new Set(['working', 'waiting_reply', 'queued', 'running', 'waiting_gemini', 'waiting_approval']);

const bi = (zh, en, ...args) => (locale() === 'en' ? en : zh).replace(/\{(\d+)\}/g, (_, i) => args[i] ?? '');

export function normalizeFilePath(raw) {
  if (typeof raw !== 'string') return '';
  let cleaned = raw.trim();
  if (!cleaned) return '';
  // Strip git status --porcelain prefix if present (e.g. "M  src/a.js" or "?? src/b.js").
  cleaned = cleaned.replace(/^(?:[MADRCU?!]{1,2})\s+/, '');
  // Handle git rename notation "old -> new" by taking destination path.
  if (cleaned.includes(' -> ')) cleaned = cleaned.split(' -> ').pop().trim();
  cleaned = cleaned.replace(/^["']|["']$/g, '').replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!cleaned || cleaned === '.' || cleaned.split('/').includes('..')) return '';
  return cleaned;
}

function isGlobPattern(pattern) {
  return /[*?[\]]/.test(pattern);
}

function globToRegExp(pattern) {
  let out = '^';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return new RegExp(`${out}$`);
}

export function pathMatchesPattern(filePath, pattern) {
  const f = normalizeFilePath(filePath);
  const p = normalizeFilePath(pattern);
  if (!f || !p) return false;
  if (f === p) return true;
  if (!isGlobPattern(p)) return f.startsWith(`${p}/`);
  return globToRegExp(p).test(f);
}

export function patternsOverlap(a, b) {
  const na = normalizeFilePath(a);
  const nb = normalizeFilePath(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (!isGlobPattern(na) && pathMatchesPattern(na, nb)) return true;
  if (!isGlobPattern(nb) && pathMatchesPattern(nb, na)) return true;
  if (isGlobPattern(na) && isGlobPattern(nb)) {
    const prefixA = na.split(/[*?[\]]/, 1)[0].replace(/\/+$/, '');
    const prefixB = nb.split(/[*?[\]]/, 1)[0].replace(/\/+$/, '');
    if (prefixA && prefixB && (prefixA === prefixB || prefixA.startsWith(`${prefixB}/`) || prefixB.startsWith(`${prefixA}/`))) {
      return true;
    }
  }
  return false;
}

export function collectWorkerPaths(worker = {}, worktreeState = null) {
  const concrete = new Map(); // path -> source ('worktree' | 'touched' | 'owned')
  const patterns = new Map(); // pattern -> source ('owned')

  const addConcrete = (raw, source) => {
    const p = normalizeFilePath(raw);
    if (!p) return;
    if (isGlobPattern(p)) {
      if (!patterns.has(p)) patterns.set(p, source);
      return;
    }
    const rank = { worktree: 3, touched: 2, owned: 1 };
    const prev = concrete.get(p);
    if (!prev || (rank[source] || 0) > (rank[prev] || 0)) concrete.set(p, source);
  };

  if (Array.isArray(worker.owned_paths)) {
    for (const item of worker.owned_paths) addConcrete(item, 'owned');
  }
  const touchedSources = [
    worker.touched_files,
    worker.changed_files,
    worker.files,
    worker.progress?.touched_files,
    worker.result?.touched_files,
    worker.telemetry?.touched_files,
  ];
  for (const list of touchedSources) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      addConcrete(typeof item === 'string' ? item : item?.path, 'touched');
    }
  }
  const diff = worktreeState?.diff;
  if (diff && typeof diff === 'object') {
    for (const item of Array.isArray(diff.files) ? diff.files : []) {
      addConcrete(typeof item === 'string' ? item : item?.path, 'worktree');
    }
    for (const item of Array.isArray(diff.file_diffs) ? diff.file_diffs : []) {
      addConcrete(item?.path, 'worktree');
    }
    for (const item of Array.isArray(diff.untracked_files) ? diff.untracked_files : []) {
      addConcrete(item, 'worktree');
    }
  }
  return { concrete, patterns };
}

export function detectFileCollisions(roster = [], worktreeStates = null, { includeKilled = false, activeOnly = false } = {}) {
  const workers = (Array.isArray(roster) ? roster : []).filter((worker) => {
    if (!worker?.name || SYSTEM_ROLES.has(worker.role)) return false;
    const state = workerVisualState(worker);
    if (!includeKilled && state === 'killed') return false;
    if (activeOnly && !ACTIVE_STATES.has(state)) return false;
    return true;
  });
  if (workers.length < 2) return [];

  const getWtState = (worker) => {
    if (!worktreeStates) return null;
    if (worktreeStates instanceof Map) {
      return worktreeStates.get(worker.run_id) || (worker.worktree_path ? worktreeStates.get(worker.worktree_path) : null) || null;
    }
    return worktreeStates[worker.run_id] || (worker.worktree_path ? worktreeStates[worker.worktree_path] : null) || null;
  };

  const entries = workers.map((worker) => ({
    name: worker.name,
    state: workerVisualState(worker),
    active: ACTIVE_STATES.has(workerVisualState(worker)),
    run_id: worker.run_id || null,
    worktree_path: worker.worktree_path || null,
    ...collectWorkerPaths(worker, getWtState(worker)),
  }));

  const collisionsByPath = new Map(); // path -> Map<workerName, { name, state, active, source, run_id }>
  const addHit = (path, entry, source) => {
    let map = collisionsByPath.get(path);
    if (!map) {
      map = new Map();
      collisionsByPath.set(path, map);
    }
    if (!map.has(entry.name)) {
      map.set(entry.name, { name: entry.name, state: entry.state, active: entry.active, source, run_id: entry.run_id });
    }
  };

  // 1. Concrete paths shared directly or matched by another worker's owned glob/directory.
  for (const entry of entries) {
    for (const [path, source] of entry.concrete) {
      addHit(path, entry, source);
      for (const other of entries) {
        if (other.name === entry.name) continue;
        if (other.concrete.has(path)) {
          addHit(path, other, other.concrete.get(path));
          continue;
        }
        for (const [pat, patSource] of other.patterns) {
          if (pathMatchesPattern(path, pat)) {
            addHit(path, other, patSource);
            break;
          }
        }
        // Directory-level concrete ownership (e.g. "src/api" vs "src/api/auth.js")
        for (const [otherPath, otherSource] of other.concrete) {
          if (otherPath !== path && pathMatchesPattern(path, otherPath)) {
            addHit(path, other, otherSource);
            break;
          }
        }
      }
    }
  }

  // 2. Shared glob patterns across 2+ workers when no concrete file already recorded them.
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      const a = entries[i];
      const b = entries[j];
      for (const [patA, srcA] of a.patterns) {
        for (const [patB, srcB] of b.patterns) {
          if (patternsOverlap(patA, patB)) {
            const key = patA.length >= patB.length ? patA : patB;
            addHit(key, a, srcA);
            addHit(key, b, srcB);
          }
        }
      }
    }
  }

  const results = [];
  for (const [path, workerMap] of collisionsByPath) {
    if (workerMap.size < 2) continue;
    const list = [...workerMap.values()].sort((a, b) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name));
    const activeCount = list.filter((w) => w.active).length;
    results.push({
      path,
      workers: list,
      activeCount,
      severity: activeCount >= 2 ? 'high' : 'warn',
    });
  }

  return results.sort((a, b) =>
    (b.severity === 'high' ? 1 : 0) - (a.severity === 'high' ? 1 : 0)
    || b.workers.length - a.workers.length
    || a.path.localeCompare(b.path));
}

export function renderCollisionBanner(collisions = [], { onSelectWorker, title } = {}) {
  if (!Array.isArray(collisions) || !collisions.length) return null;
  const highCount = collisions.filter((item) => item.severity === 'high').length;
  const card = node('section', '', 'sw-collision-card collision-banner');
  card.setAttribute('role', 'alert');
  card.dataset.severity = highCount > 0 ? 'high' : 'warn';

  const head = node('header', '', 'sw-collision-head');
  head.append(
    node('strong', title || bi('文件重叠预警', 'File Collision Warning'), 'sw-collision-title'),
    node('span', bi('{0} 处重叠路径', collisions.length === 1 ? '1 overlapping path' : '{0} overlapping paths', collisions.length), 'sw-collision-count'),
  );
  card.append(head);

  const list = node('ul', '', 'sw-collision-list');
  for (const item of collisions.slice(0, 12)) {
    const li = node('li', '', 'sw-collision-item');
    li.dataset.severity = item.severity;
    li.append(node('code', item.path, 'sw-collision-path mono'));
    const workersWrap = node('span', '', 'sw-collision-workers');
    for (const worker of item.workers) {
      const label = `@${worker.name}`;
      const pill = onSelectWorker
        ? node('button', label, 'sw-collision-worker mono')
        : node('span', label, 'sw-collision-worker mono');
      if (onSelectWorker) {
        pill.type = 'button';
        pill.onclick = () => onSelectWorker(worker, item);
      }
      pill.dataset.active = String(worker.active);
      pill.dataset.source = worker.source;
      pill.title = `${label} (${worker.source} · ${worker.state})`;
      workersWrap.append(pill);
    }
    li.append(workersWrap);
    list.append(li);
  }
  if (collisions.length > 12) {
    const remaining = collisions.length - 12;
    list.append(node('li', bi('另有 {0} 处重叠路径未展开', remaining === 1 ? '+1 more overlapping path' : '+{0} more overlapping paths', remaining), 'sw-collision-more'));
  }
  card.append(list);
  return card;
}
