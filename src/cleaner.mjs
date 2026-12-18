import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  findStaleIndexIds, ID_PATTERN, INDEX_TABLES, inspectKind, isSystemId, itemPaths, itemSizes, lockPaths, lockReason,
  readConversationIndex, resolvePaths, statExisting,
} from './scanner.mjs';
import { ZH } from './i18n-zh.mjs';

const POWERSHELL_JSON = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$items = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
`;

function powershellJson(command, input, timeout) {
  const run = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', POWERSHELL_JSON + command], {
    input: JSON.stringify(input), encoding: 'utf8', windowsHide: true, timeout,
  });
  if (run.error) throw run.error;
  if (run.status !== 0) throw new Error(run.stderr.trim() || `PowerShell exit code ${run.status}`);
  return JSON.parse(run.stdout);
}

const PROBE_COMMAND = String.raw`
$locked = @(
  foreach ($p in $items) {
    try {
      $handle = [System.IO.File]::Open($p, 'Open', 'Read', 'None')
      $handle.Dispose()
    } catch [System.IO.IOException] {
      $p
    }
  }
)
ConvertTo-Json -InputObject $locked -Compress
`;

export function probeLocksBatch(filePaths) {
  const existing = [...new Set(filePaths)].filter(file => statExisting(file));
  if (!existing.length) return new Map(filePaths.map(file => [file, false]));
  const locked = new Set(powershellJson(PROBE_COMMAND, existing, 15000));
  return new Map(filePaths.map(file => [file, locked.has(file)]));
}

const RECYCLE_COMMAND = String.raw`
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class SilentRecycle
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct SHFILEOPSTRUCT
    {
        public IntPtr hwnd;
        public uint wFunc;
        public IntPtr pFrom;
        public IntPtr pTo;
        public ushort fFlags;
        [MarshalAs(UnmanagedType.Bool)] public bool fAnyOperationsAborted;
        public IntPtr hNameMappings;
        public IntPtr lpszProgressTitle;
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int SHFileOperationW(ref SHFILEOPSTRUCT operation);

    public static void Delete(string[] paths)
    {
        var operation = new SHFILEOPSTRUCT {
            wFunc = 3, // FO_DELETE
            fFlags = 0x0454, // FOF_SILENT | FOF_NOCONFIRMATION | FOF_ALLOWUNDO | FOF_NOERRORUI
            pFrom = Marshal.StringToHGlobalUni(string.Join("\0", paths) + "\0\0")
        };
        try
        {
            int result = SHFileOperationW(ref operation);
            if (result != 0 || operation.fAnyOperationsAborted)
                throw new InvalidOperationException(string.Format(
                    "SHFileOperationW returned 0x{0:X}; aborted: {1}", result, operation.fAnyOperationsAborted));
        }
        finally
        {
            Marshal.FreeHGlobal(operation.pFrom);
        }
    }
}
'@
$results = @(
  foreach ($item in $items) {
    try {
      $targets = @(
        foreach ($file in $item.targets) {
          if (Test-Path -LiteralPath $file.path) {
            if ((Test-Path -LiteralPath $file.path -PathType Container) -ne $file.directory) { throw $file.path }
            $file.path
          }
        }
      )
      if ($targets.Count) {
        [SilentRecycle]::Delete([string[]]$targets)
        foreach ($target in $targets) {
          if (Test-Path -LiteralPath $target) { throw ("SHFileOperationW left target: " + $target) }
        }
      }
      @{ id = $item.id; error = $null }
    } catch {
      @{ id = $item.id; error = $_.Exception.Message }
    }
  }
)
ConvertTo-Json -InputObject $results -Compress
`;

function recycleBatch(items) {
  return powershellJson(RECYCLE_COMMAND, items, 35000);
}

function validateId(id, env = process.env) {
  if (typeof id !== 'string' || !ID_PATTERN.test(id) || isSystemId(id)) throw new Error(`无效会话 ID：${id}`);
  if (id.toLowerCase() === env.ANTIGRAVITY_CONVERSATION_ID?.toLowerCase()) {
    throw new Error(ZH.toast.deleteBlockedLocked);
  }
}

function validateMode(mode) {
  if (mode !== 'recycle' && mode !== 'permanent') throw new Error(`无效清理模式：${mode}`);
}

function assertOrdinaryPath(file, directory) {
  let current = path.resolve(file);
  const stat = statExisting(current);
  if (stat && !(directory ? stat.isDirectory() : stat.isFile())) throw new Error(`Unexpected file type: ${current}`);
  for (current = path.dirname(current); current !== path.dirname(current); current = path.dirname(current)) {
    const ancestor = statExisting(current);
    if (ancestor && !ancestor.isDirectory()) throw new Error(`Unexpected directory type: ${current}`);
  }
}

function deletionTargets(files) {
  // Keep the DB until the other removals succeed so a failed item remains classifiable.
  const targets = [
    { path: files.brain, directory: true },
    ...[files.presence, files.shm, files.wal, files.db].map(file => ({ path: file, directory: false })),
  ];
  for (const target of targets) assertOrdinaryPath(target.path, target.directory);
  return targets;
}

function permanentlyDelete(targets) {
  for (const target of targets) {
    assertOrdinaryPath(target.path, target.directory);
    fs.rmSync(target.path, { recursive: target.directory, force: true });
  }
}

function queuePath(dataDir) {
  return path.resolve(dataDir, 'pending-cleanup.json');
}

function emptyQueue() {
  return { deletedIndexIds: [], pendingFileDeletes: [] };
}

function parseQueue(text) {
  const queue = text ? JSON.parse(text.replace(/^\uFEFF/, '')) : emptyQueue();
  if (!Array.isArray(queue.deletedIndexIds) || !Array.isArray(queue.pendingFileDeletes)) {
    throw new Error('Invalid pending-cleanup.json');
  }
  return queue;
}

export function getOfflineQueue(dataDir) {
  const file = queuePath(dataDir);
  assertOrdinaryPath(file, false);
  return parseQueue(statExisting(file) ? fs.readFileSync(file, 'utf8') : '');
}

function writeQueue(dataDir, queue) {
  const file = queuePath(dataDir);
  assertOrdinaryPath(file, false);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tempDir = fs.mkdtempSync(path.join(path.dirname(file), '.pending-cleanup-'));
  const tempFile = path.join(tempDir, 'pending-cleanup.json');
  try {
    fs.writeFileSync(tempFile, JSON.stringify(queue, null, 2) + '\n');
    fs.renameSync(tempFile, file);
  } finally {
    fs.rmSync(tempFile, { force: true });
    fs.rmdirSync(tempDir);
  }
  return queue;
}

export function clearOfflineQueue(dataDir) {
  return writeQueue(dataDir, emptyQueue());
}

export async function deleteItems({
  ids, kind, mode = 'recycle', confirmSubagentUnlock, paths: options, dataDir,
  probeLocks = probeLocksBatch, env = process.env, fetchImpl = fetch,
}) {
  validateMode(mode);
  if (!['side_question', 'subagent', 'orphan'].includes(kind)) throw new Error(`不支持的条目类型：${kind}`);
  if (kind === 'subagent' && !confirmSubagentUnlock) throw new Error(ZH.toolbar.subagentReadOnlyHint);
  for (const id of ids) validateId(id, env);
  const uniqueIds = [...new Map(ids.map(id => [id.toLowerCase(), id])).values()];
  const paths = resolvePaths(options);
  const candidates = uniqueIds.map(id => {
    const files = itemPaths(paths, id);
    const targets = deletionTargets(files);
    return { id, files, targets };
  });
  const index = await readConversationIndex(paths, { env, fetchImpl });
  const locks = probeLocks(candidates.flatMap(candidate => lockPaths(candidate.files)));
  const result = { mode, deleted: [], skippedLocked: [], errors: [], totalFreedBytes: 0 };
  const ready = [];
  for (const candidate of candidates) {
    const { id, files } = candidate;
    if (lockReason(id, files, locks, env)) {
      result.skippedLocked.push(id);
      continue;
    }
    if (inspectKind(paths, id, index) !== kind) throw new Error(`条目类型不匹配，已拦截：${id}`);
    ready.push({ ...candidate, size: itemSizes(files).total });
  }
  if (!ready.length) return result;
  const queue = kind === 'orphan' ? null : getOfflineQueue(dataDir);
  const outcomes = mode === 'recycle' ? recycleBatch(ready) : ready.map(({ id, targets }) => {
    try {
      permanentlyDelete(targets);
      return { id };
    } catch (error) {
      return { id, error: error.message };
    }
  });
  const sizes = new Map(ready.map(item => [item.id, item.size]));
  for (const outcome of outcomes) {
    if (outcome.error) result.errors.push({ id: outcome.id, message: outcome.error });
    else {
      result.deleted.push(outcome.id);
      result.totalFreedBytes += sizes.get(outcome.id);
    }
  }
  if (queue && result.deleted.length) {
    queue.deletedIndexIds = [...new Set([...queue.deletedIndexIds, ...result.deleted])];
    queue.pendingFileDeletes = queue.pendingFileDeletes.filter(entry => !result.deleted.includes(entry.id));
    writeQueue(dataDir, queue);
  }
  return result;
}

export async function queueOfflineDelete({
  id, title = '', mode = 'recycle', paths: options, dataDir, env = process.env, fetchImpl = fetch,
}) {
  validateId(id, env);
  validateMode(mode);
  const paths = resolvePaths(options);
  const index = await readConversationIndex(paths, { env, fetchImpl });
  validateId(id, env);
  deletionTargets(itemPaths(paths, id));
  const kind = inspectKind(paths, id, index);
  // The offline tool has no subagent-unlock argument.
  if (kind === 'subagent') throw new Error(ZH.toolbar.subagentReadOnlyHint);
  if (!kind) throw new Error(`仅支持对隐藏侧边对话或孤儿目录排队清理：${id}`);
  const queue = getOfflineQueue(dataDir);
  queue.pendingFileDeletes = queue.pendingFileDeletes.filter(entry => entry.id.toLowerCase() !== id.toLowerCase());
  queue.pendingFileDeletes.push({ id, title, kind, mode, queuedAt: new Date().toISOString() });
  return writeQueue(dataDir, queue);
}

// This function is embedded in the exported script and must run independently of the plugin.
async function runOffline({ dataDir, paths, lockCommand, recycleCommand, blockedMessage, idPattern, indexTables, activeId }) {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const { DatabaseSync } = await import('node:sqlite');
  const { pathToFileURL } = await import('node:url');

  function existing(file) {
    return fs.lstatSync(file, { throwIfNoEntry: false });
  }

  function assertType(file, directory) {
    const stat = existing(file);
    if (stat && !(directory ? stat.isDirectory() : stat.isFile())) throw new Error(`Unexpected file type: ${file}`);
    for (let dir = path.dirname(file); dir !== path.dirname(dir); dir = path.dirname(dir)) {
      const parent = existing(dir);
      if (parent && !parent.isDirectory()) throw new Error(`Unexpected directory type: ${dir}`);
    }
    return stat;
  }

  const validId = new RegExp(idPattern);
  const reservedIds = ['tempmediastorage', activeId, process.env.ANTIGRAVITY_CONVERSATION_ID?.toLowerCase()];
  function canCleanId(id) {
    return typeof id === 'string' && validId.test(id) && !reservedIds.includes(id.toLowerCase());
  }

  function validateId(id) {
    if (!canCleanId(id)) throw new Error(`Invalid ID: ${id}`);
  }

  function powerShell(command, input) {
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
      input: JSON.stringify(input), encoding: 'utf8', timeout: 60000, windowsHide: true,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(result.stderr.trim() || `PowerShell exit code ${result.status}`);
    return JSON.parse(result.stdout);
  }

  const file = path.join(dataDir, 'pending-cleanup.json');
  assertType(file, false);
  assertType(paths.summariesDbPath, false);
  const original = fs.readFileSync(file, 'utf8');
  const queue = JSON.parse(original.replace(/^\uFEFF/, ''));
  if (!Array.isArray(queue.deletedIndexIds) || !Array.isArray(queue.pendingFileDeletes)) {
    throw new Error('Invalid pending-cleanup.json');
  }
  const ids = new Set(queue.deletedIndexIds);
  for (const id of ids) {
    validateId(id);
    if (assertType(path.join(paths.conversationsDir, `${id}.db`), false)) throw new Error(`Conversation exists: ${id}`);
  }
  const ready = queue.pendingFileDeletes.map(({ id, kind, mode }) => {
    validateId(id);
    if (mode !== 'recycle' && mode !== 'permanent') throw new Error(`Invalid delete mode: ${mode}`);
    if (kind !== 'side_question' && kind !== 'orphan') throw new Error(`Invalid kind: ${kind}`);
    const database = path.join(paths.conversationsDir, `${id}.db`);
    const files = [path.join(paths.presenceDir, `${id}.lock`), `${database}-shm`, `${database}-wal`, database];
    const targets = [{ path: path.join(paths.brainDir, id), directory: true },
      ...files.map(filePath => ({ path: filePath, directory: false }))];
    for (const target of targets) assertType(target.path, target.directory);
    if (existing(database)) {
      const db = new DatabaseSync(pathToFileURL(database).href + '?mode=ro&immutable=1', { readOnly: true });
      try {
        const meta = db.prepare('SELECT trajectory_type FROM trajectory_meta LIMIT 1').get();
        if (kind !== 'side_question' || meta?.trajectory_type !== 22) throw new Error(`Kind mismatch: ${id}`);
      } finally {
        db.close();
      }
    }
    if (kind === 'side_question') ids.add(id);
    return { id, files, mode, targets };
  });
  const files = ready.flatMap(item => item.files).filter(existing);
  if (files.length && powerShell(lockCommand, files).length) throw new Error(blockedMessage);
  const recycle = ready.filter(item => item.mode === 'recycle');
  if (recycle.length) {
    const failures = powerShell(recycleCommand, recycle).filter(result => result.error);
    if (failures.length) throw new Error(JSON.stringify(failures));
  }
  for (const item of ready) {
    if (item.mode === 'permanent') {
      for (const target of item.targets) fs.rmSync(target.path, { recursive: target.directory, force: true });
    }
  }
  if (existing(paths.summariesDbPath)) {
    const db = new DatabaseSync(paths.summariesDbPath);
    try {
      db.exec('BEGIN IMMEDIATE');
      const tables = new Set(db.prepare('SELECT name FROM sqlite_master').all().map(row => row.name));
      const index = indexTables.filter(table => tables.has(table));
      for (const table of index) {
        for (const { conversation_id: id } of db.prepare(`SELECT DISTINCT conversation_id FROM ${table}`).iterate()) {
          if (canCleanId(id)) ids.add(id);
        }
      }
      const remove = index.map(table => db.prepare(`DELETE FROM ${table} WHERE conversation_id = ?`));
      for (const id of ids) {
        if (existing(path.join(paths.conversationsDir, `${id}.db`))) continue;
        for (const statement of remove) statement.run(id);
      }
      db.exec('COMMIT');
    } finally {
      db.close();
    }
  }
  if (fs.readFileSync(file, 'utf8') !== original) throw new Error('pending-cleanup.json changed during cleanup');
  const temp = fs.mkdtempSync(path.join(dataDir, '.pending-cleanup-'));
  const replacement = path.join(temp, 'pending-cleanup.json');
  try {
    fs.writeFileSync(replacement, JSON.stringify({ deletedIndexIds: [], pendingFileDeletes: [] }) + '\n');
    fs.renameSync(replacement, file);
  } finally {
    fs.rmSync(replacement, { force: true });
    fs.rmdirSync(temp);
  }
}

function psString(value) {
  return `'${value.replaceAll("'", "''")}'`;
}

export function exportOfflineScript({ dataDir, paths: options, env = process.env, reveal = false }) {
  const paths = Object.fromEntries(Object.entries(resolvePaths(options)).map(([key, value]) => [key, path.resolve(value)]));
  const queue = getOfflineQueue(dataDir);
  const staleIndexCount = findStaleIndexIds(paths, { env }).length;
  const scriptPath = path.resolve(dataDir, 'cleanup-side-questions-offline.ps1');
  assertOrdinaryPath(scriptPath, false);
  const config = JSON.stringify({
    dataDir: path.resolve(dataDir), paths,
    lockCommand: POWERSHELL_JSON + PROBE_COMMAND, recycleCommand: POWERSHELL_JSON + RECYCLE_COMMAND,
    blockedMessage: ZH.toast.deleteBlockedLocked,
    idPattern: ID_PATTERN.source, indexTables: INDEX_TABLES,
    activeId: env.ANTIGRAVITY_CONVERSATION_ID?.toLowerCase(),
  });
  const scriptPreview = `$ErrorActionPreference = 'Stop'
if (Get-Process -Name '*language_server*' -ErrorAction SilentlyContinue) { throw ${psString(ZH.offlineModal.desc)} }
$summaries = ${psString(paths.summariesDbPath)}
if ([IO.File]::Exists($summaries)) {
  $handle = [IO.File]::Open($summaries, 'Open', 'Read', 'None')
  $handle.Dispose()
}
$OutputEncoding = [Text.UTF8Encoding]::new($false)
$program = @'
await (${runOffline.toString()})(${config});
'@
$program | & node --input-type=module -
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
${reveal ? `explorer.exe ${psString(`/select,"${scriptPath}"`)}\n` : ''}`;
  fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
  if (!statExisting(queuePath(dataDir))) writeQueue(dataDir, queue);
  fs.writeFileSync(scriptPath, '\uFEFF' + scriptPreview, 'utf8');
  if (reveal) {
    const run = spawnSync('explorer.exe', [`/select,${scriptPath}`], { windowsHide: true, timeout: 5000 });
    if (run.error) throw run.error;
  }
  return {
    scriptPath, scriptPreview,
    deletedIndexCount: queue.deletedIndexIds.length, pendingFileCount: queue.pendingFileDeletes.length, staleIndexCount,
  };
}
