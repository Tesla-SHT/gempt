import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { compactCommandsForPersistence } from './command-output.mjs';
import { resolveSessionsDir } from './config.mjs';
import { closeRunStoreCache, openRunStoreSync, resolveRunDbPath } from './run-store.mjs';
import { changedFiles } from './runs-io.mjs';
import { openDatabaseSync } from './sqlite.mjs';

const TERMINAL_STATES = new Set(['finished', 'failed', 'interrupted', 'cancelled']);
const BATCH_SIZE = 50;

function dbBytes(dbPath) {
  const main = statSync(dbPath, { throwIfNoEntry: false })?.size || 0;
  const wal = statSync(`${dbPath}-wal`, { throwIfNoEntry: false })?.size || 0;
  return main + wal;
}

function previewEntry(entry, limit, archived) {
  if (!entry || typeof entry !== 'object') return entry;
  if (typeof entry.output !== 'string' || Buffer.byteLength(entry.output) <= limit) return entry;
  const bytes = Buffer.from(entry.output);
  const markerReserve = archived ? 72 : 52;
  const half = Math.max(16, Math.floor((limit - markerReserve) / 2));
  let head = half;
  let tail = bytes.length - half;
  while (head > 0 && (bytes[head] & 0xc0) === 0x80) head--;
  while (tail < bytes.length && (bytes[tail] & 0xc0) === 0x80) tail++;
  if (tail <= head) return entry;
  const marker = `\n...[truncated ${tail - head} bytes${archived ? '; see commands.jsonl' : ''}]...\n`;
  return {
    ...entry,
    output_bytes: entry.output_bytes ?? bytes.length,
    output: bytes.toString('utf8', 0, head) + marker + bytes.toString('utf8', tail),
  };
}

function compactRecord(record, runDir, { dryRun, archiveCommands }) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
  const result = record.result;
  const archivePath = join(runDir, 'commands.jsonl');
  const cmds = result?.commands;
  if (Array.isArray(cmds)) {
    const oversized = cmds.length > 50 || cmds.some((e) => typeof e?.output === 'string' && Buffer.byteLength(e.output) > 2048);
    if (oversized) {
      if (!dryRun && archiveCommands && existsSync(runDir) && !existsSync(archivePath)) {
        compactCommandsForPersistence(record, runDir);
      } else {
        const archivedFlag = existsSync(archivePath);
        const recent = cmds.slice(-50);
        const failures = cmds.filter((e) => Number.isInteger(e?.exit_code) && e.exit_code !== 0);
        result.command_count ??= cmds.length;
        result.failed_command_count ??= failures.length;
        if (failures.length) {
          result.failed_commands ??= failures.map(({ command, exit_code, output }) => ({
            command,
            exit_code,
            output_tail: typeof output === 'string' ? output.slice(-240) : undefined,
          }));
        }
        result.commands = recent.map((entry) => previewEntry(entry, 2048, archivedFlag));
      }
    } else if (result.command_count == null) {
      result.command_count = cmds.length;
    }
  }

  if (TERMINAL_STATES.has(record.state) && record.progress && typeof record.progress === 'object') {
    const prog = record.progress;
    if (Array.isArray(prog.recent_commands)) {
      prog.command_count ??= prog.recent_commands.length;
      prog.recent_commands = prog.recent_commands
        .slice(-5)
        .map((entry) => previewEntry(entry, 512, false));
    }
    if (typeof prog.last_message === 'string' && typeof result?.text === 'string') {
      if (result.text === prog.last_message || result.text.endsWith(prog.last_message)) {
        delete prog.last_message;
      }
    }
  }

  if (record.before !== undefined || record.after !== undefined) {
    const files = changedFiles(record);
    if (Array.isArray(files) && files.length) record.changed_files = files;
    delete record.before;
    delete record.after;
  }
  return true;
}

export function compactRunsDatabase(sessionsDir, { dryRun = false, archiveCommands = true } = /** @type {Record<string, any>} */ ({})) {
  const resolved = resolveSessionsDir(sessionsDir);
  const dbPath = resolveRunDbPath(resolved);
  if (!existsSync(dbPath)) {
    return {
      ok: true,
      db_path: dbPath,
      missing: true,
      dry_run: Boolean(dryRun),
      rows_total: 0,
      rows_compacted: 0,
      before_bytes: 0,
      after_bytes: 0,
      saved_bytes: 0,
      reduction_pct: 0,
    };
  }

  closeRunStoreCache(resolved);
  const beforeBytes = dbBytes(dbPath);
  const db = dryRun
    ? openDatabaseSync(dbPath)
    : openRunStoreSync(resolved, { backfill: false });

  let rowsTotal = 0;
  let rowsCompacted = 0;
  let estimatedSavedBytes = 0;
  try {
    let lastRowId = 0;
    while (true) {
      const batch = db.all(
        'SELECT rowid, run_id, state_json FROM runs WHERE rowid > ? ORDER BY rowid ASC LIMIT ?',
        lastRowId,
        BATCH_SIZE,
      );
      if (!batch.length) break;
      lastRowId = batch.at(-1).rowid;
      rowsTotal += batch.length;

      const updates = [];
      for (const row of batch) {
        let record;
        try { record = JSON.parse(row.state_json); } catch { continue; }
        const runDir = join(resolved, 'runs', row.run_id);
        compactRecord(record, runDir, { dryRun, archiveCommands });
        const nextJson = JSON.stringify(record);
        if (nextJson !== row.state_json && Buffer.byteLength(nextJson) <= Buffer.byteLength(row.state_json)) {
          rowsCompacted++;
          estimatedSavedBytes += Math.max(0, Buffer.byteLength(row.state_json) - Buffer.byteLength(nextJson));
          updates.push([nextJson, row.run_id]);
        }
      }
      if (!dryRun && updates.length) {
        db.transaction(() => {
          for (const [nextJson, runId] of updates) {
            db.run('UPDATE runs SET state_json = ? WHERE run_id = ?', nextJson, runId);
          }
        });
      }
    }

    if (!dryRun) {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE); VACUUM; PRAGMA wal_checkpoint(TRUNCATE);');
    }
  } finally {
    try { db.close(); } catch { /* ignore */ }
    closeRunStoreCache(resolved);
  }

  const afterBytes = dryRun ? Math.max(0, beforeBytes - estimatedSavedBytes) : dbBytes(dbPath);
  const savedBytes = Math.max(0, beforeBytes - afterBytes);
  const reductionPct = beforeBytes > 0 ? Number(((savedBytes / beforeBytes) * 100).toFixed(2)) : 0;
  return {
    ok: true,
    db_path: dbPath,
    dry_run: Boolean(dryRun),
    rows_total: rowsTotal,
    rows_compacted: rowsCompacted,
    before_bytes: beforeBytes,
    after_bytes: afterBytes,
    saved_bytes: savedBytes,
    reduction_pct: reductionPct,
  };
}
