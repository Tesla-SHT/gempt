import { statSync } from 'node:fs';
import { join } from 'node:path';
import { openSwarmDbAtPath, validateSwarmId } from './swarm-bus.mjs';

export const VALID_TASK_STATUSES = ['open', 'claimed', 'review', 'merged', 'blocked'];
export const COMPLETE_TASK_STATUSES = ['review', 'merged', 'blocked'];

const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const ACTIVE_CONFLICT_STATUSES = new Set(['claimed', 'review']);
const nowIso = () => new Date().toISOString();

function safeJsonParse(raw, fallback) {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function resolveTaskDbPath(dbPath) {
  if (typeof dbPath !== 'string' || !dbPath.trim()) {
    throw new Error('SQLite dbPath is required for swarm task ledger.');
  }
  const trimmed = dbPath.trim();
  if (trimmed === ':memory:') return trimmed;
  try {
    if (statSync(trimmed).isDirectory()) return join(trimmed, 'swarm.sqlite');
  } catch {
    // Path does not exist yet; openDatabaseSync will create parent directories.
  }
  return trimmed;
}

function withTaskDb(dbPath, fn, existingDb) {
  if (existingDb) return fn(existingDb);
  const db = openSwarmDbAtPath(resolveTaskDbPath(dbPath));
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function ensureSwarmRow(conn, swarmId, cwd = null) {
  const now = nowIso();
  conn.run(
    `INSERT OR IGNORE INTO swarms (id, cwd, created_at, updated_at)
     VALUES (?, ?, ?, ?)`,
    swarmId,
    cwd ?? null,
    now,
    now,
  );
  conn.run(
    `INSERT OR IGNORE INTO roster (swarm_id, name, role, state, channels_json, session_id, created_at, updated_at)
     SELECT id, 'coordinator', 'coordinator', 'waiting', '["*"]', host_conversation_id, created_at, updated_at
     FROM swarms WHERE id = ?`,
    swarmId,
  );
}

export function validateTaskId(id) {
  if (typeof id !== 'string' || !id.trim()) {
    throw new Error('Task id must be a non-empty string.');
  }
  const trimmed = id.trim();
  if (!TASK_ID_RE.test(trimmed) || trimmed.includes('..')) {
    throw new Error(`Invalid task id '${id}': expected 1-64 alphanumeric, '.', '-', or '_' characters.`);
  }
  return trimmed;
}

export function validateTaskStatus(status, allowed = VALID_TASK_STATUSES) {
  if (typeof status !== 'string' || !allowed.includes(status.trim())) {
    throw new Error(`Invalid task status '${status}': expected one of ${allowed.join(', ')}.`);
  }
  return status.trim();
}

export function normalizeOwner(owner) {
  if (owner == null) return null;
  const clean = String(owner).trim().toLowerCase().replace(/^@/, '');
  return clean || null;
}

export function normalizeOwnedPaths(paths) {
  if (paths == null) return [];
  if (!Array.isArray(paths)) {
    throw new Error('owned_paths must be an array of path strings.');
  }
  const out = [];
  const seen = new Set();
  for (const raw of paths) {
    if (typeof raw !== 'string') continue;
    const cleaned = raw.trim().replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (!cleaned || cleaned === '.') continue;
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out;
}

export function normalizeDependsOn(dependsOn) {
  if (dependsOn == null) return [];
  if (!Array.isArray(dependsOn)) {
    throw new Error('depends_on must be an array of task ID strings.');
  }
  const out = [];
  const seen = new Set();
  for (const raw of dependsOn) {
    const id = validateTaskId(raw);
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function hasGlobMeta(pattern) {
  return /[*?[\]]/.test(pattern);
}

function globToRegExp(rule) {
  let expression = '';
  for (let i = 0; i < rule.length; i += 1) {
    const char = rule[i];
    if (char === '*' && rule[i + 1] === '*') {
      i += 1;
      if (rule[i + 1] === '/') {
        expression += '(?:.*/)?';
        i += 1;
      } else {
        expression += '.*';
      }
    } else if (char === '*') {
      expression += '[^/]*';
    } else if (char === '?') {
      expression += '[^/]';
    } else {
      expression += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${expression}(?:/.*)?$`);
}

function globStaticPrefix(pattern) {
  const idx = pattern.search(/[*?[\]]/);
  const head = idx === -1 ? pattern : pattern.slice(0, idx);
  return head.replace(/\/+$/, '');
}

export function pathsOverlap(rawA, rawB) {
  const a = String(rawA || '').trim().replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
  const b = String(rawB || '').trim().replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!a || !b) return false;
  if (a === b) return true;

  const globA = hasGlobMeta(a);
  const globB = hasGlobMeta(b);

  if (!globA && !globB) {
    return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
  }
  if (globA && !globB) {
    try {
      if (globToRegExp(a).test(b)) return true;
    } catch { /* fall through */ }
    const prefix = globStaticPrefix(a);
    return !prefix || b === prefix || b.startsWith(`${prefix}/`) || prefix.startsWith(`${b}/`);
  }
  if (!globA && globB) {
    return pathsOverlap(b, a);
  }
  const prefixA = globStaticPrefix(a);
  const prefixB = globStaticPrefix(b);
  if (!prefixA || !prefixB) return true;
  return prefixA === prefixB || prefixA.startsWith(`${prefixB}/`) || prefixB.startsWith(`${prefixA}/`);
}

export function detectDependencyCycle(graph) {
  // 0 = unvisited, 1 = visiting (on stack), 2 = visited
  const color = new Map();
  const stack = [];
  const ids = [...graph.keys()].sort();

  const dfs = (node) => {
    color.set(node, 1);
    stack.push(node);
    const deps = graph.get(node) || [];
    for (const dep of deps) {
      if (!graph.has(dep)) continue;
      const state = color.get(dep) || 0;
      if (state === 1) {
        const startIdx = stack.indexOf(dep);
        return [...stack.slice(startIdx), dep];
      }
      if (state === 0) {
        const cycle = dfs(dep);
        if (cycle) return cycle;
      }
    }
    stack.pop();
    color.set(node, 2);
    return null;
  };

  for (const id of ids) {
    if ((color.get(id) || 0) === 0) {
      const cycle = dfs(id);
      if (cycle) return cycle;
    }
  }
  return null;
}

export function topologicalSortTasks(tasks) {
  const list = Array.isArray(tasks) ? tasks : [];
  const byId = new Map(list.map((t) => [t.id, t]));
  const inDegree = new Map();
  const dependents = new Map();

  for (const task of list) {
    inDegree.set(task.id, 0);
    dependents.set(task.id, []);
  }

  for (const task of list) {
    for (const depId of task.depends_on || []) {
      if (!byId.has(depId)) continue;
      inDegree.set(task.id, (inDegree.get(task.id) || 0) + 1);
      dependents.get(depId).push(task.id);
    }
  }

  const compareIds = (idA, idB) => {
    const a = byId.get(idA);
    const b = byId.get(idB);
    const timeCmp = String(a?.created_at || '').localeCompare(String(b?.created_at || ''));
    return timeCmp !== 0 ? timeCmp : idA.localeCompare(idB);
  };

  const ready = [...inDegree.entries()]
    .filter(([, deg]) => deg === 0)
    .map(([id]) => id)
    .sort(compareIds);

  const ordered = [];
  while (ready.length) {
    const currentId = ready.shift();
    ordered.push(byId.get(currentId));
    for (const nextId of dependents.get(currentId) || []) {
      const nextDeg = (inDegree.get(nextId) || 0) - 1;
      inDegree.set(nextId, nextDeg);
      if (nextDeg === 0) {
        ready.push(nextId);
        ready.sort(compareIds);
      }
    }
  }

  if (ordered.length !== list.length) {
    const graph = new Map(list.map((t) => [t.id, (t.depends_on || []).filter((d) => byId.has(d))]));
    const cycle = detectDependencyCycle(graph);
    const label = cycle ? cycle.join(' -> ') : 'dependency cycle detected';
    throw new Error(`Circular task dependency detected: ${label}`);
  }
  return ordered;
}

function formatTaskRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    swarm_id: row.swarm_id,
    title: row.title,
    description: row.description ?? null,
    status: row.status,
    owner: row.owner ?? null,
    owned_paths: safeJsonParse(row.owned_paths_json, []),
    depends_on: safeJsonParse(row.depends_on_json, []),
    worktree_run_id: row.worktree_run_id ?? null,
    worktree_path: row.worktree_path ?? null,
    verify_cmd: row.verify_cmd ?? null,
    notes: row.notes ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function resolveReadyStatuses({ readyStatuses, allowReviewDeps = false } = /** @type {Record<string, any>} */ ({})) {
  if (Array.isArray(readyStatuses) && readyStatuses.length) {
    return new Set(readyStatuses.map((s) => validateTaskStatus(s)));
  }
  return new Set(allowReviewDeps ? ['merged', 'review'] : ['merged']);
}

function computePathConflicts(task, otherTasks, activeStatuses = ACTIVE_CONFLICT_STATUSES) {
  if (!task || task.status === 'merged' || !task.owned_paths?.length) return [];
  const conflicts = [];
  for (const other of otherTasks) {
    if (!other || other.id === task.id) continue;
    if (!activeStatuses.has(other.status)) continue;
    if (!other.owned_paths?.length) continue;
    for (const p1 of task.owned_paths) {
      for (const p2 of other.owned_paths) {
        if (pathsOverlap(p1, p2)) {
          conflicts.push({
            task_id: other.id,
            owner: other.owner ?? null,
            status: other.status,
            path: p1,
            other_path: p2,
          });
        }
      }
    }
  }
  return conflicts;
}

function enrichTasks(allTasks, options = /** @type {Record<string, any>} */ ({})) {
  const readySet = resolveReadyStatuses(options);
  const byId = new Map(allTasks.map((t) => [t.id, t]));
  return allTasks.map((task) => {
    const blocking = [];
    for (const depId of task.depends_on) {
      const dep = byId.get(depId);
      const depStatus = dep ? dep.status : 'missing';
      if (!readySet.has(depStatus)) {
        blocking.push({
          id: depId,
          status: depStatus,
          owner: dep?.owner ?? null,
        });
      }
    }
    const unblocked = blocking.length === 0;
    const pathConflicts = computePathConflicts(task, allTasks);
    return {
      ...task,
      unblocked,
      blocking_dependencies: blocking,
      path_conflicts: pathConflicts,
      claimable: task.status === 'open' && unblocked,
    };
  });
}

function loadAllSwarmTasks(conn, swarmId) {
  return conn
    .all('SELECT * FROM swarm_tasks WHERE swarm_id = ? ORDER BY created_at ASC, id ASC', swarmId)
    .map(formatTaskRow);
}

function generateTaskId(existingIds) {
  let seq = existingIds.size + 1;
  while (existingIds.has(`task-${seq}`)) seq += 1;
  return `task-${seq}`;
}

export function createSwarmTasks(dbPath, swarmId, tasks, options = /** @type {Record<string, any>} */ ({})) {
  const id = validateSwarmId(swarmId);
  const rawList = Array.isArray(tasks) ? tasks : (tasks && typeof tasks === 'object' ? [tasks] : null);
  if (!rawList || !rawList.length) {
    throw new Error('At least one task definition is required.');
  }

  return withTaskDb(dbPath, (conn) => conn.transaction(() => {
    ensureSwarmRow(conn, id, options.cwd);
    const existingTasks = loadAllSwarmTasks(conn, id);
    const existingIds = new Set(existingTasks.map((t) => t.id));
    const graph = new Map(existingTasks.map((t) => [t.id, t.depends_on]));

    const prepared = [];
    const batchIds = new Set();
    const now = nowIso();

    for (const spec of rawList) {
      if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
        throw new Error('Each task must be a plain object.');
      }
      const title = String(spec.title ?? '').trim();
      if (!title) throw new Error('Task title must be a non-empty string.');

      const taskId = spec.id != null && String(spec.id).trim() !== ''
        ? validateTaskId(String(spec.id))
        : generateTaskId(new Set([...existingIds, ...batchIds]));

      if (batchIds.has(taskId)) {
        throw new Error(`Duplicate task id '${taskId}' in create batch.`);
      }
      if (existingIds.has(taskId) && !options.upsert) {
        throw new Error(`Task '${taskId}' already exists in swarm '${id}'.`);
      }

      const status = spec.status !== undefined ? validateTaskStatus(spec.status) : 'open';
      const owner = normalizeOwner(spec.owner);
      const ownedPaths = normalizeOwnedPaths(spec.owned_paths);
      const dependsOn = normalizeDependsOn(spec.depends_on);
      if (dependsOn.includes(taskId)) {
        throw new Error(`Task '${taskId}' cannot depend on itself.`);
      }

      batchIds.add(taskId);
      graph.set(taskId, dependsOn);
      prepared.push({
        id: taskId,
        swarm_id: id,
        title,
        description: spec.description != null ? String(spec.description) : null,
        status,
        owner,
        owned_paths: ownedPaths,
        depends_on: dependsOn,
        worktree_run_id: spec.worktree_run_id != null ? String(spec.worktree_run_id).trim() || null : null,
        worktree_path: spec.worktree_path != null ? String(spec.worktree_path).trim() || null : null,
        verify_cmd: spec.verify_cmd != null ? String(spec.verify_cmd).trim() || null : null,
        notes: spec.notes != null ? String(spec.notes) : null,
        created_at: now,
        updated_at: now,
      });
    }

    // Validate all dependency references exist in either existing rows or this batch.
    for (const item of prepared) {
      for (const depId of item.depends_on) {
        if (!graph.has(depId)) {
          throw new Error(`Task '${item.id}' depends on unknown task '${depId}'.`);
        }
      }
    }

    const cycle = detectDependencyCycle(graph);
    if (cycle) {
      throw new Error(`Circular task dependency detected: ${cycle.join(' -> ')}`);
    }

    for (const item of prepared) {
      conn.run(
        `INSERT INTO swarm_tasks
          (id, swarm_id, title, description, status, owner, owned_paths_json, depends_on_json,
           worktree_run_id, worktree_path, verify_cmd, notes, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(swarm_id, id) DO UPDATE SET
           title = excluded.title,
           description = excluded.description,
           status = excluded.status,
           owner = excluded.owner,
           owned_paths_json = excluded.owned_paths_json,
           depends_on_json = excluded.depends_on_json,
           worktree_run_id = excluded.worktree_run_id,
           worktree_path = excluded.worktree_path,
           verify_cmd = excluded.verify_cmd,
           notes = excluded.notes,
           updated_at = excluded.updated_at`,
        item.id,
        item.swarm_id,
        item.title,
        item.description,
        item.status,
        item.owner,
        JSON.stringify(item.owned_paths),
        JSON.stringify(item.depends_on),
        item.worktree_run_id,
        item.worktree_path,
        item.verify_cmd,
        item.notes,
        item.created_at,
        item.updated_at,
      );
    }

    conn.run('UPDATE swarms SET updated_at = ? WHERE id = ?', now, id);
    const enriched = enrichTasks(loadAllSwarmTasks(conn, id), options);
    const createdSet = new Set(prepared.map((item) => item.id));
    return {
      ok: true,
      swarm_id: id,
      created_count: prepared.length,
      tasks: enriched.filter((t) => createdSet.has(t.id)),
    };
  }), options.db);
}

export function listSwarmTasks(dbPath, swarmId, filters = /** @type {Record<string, any>} */ ({})) {
  const id = validateSwarmId(swarmId);
  return withTaskDb(dbPath, (conn) => {
    const allTasks = enrichTasks(loadAllSwarmTasks(conn, id), filters);

    const summary = {
      total: allTasks.length,
      open: 0,
      claimed: 0,
      review: 0,
      merged: 0,
      blocked: 0,
      claimable: 0,
    };
    for (const task of allTasks) {
      if (Object.hasOwn(summary, task.status)) summary[task.status] += 1;
      if (task.claimable) summary.claimable += 1;
    }

    let filtered = allTasks;
    if (filters.status != null && filters.status !== '') {
      const wanted = Array.isArray(filters.status)
        ? new Set(filters.status.map((s) => validateTaskStatus(s)))
        : new Set([validateTaskStatus(filters.status)]);
      filtered = filtered.filter((t) => wanted.has(t.status));
    }
    if (filters.owner != null && String(filters.owner).trim() !== '') {
      const wantedOwner = normalizeOwner(filters.owner);
      filtered = filtered.filter((t) => t.owner === wantedOwner);
    }
    if (filters.claimableOnly) {
      filtered = filtered.filter((t) => t.claimable);
    }

    return {
      ok: true,
      swarm_id: id,
      tasks: filtered,
      summary,
    };
  }, filters.db);
}

export function getSwarmTask(dbPath, swarmId, taskId, options = /** @type {Record<string, any>} */ ({})) {
  const id = validateSwarmId(swarmId);
  const cleanTaskId = validateTaskId(taskId);
  return withTaskDb(dbPath, (conn) => {
    const allTasks = enrichTasks(loadAllSwarmTasks(conn, id), options);
    return allTasks.find((t) => t.id === cleanTaskId) || null;
  }, options.db);
}

export function claimSwarmTask(dbPath, swarmId, taskId, owner, options = /** @type {Record<string, any>} */ ({})) {
  const id = validateSwarmId(swarmId);
  const cleanTaskId = validateTaskId(taskId);
  const cleanOwner = normalizeOwner(owner);
  if (!cleanOwner) {
    throw new Error('owner is required to claim a swarm task.');
  }
  const readySet = resolveReadyStatuses(options);

  return withTaskDb(dbPath, (conn) => conn.transaction(() => {
    const allTasks = loadAllSwarmTasks(conn, id);
    const byId = new Map(allTasks.map((t) => [t.id, t]));
    const target = byId.get(cleanTaskId);
    if (!target) {
      throw new Error(`Task '${cleanTaskId}' not found in swarm '${id}'.`);
    }

    if (target.status === 'merged') {
      throw new Error(`Task '${cleanTaskId}' is already merged and cannot be claimed.`);
    }
    if (target.status === 'review') {
      throw new Error(`Task '${cleanTaskId}' is already in review (owner: ${target.owner || 'unassigned'}).`);
    }
    if (target.status === 'claimed') {
      if (target.owner && target.owner !== cleanOwner) {
        throw new Error(`Task '${cleanTaskId}' is already claimed by '${target.owner}'.`);
      }
      if (target.owner === cleanOwner) {
        const enriched = enrichTasks(allTasks, options).find((t) => t.id === cleanTaskId);
        return {
          ok: true,
          swarm_id: id,
          task: enriched,
          already_claimed_by_owner: true,
          path_conflicts: enriched?.path_conflicts || [],
          warnings: [],
        };
      }
    }

    // Check dependencies inside the BEGIN IMMEDIATE transaction so concurrent updates are serialized.
    const unfinishedDeps = [];
    for (const depId of target.depends_on) {
      const dep = byId.get(depId);
      const depStatus = dep ? dep.status : 'missing';
      if (!readySet.has(depStatus)) {
        unfinishedDeps.push(`${depId} (${depStatus})`);
      }
    }
    if (unfinishedDeps.length) {
      throw new Error(`Task '${cleanTaskId}' is blocked by unfinished dependencies: ${unfinishedDeps.join(', ')}.`);
    }

    // Check owned_paths overlap against other actively claimed tasks.
    const claimedConflicts = computePathConflicts(target, allTasks, new Set(['claimed']));
    const warnings = claimedConflicts.map((c) => (
      `owned_paths overlap: '${c.path}' conflicts with active claimed task '${c.task_id}'`
      + ` (owner: ${c.owner || 'unassigned'}, path: '${c.other_path}')`
    ));
    if (claimedConflicts.length && options.strictPaths) {
      throw new Error(`Cannot claim task '${cleanTaskId}' due to owned_paths conflict: ${warnings.join('; ')}`);
    }

    const now = nowIso();
    const res = conn.run(
      `UPDATE swarm_tasks
       SET status = 'claimed', owner = ?, updated_at = ?
       WHERE swarm_id = ? AND id = ? AND status IN ('open', 'blocked')`,
      cleanOwner,
      now,
      id,
      cleanTaskId,
    );
    if (res.changes !== 1) {
      throw new Error(`Task '${cleanTaskId}' could not be claimed atomically.`);
    }
    conn.run('UPDATE swarms SET updated_at = ? WHERE id = ?', now, id);

    const updated = enrichTasks(loadAllSwarmTasks(conn, id), options).find((t) => t.id === cleanTaskId);
    return {
      ok: true,
      swarm_id: id,
      task: updated,
      already_claimed_by_owner: false,
      path_conflicts: claimedConflicts,
      warnings,
    };
  }), options.db);
}

export function updateSwarmTask(dbPath, swarmId, taskId, patch = /** @type {Record<string, any>} */ ({}), options = /** @type {Record<string, any>} */ ({})) {
  const id = validateSwarmId(swarmId);
  const cleanTaskId = validateTaskId(taskId);
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('Task update patch must be a plain object.');
  }

  return withTaskDb(dbPath, (conn) => conn.transaction(() => {
    const allTasks = loadAllSwarmTasks(conn, id);
    const existing = allTasks.find((t) => t.id === cleanTaskId);
    if (!existing) {
      throw new Error(`Task '${cleanTaskId}' not found in swarm '${id}'.`);
    }

    const sets = [];
    const params = [];

    if (Object.hasOwn(patch, 'title') && patch.title !== undefined) {
      const cleanTitle = String(patch.title).trim();
      if (!cleanTitle) throw new Error('Task title must be a non-empty string.');
      sets.push('title = ?');
      params.push(cleanTitle);
    }
    if (Object.hasOwn(patch, 'description') && patch.description !== undefined) {
      sets.push('description = ?');
      params.push(patch.description === null ? null : String(patch.description));
    }
    if (Object.hasOwn(patch, 'status') && patch.status !== undefined) {
      sets.push('status = ?');
      params.push(validateTaskStatus(patch.status));
    }
    if (Object.hasOwn(patch, 'owner') && patch.owner !== undefined) {
      sets.push('owner = ?');
      params.push(normalizeOwner(patch.owner));
    }
    if (Object.hasOwn(patch, 'owned_paths') && patch.owned_paths !== undefined) {
      sets.push('owned_paths_json = ?');
      params.push(JSON.stringify(normalizeOwnedPaths(patch.owned_paths)));
    }
    if (Object.hasOwn(patch, 'depends_on') && patch.depends_on !== undefined) {
      const nextDeps = normalizeDependsOn(patch.depends_on);
      if (nextDeps.includes(cleanTaskId)) {
        throw new Error(`Task '${cleanTaskId}' cannot depend on itself.`);
      }
      const graph = new Map(allTasks.map((t) => [t.id, t.id === cleanTaskId ? nextDeps : t.depends_on]));
      for (const depId of nextDeps) {
        if (!graph.has(depId)) {
          throw new Error(`Task '${cleanTaskId}' depends on unknown task '${depId}'.`);
        }
      }
      const cycle = detectDependencyCycle(graph);
      if (cycle) {
        throw new Error(`Circular task dependency detected: ${cycle.join(' -> ')}`);
      }
      sets.push('depends_on_json = ?');
      params.push(JSON.stringify(nextDeps));
    }
    if (Object.hasOwn(patch, 'worktree_run_id') && patch.worktree_run_id !== undefined) {
      sets.push('worktree_run_id = ?');
      params.push(patch.worktree_run_id === null ? null : String(patch.worktree_run_id).trim() || null);
    }
    if (Object.hasOwn(patch, 'worktree_path') && patch.worktree_path !== undefined) {
      sets.push('worktree_path = ?');
      params.push(patch.worktree_path === null ? null : String(patch.worktree_path).trim() || null);
    }
    if (Object.hasOwn(patch, 'verify_cmd') && patch.verify_cmd !== undefined) {
      sets.push('verify_cmd = ?');
      params.push(patch.verify_cmd === null ? null : String(patch.verify_cmd).trim() || null);
    }
    if (Object.hasOwn(patch, 'notes') && patch.notes !== undefined) {
      sets.push('notes = ?');
      params.push(patch.notes === null ? null : String(patch.notes));
    }

    if (sets.length) {
      const now = nowIso();
      sets.push('updated_at = ?');
      params.push(now, id, cleanTaskId);
      conn.run(`UPDATE swarm_tasks SET ${sets.join(', ')} WHERE swarm_id = ? AND id = ?`, ...params);
      conn.run('UPDATE swarms SET updated_at = ? WHERE id = ?', now, id);
    }

    const updated = enrichTasks(loadAllSwarmTasks(conn, id), options).find((t) => t.id === cleanTaskId);
    return {
      ok: true,
      swarm_id: id,
      task: updated,
    };
  }), options.db);
}

export function completeSwarmTask(dbPath, swarmId, taskId, input = /** @type {Record<string, any>} */ ({}), options = /** @type {Record<string, any>} */ ({})) {
  const id = validateSwarmId(swarmId);
  const cleanTaskId = validateTaskId(taskId);
  const targetStatus = validateTaskStatus(input.status || 'review', COMPLETE_TASK_STATUSES);
  const cleanOwner = normalizeOwner(input.owner);

  return withTaskDb(dbPath, (conn) => conn.transaction(() => {
    const beforeTasks = loadAllSwarmTasks(conn, id);
    const existing = beforeTasks.find((t) => t.id === cleanTaskId);
    if (!existing) {
      throw new Error(`Task '${cleanTaskId}' not found in swarm '${id}'.`);
    }
    if (cleanOwner && existing.owner && existing.owner !== cleanOwner && cleanOwner !== 'coordinator' && !options.force) {
      throw new Error(`Task '${cleanTaskId}' is owned by '${existing.owner}', not '${cleanOwner}'.`);
    }

    const beforeEnriched = new Map(enrichTasks(beforeTasks, options).map((t) => [t.id, t]));
    const nextOwner = existing.owner || cleanOwner || null;
    const nextRunId = input.worktree_run_id !== undefined
      ? (input.worktree_run_id === null ? null : String(input.worktree_run_id).trim() || null)
      : existing.worktree_run_id;
    const nextWtPath = input.worktree_path !== undefined
      ? (input.worktree_path === null ? null : String(input.worktree_path).trim() || null)
      : existing.worktree_path;
    const nextNotes = input.notes !== undefined
      ? (input.notes === null ? null : String(input.notes))
      : existing.notes;
    const now = nowIso();

    conn.run(
      `UPDATE swarm_tasks
       SET status = ?, owner = ?, worktree_run_id = ?, worktree_path = ?, notes = ?, updated_at = ?
       WHERE swarm_id = ? AND id = ?`,
      targetStatus,
      nextOwner,
      nextRunId,
      nextWtPath,
      nextNotes,
      now,
      id,
      cleanTaskId,
    );
    conn.run('UPDATE swarms SET updated_at = ? WHERE id = ?', now, id);

    const afterEnriched = enrichTasks(loadAllSwarmTasks(conn, id), options);
    const updated = afterEnriched.find((t) => t.id === cleanTaskId);
    const newlyUnblocked = afterEnriched
      .filter((t) => t.id !== cleanTaskId && t.unblocked && !beforeEnriched.get(t.id)?.unblocked)
      .map((t) => t.id);

    return {
      ok: true,
      swarm_id: id,
      task: updated,
      newly_unblocked: newlyUnblocked,
    };
  }), options.db);
}
