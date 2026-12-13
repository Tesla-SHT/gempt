import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

function preview(entry, limit, archived) {
  if (typeof entry?.output !== 'string' || Buffer.byteLength(entry.output) <= limit) return entry;
  const bytes = Buffer.from(entry.output);
  const half = Math.floor((limit - 64) / 2);
  let head = half, tail = bytes.length - half;
  while ((bytes[head] & 0xc0) === 0x80) head--;
  while ((bytes[tail] & 0xc0) === 0x80) tail++;
  const marker = `\n...[truncated ${tail - head} bytes${archived ? '; see commands.jsonl' : ''}]...\n`;
  return { ...entry, output_bytes: entry.output_bytes ?? bytes.length, output: bytes.toString('utf8', 0, head) + marker + bytes.toString('utf8', tail) };
}

function archiveCommands(commands, directory) {
  mkdirSync(directory, { recursive: true });
  const temp = join(directory, `.commands-${randomUUID()}.tmp`);
  try {
    const fd = openSync(temp, 'wx', 0o600);
    try {
      for (const command of commands) writeFileSync(fd, JSON.stringify(command) + '\n');
    } finally { closeSync(fd); }
    renameSync(temp, join(directory, 'commands.jsonl'));
  } finally { rmSync(temp, { force: true }); }
}

export function compactCommandsForPersistence(record, directory) {
  const { result, progress } = record;
  if (Array.isArray(progress?.recent_commands)) {
    progress.recent_commands = progress.recent_commands.map(entry => preview(entry, 1024, false));
  }
  const commands = result?.commands;
  if (!Array.isArray(commands)) return;
  const recent = commands.slice(-50);
  const compact = recent.map(entry => preview(entry, 2048, true));
  if (commands.length > 50 || compact.some((entry, index) => entry !== recent[index])) {
    archiveCommands(commands, directory);
    const failures = commands.filter(entry => Number.isInteger(entry?.exit_code) && entry.exit_code !== 0);
    result.failed_command_count ??= failures.length;
    if (failures.length) result.failed_commands ??= failures.map(({ command, exit_code, output }) => ({
      command, exit_code, output_tail: typeof output === 'string' ? output.slice(-240) : undefined,
    }));
    result.commands = compact;
  }
  result.command_count ??= commands.length;
}

export function restoreCommandOutput(record, directory, raw) {
  const { result, progress } = record;
  if (!Array.isArray(result?.commands)) return record;
  let commands = result.commands;
  if (raw && directory && (result.command_count > commands.length || commands.some(entry => entry?.output_bytes > 2048))) {
    try {
      const archived = readFileSync(join(directory, 'commands.jsonl'), 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
      if (archived.length === result.command_count) commands = archived;
    } catch {}
  }
  const restored = { ...record, result: { ...result, commands } };
  const recent = progress?.recent_commands;
  if (Array.isArray(recent)) {
    const tail = commands.slice(-recent.length);
    restored.progress = { ...progress, recent_commands: recent.map((entry, index) => {
      const full = tail[index];
      if (!full || !entry?.output?.includes?.('...[truncated ') || entry.output_bytes <= 1024) return entry;
      return full.command === entry.command && full.exit_code === entry.exit_code && typeof full.output === 'string'
        && (full.output_bytes ?? Buffer.byteLength(full.output)) === entry.output_bytes ? full : entry;
    }) };
  }
  return restored;
}
