import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { fieldBytes, fieldString, fieldTimestamp, parseFields } from './protobuf.mjs';
import { probeLocksBatch } from './cleaner.mjs';
import { ZH } from './i18n-zh.mjs';

export const SYSTEM_BRAIN_DIRS = new Set(['tempmediaStorage']);
export const UNASSIGNED_PROJECT = '__unassigned__';
export const ID_PATTERN = /^[a-zA-Z0-9_-]{8,64}$/;
export const INDEX_TABLES = ['conversation_summaries', 'conversations_fts', 'conversation_parents'];

export function resolvePaths({
  agDir = path.join(os.homedir(), '.gemini', 'antigravity'),
  conversationsDir = path.join(agDir, 'conversations'),
  brainDir = path.join(agDir, 'brain'),
  presenceDir = path.join(agDir, 'presence'),
  summariesDbPath = path.join(agDir, 'conversation_summaries.db'),
  projectsDir = path.join(os.homedir(), '.gemini', 'config', 'projects'),
  appStoragePath = path.join(process.env.APPDATA || path.sep, 'Antigravity', 'app_storage.json'),
} = {}) {
  return { agDir, conversationsDir, brainDir, presenceDir, summariesDbPath, projectsDir, appStoragePath };
}

export function statExisting(file) {
  try {
    return fs.lstatSync(file);
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    return null;
  }
}

function entries(dir) {
  return statExisting(dir)?.isDirectory() ? fs.readdirSync(dir, { withFileTypes: true }) : [];
}

function readJson(file) {
  return statExisting(file)?.isFile() ? JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) : null;
}

function folderPath(uri) {
  if (!uri) return '';
  if (!uri.startsWith('file:')) return uri.replaceAll('\\', '/');
  const { hostname, pathname } = new URL(uri);
  const decoded = decodeURIComponent(pathname).replace(/^\/([a-z]:\/)/i, '$1');
  return hostname && hostname !== 'localhost' ? `//${hostname}${decoded}` : decoded;
}

function folderKey(uri) {
  const folder = folderPath(uri);
  return folder ? path.posix.normalize(folder.toLowerCase()).replace(/\/$/, '') : '';
}

function readProjects(paths) {
  const rawOrder = readJson(paths.appStoragePath)?.projectsOrder;
  const order = typeof rawOrder === 'string' ? JSON.parse(rawOrder) : rawOrder;
  const orderIds = Array.isArray(order) ? order : [];
  const projects = [];
  const folderIds = new Map();
  for (const entry of entries(paths.projectsDir)) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const project = readJson(path.join(paths.projectsDir, entry.name));
    if (!project?.id) continue;
    const folderUri = project.projectResources?.resources
      ?.map(resource => resource.folderUri || resource.gitFolder?.folderUri).find(Boolean) || '';
    const basename = path.posix.basename(folderPath(folderUri));
    const sidecarName = project.sidecar?.sidecarId && project.name === project.sidecar.sidecarId;
    const name = (sidecarName && folderUri ? basename : project.name || basename) || project.id;
    const index = orderIds.indexOf(project.id);
    projects.push({ id: project.id, name, folderUri, orderIndex: index === -1 ? 9999 : index });
  }
  projects.sort((a, b) => a.orderIndex - b.orderIndex || a.name.localeCompare(b.name, 'zh-CN'));
  for (const project of projects) {
    const key = folderKey(project.folderUri);
    if (key && !folderIds.has(key)) folderIds.set(key, project.id);
  }
  return { projects, folderIds, projectNames: new Map(projects.map(project => [project.id, project.name])) };
}

function openReadonly(file, immutable = true) {
  const url = pathToFileURL(file);
  const uriPath = url.hostname ? `////${url.hostname}${url.pathname}` : url.pathname;
  return new DatabaseSync(`file:${uriPath}?mode=ro${immutable ? '&immutable=1' : ''}`, {
    open: true, readOnly: true,
  });
}

function readSummaries(file, includeIndexIds) {
  const summaries = new Map();
  const parents = new Map();
  const titles = new Map();
  const indexIds = new Set();
  if (!statExisting(file)?.isFile()) return { summaries, parents, titles, indexIds };

  let tempDir;
  let db;
  try {
    let snapshot;
    try {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-summaries-'));
      snapshot = path.join(tempDir, 'conversation_summaries.db');
      for (const suffix of ['', '-wal', '-shm']) {
        if (!suffix || statExisting(file + suffix)?.isFile()) {
          fs.copyFileSync(file + suffix, snapshot + suffix);
        }
      }
    } catch {
      snapshot = undefined;
    }
    db = snapshot ? openReadonly(snapshot, false) : openReadonly(file);
    const tables = new Set(db.prepare('SELECT name FROM sqlite_master').all().map(row => row.name));
    if (tables.has('conversation_summaries')) {
      for (const row of db.prepare(`
        SELECT conversation_id, title, parent_conversation_id, agent_name, project_id,
               workspace_uris, step_count, last_modified_time, status FROM conversation_summaries
      `).iterate()) summaries.set(row.conversation_id, row);
    }
    if (tables.has('conversation_parents')) {
      for (const row of db.prepare('SELECT conversation_id, parent_id FROM conversation_parents').iterate()) {
        parents.set(row.conversation_id, row.parent_id);
      }
    }
    if (tables.has('conversations_fts')) {
      for (const row of db.prepare(`
        SELECT conversation_id, title FROM conversations_fts WHERE chunk_index = -1 AND title != ''
      `).iterate()) titles.set(row.conversation_id, row.title);
    }
    if (includeIndexIds) {
      for (const table of INDEX_TABLES.filter(name => tables.has(name))) {
        for (const { conversation_id } of db.prepare(`SELECT DISTINCT conversation_id FROM ${table}`).iterate()) {
          indexIds.add(conversation_id);
        }
      }
    }
    return { summaries, parents, titles, indexIds };
  } finally {
    db?.close();
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

async function listConversations(env, fetchImpl) {
  const address = env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = env.ANTIGRAVITY_CSRF_TOKEN;
  if (!address || !csrf) return null;
  const listed = new Map();
  const seenTokens = new Set();
  const signal = AbortSignal.timeout(2000);
  try {
    let pageToken;
    do {
      const response = await fetchImpl(`http://${address}/product.v1.ConversationService/ListConversations`, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrf,
        },
        body: JSON.stringify({ pageSize: 100, includeArchived: true, pageToken }),
        signal,
      });
      if (!response.ok) return null;
      const page = await response.json();
      if (!Array.isArray(page.conversations) && Object.keys(page).length) return null;
      for (const entry of page.conversations ?? []) {
        const conversation = entry.conversation ?? entry;
        const id = conversation.conversationId ?? conversation.id;
        if (typeof id !== 'string' || !id) return null;
        listed.set(id, conversation);
      }
      pageToken = page.nextPageToken;
      if (pageToken && seenTokens.has(pageToken)) return null;
      seenTokens.add(pageToken);
    } while (pageToken);
    return listed;
  } catch {
    return null;
  }
}

export async function readConversationIndex(paths, { env = process.env, fetchImpl = fetch, includeIndexIds = false } = {}) {
  const listed = await listConversations(env, fetchImpl);
  return { ...readSummaries(paths.summariesDbPath, includeIndexIds), listed };
}

export function isSystemId(id) {
  return [...SYSTEM_BRAIN_DIRS].some(name => name.toLowerCase() === id.toLowerCase());
}

export function findStaleIndexIds(paths, { env = process.env, indexIds } = {}) {
  const active = env.ANTIGRAVITY_CONVERSATION_ID?.toLowerCase();
  const ids = indexIds ?? readSummaries(paths.summariesDbPath, true).indexIds;
  return [...ids].filter(id => typeof id === 'string' && ID_PATTERN.test(id)
    && !isSystemId(id) && id.toLowerCase() !== active
    && !statExisting(path.join(paths.conversationsDir, `${id}.db`))).sort();
}

export function itemPaths(paths, id) {
  const db = path.resolve(paths.conversationsDir, `${id}.db`);
  return {
    db, wal: `${db}-wal`, shm: `${db}-shm`,
    brain: path.resolve(paths.brainDir, id),
    presence: path.resolve(paths.presenceDir, `${id}.lock`),
  };
}

function trajectory(db) {
  if (!db.prepare("SELECT name FROM sqlite_master WHERE name = 'trajectory_meta' AND type = 'table'").get()) {
    return null;
  }
  return db.prepare('SELECT trajectory_id, cascade_id, trajectory_type, source FROM trajectory_meta LIMIT 1').get();
}

function classify(meta, id, index) {
  if (meta?.trajectory_type === 22) return 'side_question';
  if (meta?.trajectory_type !== 4) return null;
  const summary = index.summaries.get(id);
  if ((index.listed && !index.listed.has(id)) || summary?.parent_conversation_id || summary?.agent_name) {
    return 'subagent';
  }
  return null;
}

export function inspectKind(paths, id, index) {
  const files = itemPaths(paths, id);
  const dbStat = statExisting(files.db);
  if (!dbStat) return statExisting(files.brain)?.isDirectory() ? 'orphan' : null;
  if (!dbStat.isFile()) return null;
  const db = openReadonly(files.db);
  try {
    return classify(trajectory(db), id, index);
  } finally {
    db.close();
  }
}

export function lockPaths({ db, wal, shm, presence }) {
  return [db, wal, shm, presence];
}

export function lockReason(id, files, locks, env = process.env, now = Date.now()) {
  if (id.toLowerCase() === env.ANTIGRAVITY_CONVERSATION_ID?.toLowerCase()) return '当前活动会话';
  if (lockPaths(files).some(file => locks.get(file))) return '宿主句柄占用';
  if (statExisting(files.wal)?.size > 0) return 'WAL 尚未落盘';
  if ([files.db, files.wal].some(file => now - (statExisting(file)?.mtimeMs ?? -Infinity) < 5000)) {
    return '近期写入活跃';
  }
  return '';
}

function directoryFiles(dir, base = dir) {
  return entries(dir).flatMap(entry => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return directoryFiles(file, base);
    const stat = statExisting(file);
    return stat?.isFile()
      ? [{ relPath: path.relative(base, file).split(path.sep).join('/'), size: stat.size, mtime: stat.mtime.toISOString() }]
      : [];
  });
}

export function itemSizes(files, brainFiles = directoryFiles(files.brain)) {
  const size = file => statExisting(file)?.size ?? 0;
  const sizes = {
    db: size(files.db), walShm: size(files.wal) + size(files.shm),
    brain: brainFiles.reduce((sum, file) => sum + file.size, 0), presence: size(files.presence),
  };
  return { ...sizes, total: sizes.db + sizes.walShm + sizes.brain + sizes.presence };
}

function readSteps(db, kind, trajectoryId) {
  const columns = db.prepare('PRAGMA table_info(steps)').all().map(column => column.name);
  if (!columns.length) return { messages: [], forkIndex: -Infinity, ownCount: 0, inherited: new Set() };
  const indexColumn = ['step_index', 'step_idx', 'idx', 'step_id', 'id'].find(name => columns.includes(name)) ?? 'rowid';
  const steps = db.prepare(`
    SELECT ${indexColumn} AS stepIndex, step_type, metadata, step_payload FROM steps
    WHERE step_type IN (14, 15, 101) ORDER BY ${indexColumn}
  `).all().map(step => ({ ...step, stepIndex: Number(step.stepIndex) }));
  const fork = kind === 'side_question' ? steps.findLast(step => step.step_type === 101) : null;
  let forkIndex = -Infinity;
  const inherited = new Set();
  const messages = [];
  let ownCount = 0;
  let sawOwner = false;
  for (const step of steps) {
    const metadata = parseFields(step.metadata);
    const owner = kind === 'side_question' ? fieldBytes(metadata, 20) : null;
    if (owner) sawOwner = true;
    const isOwn = kind !== 'side_question'
      ? true
      : owner
        ? fieldString(parseFields(owner), 1) === trajectoryId
        : Boolean(fork && step.stepIndex > fork.stepIndex);
    if (!isOwn) {
      inherited.add(step.stepIndex);
      if (step.stepIndex > forkIndex) forkIndex = step.stepIndex;
      continue;
    }
    if (step.step_type === 101) {
      if (kind !== 'subagent') continue;
      const outer = parseFields(step.step_payload);
      const ephemeral = parseFields(fieldBytes(outer, 114));
      const label = fieldString(ephemeral, 1);
      if (fieldString(ephemeral, 3) !== 'agent_message' && !label.startsWith('[Message]')) continue;
      const envelope = parseFields(fieldBytes(ephemeral, 2));
      const prompt = parseFields(fieldBytes(envelope, 10));
      const content = fieldString(prompt, 1).trim() || label.replace(/^\[Message\][\s\S]*?content=/, '').trim();
      if (!content) continue;
      ownCount++;
      messages.push({ role: 'user', text: content, thinking: '', createdAt: fieldTimestamp(metadata, 1), stepIndex: step.stepIndex });
      continue;
    }
    ownCount++;
    const user = step.step_type === 14;
    const payload = parseFields(fieldBytes(parseFields(step.step_payload), user ? 19 : 20));
    const content = user ? fieldString(payload, 2) : fieldString(payload, 8) || fieldString(payload, 1);
    const thinking = user ? '' : fieldString(payload, 3);
    if (content || thinking) {
      messages.push({
        role: user ? 'user' : 'assistant', text: content, thinking,
        createdAt: fieldTimestamp(metadata, 1), stepIndex: step.stepIndex,
      });
    }
  }
  if (kind === 'side_question' && !sawOwner && fork) forkIndex = fork.stepIndex;
  return { messages, forkIndex, ownCount, inherited };
}

function readTranscript(brain, variants) {
  for (const filename of variants) {
    const file = path.join(brain, '.system_generated', 'logs', filename);
    if (!statExisting(file)?.isFile()) continue;
    const rows = [];
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    for (const [index, line] of lines.entries()) {
      if (!line.trim()) continue;
      try {
        rows.push(JSON.parse(line));
      } catch (error) {
        // The host may still be appending the last line.
        if (index === lines.length - 1) break;
        throw error;
      }
    }
    if (rows.length) return rows;
  }
  return [];
}

function transcriptMessages(rows, { forkIndex = -Infinity, inherited = new Set() } = {}) {
  return rows.flatMap(row => {
    if (!['USER_INPUT', 'PLANNER_RESPONSE'].includes(row.type)) return [];
    const stepIndex = Number(row.step_index);
    if (!Number.isInteger(stepIndex) || stepIndex <= forkIndex || inherited.has(stepIndex)) return [];
    const user = row.type === 'USER_INPUT';
    const text = typeof row.content === 'string' ? row.content : '';
    const content = user ? text.replace(/^<USER_REQUEST>\r?\n([\s\S]*?)\r?\n<\/USER_REQUEST>\s*$/, '$1') : text;
    const thinking = typeof row.thinking === 'string' ? row.thinking : '';
    return content || thinking ? [{
      role: user ? 'user' : 'assistant', text: content, thinking, stepIndex,
      createdAt: asIso(row.created_at), model: row.model,
    }] : [];
  });
}

function asIso(value) {
  if (value == null || value === '') return null;
  const raw = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  const date = new Date(typeof raw === 'number' && Math.abs(raw) < 1e11 ? raw * 1000 : raw);
  return Number.isFinite(date.valueOf()) ? date.toISOString() : null;
}

function firstPrompt(messages) {
  return messages.find(message => message.role === 'user' && message.text)?.text.trim().slice(0, 300) ?? '';
}

function compactTitle(text) {
  const title = text.replace(/\s+/g, ' ').trim();
  return title.length > 90 ? title.slice(0, 89).trimEnd() + '…' : title;
}

function readConversation(id, files, index, projectInfo, preview) {
  const db = openReadonly(files.db);
  try {
    const meta = trajectory(db);
    const kind = classify(meta, id, index);
    if (!kind) return null;
    const tables = new Set(db.prepare('SELECT name FROM sqlite_master').all().map(row => row.name));
    const parent = parseFields(tables.has('parent_references')
      ? db.prepare('SELECT data FROM parent_references LIMIT 1').get()?.data : null);
    const metadata = parseFields(tables.has('trajectory_metadata_blob')
      ? db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").get()?.data : null);
    const summary = index.summaries.get(id);
    const parentId = fieldString(parent, 6) || index.parents.get(id) || summary?.parent_conversation_id || '';
    const parentSummary = index.summaries.get(parentId);
    const parentListed = index.listed?.get(parentId);
    const workspaceUri = fieldString(metadata, 7);
    const parentListedProjectId = parentListed?.metadata?.projectId || parentListed?.projectId;
    const parentListedTitle = parentListed?.annotations?.title || parentListed?.title || parentListed?.state?.summary;
    const parentListedRunState = parentListed?.state?.runState ?? parentListed?.runState ?? parentListed?.status;
    const projectId = parentListedProjectId || parentSummary?.project_id || fieldString(metadata, 18)
      || projectInfo.folderIds.get(folderKey(workspaceUri)) || UNASSIGNED_PROJECT;
    const steps = readSteps(db, kind, meta.trajectory_id);
    let { messages } = steps;
    let usedWalFallback = false;
    let stepCount = steps.ownCount;
    if ((preview || !messages.length) && statExisting(files.wal)?.size > 0) {
      const transcript = transcriptMessages(readTranscript(files.brain, ['transcript_full.jsonl', 'transcript.jsonl']), steps);
      if (transcript.length) {
        const merged = new Map(messages.map(message => [message.stepIndex, message]));
        for (const message of transcript) merged.set(message.stepIndex, message);
        messages = [...merged.values()].sort((a, b) => a.stepIndex - b.stepIndex);
        stepCount = Math.max(stepCount, messages.length);
        usedWalFallback = true;
      }
    }
    const prompt = firstPrompt(messages);
    const agentName = summary?.agent_name || '';
    const baseTitle = index.titles.get(id) || summary?.title || compactTitle(prompt);
    let title = baseTitle || (kind === 'subagent' ? ZH.item.untitledSubagent : ZH.item.untitled);
    if (kind === 'subagent' && agentName && !title.startsWith(`[${agentName}]`)) title = `[${agentName}] ${title}`;
    const createdAt = fieldTimestamp(metadata, 2) || messages[0]?.createdAt || null;
    const modifiedAt = Math.max(statExisting(files.db)?.mtimeMs ?? 0, statExisting(files.wal)?.mtimeMs ?? 0);
    const item = {
      id, kind, projectId, workspaceUri, parentId, createdAt,
      agentName,
      hasWalData: (statExisting(files.wal)?.size ?? 0) > 0,
      projectName: projectInfo.projectNames.get(projectId) || (projectId === UNASSIGNED_PROJECT ? ZH.projectFilter.unassigned : projectId),
      parentTitle: parentListedTitle || parentSummary?.title || index.titles.get(parentId) || '',
      parentRunState: parentListedRunState ?? parentSummary?.status ?? null,
      title,
      lastActiveAt: asIso(summary?.last_modified_time) || messages.findLast(message => message.createdAt)?.createdAt
        || new Date(modifiedAt).toISOString(),
      firstPrompt: prompt, stepCount, turnCount: messages.filter(message => message.role === 'user').length,
      sizes: itemSizes(files),
    };
    return { item, messages, usedWalFallback };
  } finally {
    db.close();
  }
}

function orphanItem(id, files) {
  const prompt = firstPrompt(transcriptMessages(readTranscript(files.brain, ['transcript.jsonl'])));
  const stat = statExisting(files.brain);
  return {
    id, kind: 'orphan', title: prompt || id, firstPrompt: prompt, parentId: '', parentTitle: '', parentRunState: null,
    projectId: UNASSIGNED_PROJECT, projectName: ZH.projectFilter.unassigned, workspaceUri: '',
    createdAt: stat.birthtime.toISOString(), lastActiveAt: stat.mtime.toISOString(),
    stepCount: 0, turnCount: 0, sizes: itemSizes(files),
  };
}

export async function scanAll(options = {}) {
  const paths = resolvePaths(options.paths ?? options);
  const env = options.env ?? process.env;
  const projectInfo = readProjects(paths);
  const index = await readConversationIndex(paths, { ...options, includeIndexIds: true });
  const dbIds = new Set();
  const sideQuestions = [];
  const subagents = [];
  const orphans = [];
  const errors = [];
  for (const entry of entries(paths.conversationsDir)) {
    if (!entry.name.toLowerCase().endsWith('.db')) continue;
    const id = entry.name.slice(0, -3);
    dbIds.add(id.toLowerCase());
    if (!entry.isFile() || !ID_PATTERN.test(id) || isSystemId(id)) continue;
    try {
      const conversation = readConversation(id, itemPaths(paths, id), index, projectInfo, false);
      if (conversation) {
        const { item } = conversation;
        (item.kind === 'side_question' ? sideQuestions : subagents).push(item);
      }
    } catch (error) {
      errors.push({ id, message: error.message });
    }
  }
  for (const entry of entries(paths.brainDir)) {
    if (!entry.isDirectory() || dbIds.has(entry.name.toLowerCase()) || isSystemId(entry.name)) continue;
    orphans.push(orphanItem(entry.name, itemPaths(paths, entry.name)));
  }
  const all = [...sideQuestions, ...subagents, ...orphans];
  const probe = options.probeLocks ?? probeLocksBatch;
  const locks = probe(all.flatMap(item => lockPaths(itemPaths(paths, item.id))));
  for (const item of all) {
    item.lockReason = lockReason(item.id, itemPaths(paths, item.id), locks, env);
    item.locked = Boolean(item.lockReason);
  }
  const totalBytes = items => items.reduce((sum, item) => sum + item.sizes.total, 0);
  const stats = {
    sideQuestionsCount: sideQuestions.length, subagentsCount: subagents.length, orphansCount: orphans.length,
    sideQuestionsCleanable: sideQuestions.filter(item => !item.locked).length,
    sideQuestionsLocked: sideQuestions.filter(item => item.locked).length,
    sideQuestionsBytes: totalBytes(sideQuestions), subagentsBytes: totalBytes(subagents),
    orphansBytes: totalBytes(orphans), totalHiddenBytes: totalBytes(all),
  };
  const staleIndexIds = findStaleIndexIds(paths, { env, indexIds: index.indexIds });
  return { sideQuestions, subagents, orphans, projects: projectInfo.projects, stats, errors, staleIndexIds };
}

export async function getPreview({ id, kind, ...options }) {
  const directChild = typeof id === 'string' && id && !/[\\/:\u0000]/.test(id) && id !== '.' && id !== '..';
  if (!directChild || isSystemId(id) || (kind !== 'orphan' && !ID_PATTERN.test(id))) {
    throw new Error(ZH.preview.noQaFound);
  }
  const paths = resolvePaths(options.paths ?? options);
  const files = itemPaths(paths, id);
  const dbStat = statExisting(files.db);
  if (kind === 'orphan' && !dbStat && statExisting(files.brain)?.isDirectory()) {
    return { id, kind, source: 'orphan', usedWalFallback: false, messages: [], orphanFiles: directoryFiles(files.brain) };
  }
  if (kind !== 'orphan') {
    if (!dbStat?.isFile()) throw new Error(ZH.preview.missingFile);
    const index = await readConversationIndex(paths, options);
    if (!statExisting(files.db)?.isFile()) throw new Error(ZH.preview.missingFile);
    const result = readConversation(id, files, index, readProjects(paths), true);
    if (result?.item.kind === kind) {
      const { messages, usedWalFallback } = result;
      return { id, kind, source: usedWalFallback ? 'transcript' : 'sqlite', usedWalFallback, messages };
    }
  }
  throw new Error(ZH.preview.noQaFound);
}
