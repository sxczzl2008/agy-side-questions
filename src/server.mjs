import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  clearOfflineQueue, deleteItems, exportOfflineScript, getOfflineQueue, queueOfflineDelete,
} from './cleaner.mjs';
import { findStaleIndexIds, getPreview, resolvePaths, scanAll } from './scanner.mjs';
import { ZH } from './i18n-zh.mjs';

const resourceUri = 'ui://side-questions/app.html';
const mimeType = 'text/html;profile=mcp-app';
const resourceMeta = { ui: { prefersBorder: false } };
const directory = path.dirname(fileURLToPath(import.meta.url));
const appMetadata = { ui: { visibility: ['app'] } };
const previewKinds = {
  side_questions: 'side_question', side_question: 'side_question',
  subagents: 'subagent', subagent: 'subagent', orphans: 'orphan', orphan: 'orphan',
};
const tabs = { side_questions: 'sideQuestions', subagents: 'subagents', orphans: 'orphans' };
const deleteMode = z.enum(['recycle', 'permanent']).default('recycle');

function response(text, structuredContent) {
  return { content: [{ type: 'text', text }], structuredContent };
}

export function createServer({
  dataDir = path.join(process.env.LOCALAPPDATA || os.homedir(), 'agy-side-questions'),
  appHtml, paths, env, fetchImpl, probeLocks,
} = {}) {
  const server = new McpServer({ name: 'agy-side-questions', version: '1.0.0' });
  const options = { paths, env, fetchImpl, probeLocks, dataDir };
  server.registerResource(ZH.appTitle, resourceUri, { mimeType, _meta: resourceMeta }, async () => {
    const bundledHtml = path.join(directory, 'app.html');
    const file = appHtml ?? (fs.existsSync(bundledHtml) ? bundledHtml : path.resolve(directory, '../dist/app.html'));
    const text = await fs.promises.readFile(file, 'utf8');
    return { contents: [{ uri: resourceUri, mimeType, text, _meta: resourceMeta }] };
  });

  function register(name, title, inputSchema, meta, handler) {
    server.registerTool(name, { title, description: title, inputSchema, _meta: meta }, async args => {
      try {
        return await handler(args);
      } catch (error) {
        return { ...response(ZH.toast.errorPrefix + error.message, { error: error.message }), isError: true };
      }
    });
  }

  register('open_side_questions', ZH.appTitle, {
    tab: z.enum(['side_questions', 'subagents', 'orphans']).optional(),
    project_id: z.string().optional(),
  }, {
    ui: { resourceUri },
    'com.google.antigravity/ui': {
      entrypoints: [
        { type: 'global', title: ZH.appTitle },
        { type: 'aux_pane', title: ZH.appTitle, hideFloatingComposer: true },
      ],
    },
  }, async ({ tab = 'side_questions', project_id }) => {
    const { stats } = await scanAll(options);
    return response(ZH.toolText.openedSummary, {
      initialTab: tabs[tab], initialProjectId: project_id?.slice(0, 256) ?? null, stats,
    });
  });

  register('app_scan_all', ZH.toolbar.refresh, {}, appMetadata, async () => {
    const { staleIndexIds, ...scan } = await scanAll(options);
    const queue = getOfflineQueue(dataDir);
    const offlineQueueSummary = {
      deletedIdsCount: queue.deletedIndexIds.length,
      pendingLockedIdsCount: queue.pendingFileDeletes.length,
      staleIndexCount: staleIndexIds.length,
      totalCount: new Set([
        ...queue.deletedIndexIds, ...queue.pendingFileDeletes.map(entry => entry.id), ...staleIndexIds,
      ]).size,
    };
    return response(`${ZH.tabs.sideQuestions} ${scan.stats.sideQuestionsCount} · ${ZH.tabs.subagents} ${scan.stats.subagentsCount} · ${ZH.tabs.orphans} ${scan.stats.orphansCount}`,
      { ...scan, offlineQueueSummary });
  });

  register('app_get_preview', ZH.preview.sectionMeta, {
    id: z.string(), kind: z.enum(['side_questions', 'subagents', 'orphans', 'side_question', 'subagent', 'orphan']),
  }, appMetadata, async ({ id, kind }) => {
    const preview = await getPreview({ id, kind: previewKinds[kind], ...options });
    const label = preview.source === 'orphan' ? ZH.preview.sectionOrphanFiles
      : preview.usedWalFallback ? ZH.preview.sourceNoteWalFallback : ZH.preview.sourceNoteDb;
    return response(label, preview);
  });

  register('app_delete_items', ZH.toolbar.batchDelete, {
    ids: z.array(z.string()).min(1), kind: z.enum(['side_question', 'subagent', 'orphan']),
    mode: deleteMode, confirmSubagentUnlock: z.boolean().optional(),
  }, appMetadata, async args => {
    const deleted = await deleteItems({ ...args, ...options });
    const label = deleted.skippedLocked.length
      ? deleted.deleted.length ? ZH.toast.deletePartial : ZH.toast.deleteBlockedLocked
      : deleted.errors.length ? ZH.toast.errorPrefix + deleted.errors[0].message
        : deleted.mode === 'permanent' ? ZH.toast.deleteSuccessPermanent : ZH.toast.deleteSuccessRecycle;
    return response(label, deleted);
  });

  register('app_queue_offline', ZH.item.markPending, {
    id: z.string(), title: z.string().optional(), mode: deleteMode,
  }, appMetadata, async args => response(ZH.offlineModal.pendingFiles, await queueOfflineDelete({ ...args, ...options })));
  register('app_get_offline_queue', ZH.offlineModal.title, {}, appMetadata, () => {
    const queue = getOfflineQueue(dataDir);
    const staleIndexIds = findStaleIndexIds(resolvePaths(paths), { env });
    return response(queue.deletedIndexIds.length || queue.pendingFileDeletes.length || staleIndexIds.length
      ? ZH.offlineModal.title : ZH.offlineModal.emptyQueue, { ...queue, staleIndexIds });
  });
  register('app_export_offline_script', ZH.offlineModal.exportBtn, {}, appMetadata, () => {
    return response(ZH.toast.offlineExported, exportOfflineScript({ ...options, reveal: true }));
  });
  register('app_clear_offline_queue', ZH.offlineModal.clearQueueBtn, {}, appMetadata, () => {
    return response(ZH.offlineModal.emptyQueue, clearOfflineQueue(dataDir));
  });
  return server;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const { values } = parseArgs({ options: { 'data-dir': { type: 'string' }, 'app-html': { type: 'string' } } });
  const server = createServer({ dataDir: values['data-dir'], appHtml: values['app-html'] });
  await server.connect(new StdioServerTransport());
}
