import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative } from 'node:path';
import { isSameOrInside, realOrResolve } from '../../../core/workspace-cwd.mjs';
import { expandUser } from '../backend.mjs';

const EXEC_SYSTEM_HEADER = [
  'You are executing a task delegated by Gemini (the human-facing orchestrator).',
  'Follow the scope and hard constraints strictly, verify your changes by running the requested checks,',
  'and conclude with a concise engineering report: changed files, exact commands run and results, and remaining risks.',
].join('\n');

function isSecretPath(relPath) {
  const parts = String(relPath || '').split(/[\\/]+/).filter(Boolean);
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === '.git' || lower === '.ssh' || lower === '.aws' || lower === '.gnupg') return true;
    if (lower === '.env' || lower.startsWith('.env.')) return true;
    if (lower === 'id_rsa' || lower === 'id_ed25519' || lower === 'id_ecdsa') return true;
    if (lower.endsWith('.pem') || lower.endsWith('.key')) return true;
  }
  return false;
}

export function readContextFiles(filePaths, cwd, limits = {}) {
  const byteLimit = (value) => Number.isFinite(value) && value > 0 ? Math.floor(value) : Infinity;
  const maxFileBytes = byteLimit(limits.max_context_file_bytes);
  const maxTotalBytes = byteLimit(limits.max_total_context_bytes);
  const list = Array.isArray(filePaths) ? filePaths : [];
  const blocks = [];
  const warnings = [];
  if (!list.length) return { blocks, warnings };
  if (!cwd) {
    throw new Error('cwd is required when file_paths are provided.');
  }

  const base = realOrResolve(cwd);
  let totalUsed = 0;

  for (const rawItem of list) {
    const rawStr = String(rawItem || '').trim();
    if (!rawStr) continue;
    const expanded = expandUser(rawStr);
    const candidate = isAbsolute(expanded) ? expanded : join(base, expanded);
    const resolvedFile = realOrResolve(candidate);

    if (!isSameOrInside(resolvedFile, base)) {
      throw new Error(`Context file is outside workspace: ${rawStr}`);
    }
    const rel = relative(base, resolvedFile);
    if (isSecretPath(rel) || isSecretPath(basename(resolvedFile))) {
      throw new Error(`Refused secret-shaped file path: ${rawStr}`);
    }
    if (!existsSync(resolvedFile)) {
      warnings.push(`Skipped missing file: ${rawStr}`);
      continue;
    }
    let st;
    try {
      st = statSync(resolvedFile);
    } catch (err) {
      warnings.push(`Failed to stat ${resolvedFile}: ${err.message}`);
      continue;
    }
    if (!st.isFile()) {
      warnings.push(`Skipped non-file path: ${rawStr}`);
      continue;
    }

    const remaining = maxTotalBytes - totalUsed;
    if (remaining <= 0) {
      warnings.push(`Total context budget (${maxTotalBytes} bytes) reached; skipped ${resolvedFile}`);
      continue;
    }

    const limit = Math.min(maxFileBytes, remaining);
    let buf;
    let fd;
    try {
      if (st.size <= limit) {
        buf = readFileSync(resolvedFile);
      } else {
        fd = openSync(resolvedFile, 'r');
        buf = Buffer.alloc(limit + 1);
        let offset = 0;
        while (offset < buf.length) {
          const n = readSync(fd, buf, offset, buf.length - offset, null);
          if (!n) break;
          offset += n;
        }
        buf = buf.subarray(0, offset);
      }
    } catch (err) {
      warnings.push(`Failed to read ${resolvedFile}: ${err.message}`);
      continue;
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* ignore */ }
      }
    }

    if (buf.includes(0)) {
      warnings.push(`Skipped binary file: ${resolvedFile}`);
      continue;
    }

    const truncated = buf.length > limit;
    let sliceLen = Math.min(buf.length, limit);
    while (truncated && sliceLen > 0 && (buf[sliceLen] & 0xc0) === 0x80) sliceLen--;
    const sliced = buf.subarray(0, sliceLen);
    totalUsed += sliceLen;
    const text = sliced.toString('utf-8');
    const lines = text.split(/\r?\n/);
    let numbered = lines.map((line, idx) => `${idx + 1}: ${line}`).join('\n');
    if (truncated) {
      const warning = `truncated at ${sliceLen} bytes of ${Math.max(st.size, buf.length)} total bytes`;
      numbered += `\n... [${warning}]`;
      warnings.push(`${resolvedFile}: ${warning}`);
    }
    blocks.push({ path: resolvedFile, content: numbered });
  }

  return { blocks, warnings };
}

export function buildConsultMessages({ goal, context = '', fileBlocks = [], constraints = '', expectedOutput = '' }, firstTurn) {
  const sections = [`## Goal\n${String(goal || '').trim()}`];
  if (String(context || '').trim()) sections.push(`## Context\n${String(context).trim()}`);
  if (String(constraints || '').trim()) sections.push(`## Hard Constraints\n${String(constraints).trim()}`);
  if (String(expectedOutput || '').trim()) {
    sections.push(`## Expected Output\n${String(expectedOutput).trim()}`);
  } else {
    sections.push(
      '## Expected Output\n1. Direct conclusion / recommendation\n2. Key reasoning, edge cases, and failure modes\n3. Concrete verification steps or exact next actions',
    );
  }
  const messages = [];
  if (fileBlocks.length) {
    const rendered = fileBlocks.map((blk) => `### File: ${blk.path}\n\`\`\`text\n${blk.content}\n\`\`\``);
    const files = `## Referenced Files\n${rendered.join('\n\n')}`;
    if (firstTurn) messages.push({ role: 'user', content: files });
    else sections.unshift(files);
  }
  return [...messages, { role: 'user', content: sections.join('\n\n') }];
}

export const EDIT_GUIDANCE = 'For edits, use the built-in editor or apply_patch if available on PATH. If unavailable, edit directly with node or python3. Never probe for editing tools or search filesystem trees for apply_patch.';

export function buildEditGuidance({ platform = process.platform, cli = '', model = '' } = {}) {
  const codexNonOpenAI = String(cli || '').trim().toLowerCase() === 'codex'
    && Boolean(model)
    && !/^(?:codex|openai)\//i.test(String(model).trim());
  const base = codexNonOpenAI
    ? 'For edits, use the built-in editor or edit directly with node or python3 (do not use apply_patch on fallback model metadata). Never probe for editing tools or search filesystem trees.'
    : EDIT_GUIDANCE;
  if (platform === 'win32') {
    return `${base} On Windows PowerShell 5.1, avoid piping non-ASCII text through stdin or default redirection (ASCII/GBK); write UTF-8 files directly via python/node with explicit UTF-8 encoding.`;
  }
  return base;
}

export function buildExecPrompt({
  goal,
  context = '',
  fileBlocks = [],
  constraints = '',
  verification = '',
  expectedReport = '',
  writable = false,
  isResume = false,
  cli = '',
  model = '',
  platform = process.platform,
}) {
  const sections = [];
  if (!isResume) sections.push(EXEC_SYSTEM_HEADER);
  sections.push(`## Goal\n${String(goal || '').trim()}`);
  if (writable) sections.push(buildEditGuidance({ platform, cli, model }));
  if (String(context || '').trim()) sections.push(`## Context\n${String(context).trim()}`);
  if (String(constraints || '').trim()) sections.push(`## Hard Constraints\n${String(constraints).trim()}`);
  if (fileBlocks.length) {
    const rendered = fileBlocks.map((blk) => `### File: ${blk.path}\n\`\`\`text\n${blk.content}\n\`\`\``);
    sections.push(`## Preloaded Files\n${rendered.join('\n\n')}`);
  }
  if (String(verification || '').trim()) sections.push(`## Required Verification\n${String(verification).trim()}`);
  if (String(expectedReport || '').trim()) {
    sections.push(`## Required Report\n${String(expectedReport).trim()}`);
  } else {
    sections.push(
      '## Required Report\nSummarize: (1) modified/created files, (2) exact commands run and observed pass/fail results, (3) any open risks or unverified gaps.',
    );
  }
  return sections.join('\n\n');
}