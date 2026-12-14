import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Parse Linux `/proc/<pid>/stat` field 22 (`starttime` in clock ticks since boot).
 * Uses `lastIndexOf(')')` so process names containing spaces or parentheses never break parsing.
 */
export function parseLinuxProcStarttime(statContent) {
  const raw = String(statContent || '');
  const closeIdx = raw.lastIndexOf(')');
  if (closeIdx < 0) return null;
  const rest = raw.slice(closeIdx + 1).trim();
  if (!rest) return null;
  const fields = rest.split(/\s+/);
  // Field 3 is state (index 0 in `fields`); field 22 (starttime) is index 19.
  const starttime = fields[19];
  return starttime && /^\d+$/.test(starttime) ? `linux-ticks:${starttime}` : null;
}

export function parseWindowsCreationDate(rawOutput) {
  const text = String(rawOutput || '').trim();
  if (!text) return null;
  // PowerShell FileTimeUtc ticks (100ns integer)
  const digits = text.match(/\b(\d{15,20})\b/);
  if (digits) return `win-filetime:${digits[1]}`;
  // WMIC format: YYYYMMDDHHMMSS.ffffff+offset
  const wmic = text.match(/(\d{14}\.\d{6}[+-]\d{3})/);
  if (wmic) return `win-wmic:${wmic[1]}`;
  return null;
}

export function captureProcessIdentity(pid, { platform = process.platform } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  if (platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      return parseLinuxProcStarttime(stat);
    } catch {
      return null;
    }
  }
  if (platform === 'win32') {
    const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const ps = spawnSync(powershell, [
      '-NoProfile', '-NonInteractive', '-Command',
      `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue; if ($p -and $p.CreationDate) { $p.CreationDate.ToFileTimeUtc() }`,
    ], { encoding: 'utf8', timeout: 3000, windowsHide: true });
    if (ps.status === 0 && !ps.error) {
      const parsed = parseWindowsCreationDate(ps.stdout);
      if (parsed) return parsed;
    }
    return null;
  }
  // macOS / BSD fallback via ps lstart (pinned to C locale & UTC so TZ/LC_TIME never drift)
  const res = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    timeout: 2000,
    windowsHide: true,
  });
  if (res.status === 0 && !res.error) {
    const trimmed = String(res.stdout || '').trim().replace(/\s+/g, ' ');
    if (trimmed) return `posix-lstart:${trimmed}`;
  }
  return null;
}

function isPidSignalable(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * Compare a live PID's start-time identity against a recorded identity to prevent PID-reuse mis-kills.
 * Returns: 'match' | 'mismatch' | 'dead' | 'unknown'
 */
export function compareProcessIdentity(pid, expectedIdentity, {
  platform = process.platform,
  captureImpl = captureProcessIdentity,
  aliveImpl = isPidSignalable,
} = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return 'dead';
  if (!aliveImpl(pid)) return 'dead';
  if (!expectedIdentity || typeof expectedIdentity !== 'string') return 'unknown';
  const current = captureImpl(pid, { platform });
  if (!current) {
    return aliveImpl(pid) ? 'unknown' : 'dead';
  }
  return current === expectedIdentity ? 'match' : 'mismatch';
}
