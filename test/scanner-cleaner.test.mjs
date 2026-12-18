import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import {
  clearOfflineQueue, deleteItems, exportOfflineScript, getOfflineQueue, probeLocksBatch, queueOfflineDelete,
} from '../src/cleaner.mjs';
import { fieldString, fieldTimestamp, parseFields } from '../src/protobuf.mjs';
import { findStaleIndexIds, getPreview, resolvePaths, scanAll } from '../src/scanner.mjs';
import { ZH } from '../src/i18n-zh.mjs';

const IDs = {
  side: 'side-one-22', wal: 'side-live-22', folder: 'side-fold-22', noProject: 'side-none-22',
  sub: 'child-agent-4', normal: 'normal-chat-4', parent: 'main-parent-4', orphan: 'orphan-brain-1',
};
const workingUri = 'file:///E:/WORKSPACE/My%20Project';
const unlocked = files => new Map(files.map(file => [file, false]));
const quietTime = () => new Date(Date.now() - 60000);

function varint(value) {
  const bytes = [];
  let remaining = BigInt.asUintN(64, BigInt(value));
  while (remaining >= 128n) {
    bytes.push(Number(remaining & 127n) | 128);
    remaining >>= 7n;
  }
  return Buffer.from([...bytes, Number(remaining)]);
}

function bytes(number, value) {
  const buffer = Buffer.from(value);
  return Buffer.concat([varint(number * 8 + 2), varint(buffer.length), buffer]);
}

function number(field, value) {
  return Buffer.concat([varint(field * 8), varint(value)]);
}

function timestamp(field) {
  return bytes(field, Buffer.concat([number(1, 1734000000), number(2, 150000000)]));
}

function json(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

function transcript(paths, id, filename, rows) {
  const dir = path.join(paths.brainDir, id, '.system_generated', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, filename), rows.map(row => JSON.stringify(row)).join('\n'));
}

function writeConversation(paths, id, { type = 22, parentId, workspaceUri, projectId, steps = [] } = {}) {
  const file = path.join(paths.conversationsDir, `${id}.db`);
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE trajectory_meta (trajectory_id, cascade_id, trajectory_type, source);
    CREATE TABLE parent_references (data BLOB);
    CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
    CREATE TABLE steps (step_index INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB, step_payload BLOB);
  `);
  db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, ?, ?)').run('own_tid', id, type, 1);
  if (parentId) db.prepare('INSERT INTO parent_references VALUES (?)').run(bytes(6, parentId));
  const blob = Buffer.concat([
    timestamp(2),
    ...(workspaceUri ? [bytes(7, workspaceUri)] : []),
    ...(projectId ? [bytes(18, projectId)] : []),
  ]);
  db.prepare("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)").run(blob);
  const insert = db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)');
  for (const [index, stepType, owner, text] of steps) {
    const metadata = Buffer.concat([timestamp(1), ...(owner ? [bytes(20, bytes(1, owner))] : [])]);
    const payload = stepType === 14 ? bytes(19, bytes(2, text))
      : stepType === 15 ? bytes(20, Buffer.concat([bytes(8, text), bytes(3, '思考摘要')]))
        : text || Buffer.alloc(0);
    insert.run(index, stepType, metadata, payload);
  }
  db.close();
  fs.utimesSync(file, quietTime(), quietTime());
  return file;
}

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-test # 中文-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const agDir = path.join(home, '.gemini', 'antigravity');
  const paths = resolvePaths({
    agDir, projectsDir: path.join(home, '.gemini', 'config', 'projects'),
    appStoragePath: path.join(home, 'appdata', 'Antigravity', 'app_storage.json'),
  });
  for (const dir of [paths.conversationsDir, paths.brainDir, paths.presenceDir]) fs.mkdirSync(dir, { recursive: true });
  json(paths.appStoragePath, { projectsOrder: JSON.stringify(['folder-project', 'parent-project']) });
  json(path.join(paths.projectsDir, 'work.json'), {
    id: 'folder-project', name: 'sidecar-token', sidecar: { sidecarId: 'sidecar-token' },
    projectResources: { resources: [{ gitFolder: { folderUri: 'file:///e:/Workspace/My%20Project/' } }] },
  });
  json(path.join(paths.projectsDir, 'parent.json'), { id: 'parent-project', name: '父项目' });
  json(path.join(paths.projectsDir, 'db.json'), { id: 'db-project', name: '数据库项目' });
  const summaries = new DatabaseSync(paths.summariesDbPath);
  summaries.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY, title TEXT, parent_conversation_id TEXT, agent_name TEXT,
      project_id TEXT, workspace_uris TEXT, step_count INT, last_modified_time TEXT, status TEXT
    );
    CREATE TABLE conversation_parents (conversation_id TEXT, parent_id TEXT);
    CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id UNINDEXED, title, chunk_index UNINDEXED);
  `);
  const summary = summaries.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  summary.run(IDs.parent, '主对话标题', '', '', 'parent-project', '[]', 6, '2024-12-12T11:00:00Z', 'FINISHED');
  summary.run(IDs.sub, '代理', IDs.parent, 'agent', '', '[]', 2, null, null);
  summary.run(IDs.normal, '正常', '', '', 'folder-project', '[]', 4, null, null);
  const parents = summaries.prepare('INSERT INTO conversation_parents VALUES (?, ?)');
  const fts = summaries.prepare('INSERT INTO conversations_fts VALUES (?, ?, ?)');
  parents.run(IDs.side, IDs.parent);
  fts.run(IDs.side, '自动生成的短标题', -1);
  fts.run(IDs.side, '非标题索引', 1);
  summaries.close();
  writeConversation(paths, IDs.side, {
    parentId: IDs.parent, workspaceUri: workingUri, projectId: 'db-project',
    steps: [
      [0, 14, 'parent_tid', '父对话提问'], [1, 15, 'parent_tid', '父对话回答'],
      [2, 14, 'own_tid', '本次问题'], [3, 15, 'own_tid', '**本次答复**'],
      [4, 14, 'parent_tid', '位置靠后但属于父对话'],
    ],
  });
  writeConversation(paths, IDs.wal, {
    workspaceUri: workingUri, projectId: 'db-project',
    steps: [[0, 14, 'parent_tid', '父对话'], [1, 101, '', '']],
  });
  writeConversation(paths, IDs.folder, {
    workspaceUri: workingUri,
    steps: [[0, 14, '', '旧格式父对话'], [1, 101, '', ''], [2, 14, '', '旧格式自己的问题']],
  });
  writeConversation(paths, IDs.noProject, { workspaceUri: 'file:///E:/Other' });
  writeConversation(paths, IDs.sub, { type: 4, steps: [[0, 14, 'different_tid', '子代理问题']] });
  writeConversation(paths, IDs.normal, { type: 4 });
  writeConversation(paths, IDs.parent, { type: 4 });
  transcript(paths, IDs.orphan, 'transcript.jsonl', [{ step_index: 0, type: 'USER_INPUT', content: '孤儿提问' }]);
  fs.mkdirSync(path.join(paths.brainDir, 'tempmediaStorage'));
  return { paths, home, dataDir: path.join(home, 'data'), env: {}, probeLocks: unlocked };
}

function runEmbeddedOffline(options, script, activeId = '') {
  // The PowerShell wrapper guards the desktop host. Only run its embedded program on this fixture.
  const embedded = script.scriptPreview.split("$program = @'\n")[1].split("\n'@")[0];
  const run = spawnSync(process.execPath, ['--input-type=module', '-'], {
    cwd: options.home, input: embedded, encoding: 'utf8', timeout: 15000,
    env: { ...process.env, ANTIGRAVITY_CONVERSATION_ID: activeId },
  });
  assert.equal(run.status, 0, run.error?.message ?? run.stderr);
}

test('protobuf 支持时间戳、未知定宽字段和截断检测', () => {
  const wire = Buffer.concat([Buffer.from([0x29, 1, 2, 3, 4, 5, 6, 7, 8]), timestamp(1), bytes(7, '项目')]);
  const fields = parseFields(wire);
  assert.equal(fieldString(fields, 7), '项目');
  assert.equal(fieldTimestamp(fields, 1), '2024-12-12T10:40:00.150Z');
  assert.throws(() => parseFields(Uint8Array.of(0x80)), /varint/);
  assert.throws(() => parseFields(Uint8Array.of(0x12, 0x03, 0x00)), /field length/);
});

test('SQLite 分类、父项目优先、步骤归属、FTS 标题、文件字节数和系统目录排除', async t => {
  const options = fixture(t);
  const scan = await scanAll(options);
  assert.deepEqual(scan.errors, []);
  const side = new Map(scan.sideQuestions.map(item => [item.id, item]));
  assert.deepEqual([...side.keys()].sort(), [IDs.side, IDs.wal, IDs.folder, IDs.noProject].sort());
  assert.deepEqual(scan.subagents.map(item => item.id), [IDs.sub]);
  assert.deepEqual(scan.orphans.map(item => item.id), [IDs.orphan]);
  assert.equal(scan.orphans[0].firstPrompt, '孤儿提问');
  assert.equal(side.get(IDs.side).parentTitle, '主对话标题');
  assert.equal(side.get(IDs.side).parentRunState, 'FINISHED');
  assert.equal(side.get(IDs.side).title, '自动生成的短标题');
  assert.equal(side.get(IDs.side).projectId, 'parent-project');
  assert.equal(side.get(IDs.wal).projectId, 'db-project');
  assert.equal(side.get(IDs.folder).projectId, 'folder-project');
  assert.equal(side.get(IDs.noProject).projectId, '__unassigned__');
  assert.deepEqual(scan.projects.map(({ name, orderIndex }) => [name, orderIndex]), [
    ['My Project', 0], ['父项目', 1], ['数据库项目', 9999],
  ]);
  assert.equal(scan.stats.sideQuestionsCleanable, 4);
  const itemSize = side.get(IDs.side).sizes;
  assert.equal(itemSize.db, fs.statSync(path.join(options.paths.conversationsDir, `${IDs.side}.db`)).size);
  assert.equal(itemSize.total, itemSize.db);
  const preview = await getPreview({ id: IDs.side, kind: 'side_question', ...options });
  assert.equal(preview.source, 'sqlite');
  assert.deepEqual(preview.messages.map(message => message.text), ['本次问题', '**本次答复**']);
  assert.equal(preview.messages[1].thinking, '思考摘要');
  assert.equal(preview.messages[0].createdAt, '2024-12-12T10:40:00.150Z');
  const oldPreview = await getPreview({ id: IDs.folder, kind: 'side_question', ...options });
  assert.deepEqual(oldPreview.messages.map(message => message.text), ['旧格式自己的问题']);
  const subPreview = await getPreview({ id: IDs.sub, kind: 'subagent', ...options });
  assert.equal(subPreview.messages[0].text, '子代理问题');
  const orphanPreview = await getPreview({ id: IDs.orphan, kind: 'orphan', ...options });
  assert.equal(orphanPreview.orphanFiles[0].relPath, '.system_generated/logs/transcript.jsonl');
  assert.equal(orphanPreview.orphanFiles[0].size, scan.orphans[0].sizes.brain);
});

test('活动 SQLite WAL 优先补读完整日志，并排除分叉前内容', async t => {
  const options = fixture(t);
  const { paths } = options;
  const dbFile = path.join(paths.conversationsDir, `${IDs.wal}.db`);
  const active = new DatabaseSync(dbFile);
  try {
    active.exec('PRAGMA journal_mode=WAL; INSERT INTO steps (step_index, step_type) VALUES (2, 14)');
    transcript(paths, IDs.wal, 'transcript.jsonl', [{ step_index: 2, type: 'USER_INPUT', content: '短日志' }]);
    transcript(paths, IDs.wal, 'transcript_full.jsonl', [
      { step_index: 0, type: 'USER_INPUT', content: '父对话不应显示' },
      { step_index: 2, type: 'USER_INPUT', content: '<USER_REQUEST>\n活动问题\n</USER_REQUEST>' },
      { step_index: 3, type: 'PLANNER_RESPONSE', content: '活动回答', thinking: 'WAL 思考', model: 'synthetic-model' },
    ]);
    const preview = await getPreview({ ...options, id: IDs.wal, kind: 'side_question' });
    assert.equal(preview.usedWalFallback, true);
    assert.deepEqual(preview.messages.map(message => message.text), ['活动问题', '活动回答']);
    assert.equal(preview.messages[1].model, 'synthetic-model');
    const item = (await scanAll(options)).sideQuestions.find(item => item.id === IDs.wal);
    assert.equal(item.firstPrompt, '活动问题');
    assert.equal(item.lockReason, 'WAL 尚未落盘');
    assert.ok(item.sizes.walShm > fs.statSync(dbFile + '-wal').size);
  } finally {
    active.close();
  }
});

test('子代理从 101 步读取任务，按代理名生成单行标题并回退到专用占位文案', async t => {
  const options = fixture(t);
  const { paths } = options;
  const ids = { nested: 'nested-agent', fallback: 'fallback-agent', untitled: 'nameless-agent', named: 'named-untitled' };
  const longText = '检索\n\t 项目\u3000资料 ' + '长'.repeat(100);
  writeConversation(paths, ids.nested, { type: 4, steps: [
    [0, 101, '', bytes(114, bytes(1, '无关事件'))],
    [1, 101, '', bytes(114, Buffer.concat([
      bytes(1, '[Message] content=不应采用的备用内容'),
      bytes(2, bytes(10, bytes(1, longText))),
      bytes(3, 'agent_message'),
    ]))],
    [2, 15, '', '任务答复'],
  ] });
  writeConversation(paths, ids.fallback, { type: 4, steps: [
    [0, 101, '', bytes(114, bytes(1, '[Message] metadata\ncontent= 备用任务\n '))],
  ] });
  writeConversation(paths, ids.untitled, { type: 4 });
  writeConversation(paths, ids.named, { type: 4 });
  const db = new DatabaseSync(paths.summariesDbPath);
  try {
    const summary = db.prepare('INSERT INTO conversation_summaries (conversation_id, title, parent_conversation_id, agent_name) VALUES (?, ?, ?, ?)');
    summary.run(ids.nested, '', IDs.parent, 'research');
    summary.run(ids.fallback, '[browser] 已有前缀', IDs.parent, 'browser');
    summary.run(ids.untitled, '', IDs.parent, '');
    summary.run(ids.named, '', IDs.parent, 'research');
  } finally { db.close(); }
  const scan = await scanAll(options);
  assert.deepEqual(scan.errors, []);
  const subagents = new Map(scan.subagents.map(item => [item.id, item]));
  const prefix = '检索 项目 资料 ';
  assert.equal(subagents.get(ids.nested).title, '[research] ' + prefix + '长'.repeat(89 - prefix.length) + '…');
  assert.equal(subagents.get(ids.nested).firstPrompt, longText);
  assert.equal(subagents.get(ids.nested).stepCount, 2);
  assert.equal(subagents.get(ids.nested).turnCount, 1);
  assert.equal(subagents.get(ids.fallback).title, '[browser] 已有前缀');
  assert.equal(subagents.get(ids.fallback).firstPrompt, '备用任务');
  assert.equal(subagents.get(ids.untitled).title, ZH.item.untitledSubagent);
  assert.equal(subagents.get(ids.named).title, '[research] ' + ZH.item.untitledSubagent);
  const preview = await getPreview({ ...options, id: ids.nested, kind: 'subagent' });
  assert.deepEqual(preview.messages[0], {
    role: 'user', text: longText, thinking: '', stepIndex: 1, createdAt: '2024-12-12T10:40:00.150Z',
  });
});

test('预览区分会话文件已消失与会话类型不匹配', async t => {
  const options = fixture(t);
  fs.unlinkSync(path.join(options.paths.conversationsDir, `${IDs.side}.db`));
  await assert.rejects(getPreview({ ...options, id: IDs.side, kind: 'side_question' }), { message: ZH.preview.missingFile });
  await assert.rejects(getPreview({ ...options, id: IDs.normal, kind: 'side_question' }), { message: ZH.preview.noQaFound });
});

test('摘要快照读取未 checkpoint 的 FTS 短标题，源数据库和 WAL 字节保持不变', async t => {
  const options = fixture(t);
  const file = options.paths.summariesDbPath;
  const writer = new DatabaseSync(file);
  try {
    writer.exec('PRAGMA journal_mode=WAL');
    writer.prepare('INSERT INTO conversations_fts VALUES (?, ?, ?)').run(IDs.folder, 'WAL 中的短标题', -1);
    writer.prepare('INSERT INTO conversations_fts VALUES (?, ?, ?)').run('stale-in-wal', '', 14);
    const before = [fs.readFileSync(file), fs.readFileSync(file + '-wal')];
    const scan = await scanAll(options);
    assert.equal(scan.sideQuestions.find(item => item.id === IDs.folder).title, 'WAL 中的短标题');
    assert.deepEqual(scan.staleIndexIds, ['stale-in-wal']);
    assert.deepEqual([fs.readFileSync(file), fs.readFileSync(file + '-wal')], before);
  } finally {
    writer.close();
  }
});

test('RPC 分页定义可见 ID，父项目和运行状态优先于 SQLite 摘要', async t => {
  const options = fixture(t);
  const seen = [];
  const env = { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999', ANTIGRAVITY_CSRF_TOKEN: 'fixture-csrf' };
  const fetchImpl = async (url, request) => {
    assert.equal(url, 'http://127.0.0.1:9999/product.v1.ConversationService/ListConversations');
    assert.equal(request.method, 'POST');
    assert.equal(request.headers['x-antigravity-csrf-token'], 'fixture-csrf');
    const args = JSON.parse(request.body);
    assert.equal(args.pageSize, 100);
    assert.equal(args.includeArchived, true);
    seen.push(args.pageToken);
    return Response.json(args.pageToken ? { conversations: [
      { conversationId: IDs.parent, projectId: 'rpc-project', title: 'RPC 主对话', runState: 'RUNNING' },
    ] } : { conversations: [{ conversationId: IDs.normal }], nextPageToken: 'next' });
  };
  const unlisted = 'rpc-unlisted-4';
  writeConversation(options.paths, unlisted, { type: 4 });
  const scan = await scanAll({ ...options, env, fetchImpl });
  assert.deepEqual(seen, [undefined, 'next']);
  assert.deepEqual(scan.subagents.map(item => item.id).sort(), [IDs.sub, unlisted].sort());
  const item = scan.sideQuestions.find(item => item.id === IDs.side);
  assert.deepEqual([item.projectId, item.parentTitle, item.parentRunState], ['rpc-project', 'RPC 主对话', 'RUNNING']);
  const unavailable = await scanAll({ ...options, env, fetchImpl: async () => new Response(null, { status: 503 }) });
  assert.deepEqual(unavailable.subagents.map(item => item.id), [IDs.sub]);
});

test('完成永久清理并生成可执行的离线索引和挂起文件清理脚本', async t => {
  const options = fixture(t);
  const file = path.join(options.paths.conversationsDir, `${IDs.side}.db`);
  const calls = [];
  const lockedResult = await deleteItems({
    ...options, ids: [IDs.side], kind: 'side_question', mode: 'permanent',
    probeLocks(files) {
      calls.push(files);
      return new Map([[file, true]]);
    },
  });
  assert.deepEqual(lockedResult.skippedLocked, [IDs.side]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].length, 4);
  assert.ok(fs.existsSync(file));
  await assert.rejects(deleteItems({ ...options, ids: [IDs.normal], kind: 'subagent', mode: 'permanent', confirmSubagentUnlock: true }), /条目类型不匹配/);
  await assert.rejects(deleteItems({ ...options, ids: [IDs.sub], kind: 'subagent', mode: 'permanent' }), /解锁子代理清理/);
  await assert.rejects(deleteItems({ ...options, ids: [IDs.side], kind: 'side_question', mode: 'permanent',
    env: { ANTIGRAVITY_CONVERSATION_ID: IDs.side.toUpperCase() } }), /活跃锁定/);
  for (const id of ['../escape.db', 'tempmediaStorage', 'TEMPMEDIASTORAGE']) {
    await assert.rejects(deleteItems({ ...options, ids: [id], kind: 'orphan', mode: 'permanent' }), /无效会话 ID/);
  }

  const result = await deleteItems({ ...options, ids: [IDs.side], kind: 'side_question', mode: 'permanent' });
  assert.deepEqual(result.deleted, [IDs.side]);
  assert.ok(result.totalFreedBytes > 0);
  assert.ok(!fs.existsSync(file));
  await queueOfflineDelete({ ...options, id: IDs.folder, title: '挂起侧边对话', mode: 'permanent' });
  await assert.rejects(queueOfflineDelete({ ...options, id: IDs.normal }), /仅支持对隐藏侧边对话或孤儿目录排队清理/);
  const script = exportOfflineScript(options);
  const scriptBytes = fs.readFileSync(script.scriptPath);
  assert.deepEqual([...scriptBytes.subarray(0, 3)], [239, 187, 191]);
  assert.equal(scriptBytes.subarray(3).toString('utf8'), script.scriptPreview);
  assert.deepEqual([script.deletedIndexCount, script.pendingFileCount], [1, 1]);
  assert.match(script.scriptPreview, /Get-Process -Name '\*language_server\*'/);
  assert.match(script.scriptPreview, /\[IO.File\]::Open\(\$summaries, 'Open', 'Read', 'None'\)/);
  assert.deepEqual(getOfflineQueue(options.dataDir).deletedIndexIds, [IDs.side]);

  runEmbeddedOffline(options, script);
  const empty = { deletedIndexIds: [], pendingFileDeletes: [] };
  assert.deepEqual(getOfflineQueue(options.dataDir), empty);
  assert.ok(!fs.existsSync(path.join(options.paths.conversationsDir, `${IDs.folder}.db`)));
  const db = new DatabaseSync(options.paths.summariesDbPath, { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT count(*) AS count FROM conversations_fts WHERE conversation_id = ?').get(IDs.side).count, 0);
    assert.equal(db.prepare('SELECT count(*) AS count FROM conversation_parents WHERE conversation_id = ?').get(IDs.side).count, 0);
  } finally {
    db.close();
  }
  assert.deepEqual(clearOfflineQueue(options.dataDir), empty);
});

test('空队列也可清理三张表的残留行，并以运行时文件状态为准', t => {
  const options = fixture(t);
  const { paths } = options;
  const stale = ['fts-only-22', 'parent-only-22', 'stale-all-22', 'summary-only-22', 'will-return-22'];
  const protectedIds = ['tempmediaStorage', 'active-run-22', 'active-at-export-22', '../unsafe-id', IDs.normal];
  options.env.ANTIGRAVITY_CONVERSATION_ID = 'ACTIVE-AT-EXPORT-22';
  const db = new DatabaseSync(paths.summariesDbPath);
  try {
    const insertSummary = db.prepare('INSERT INTO conversation_summaries (conversation_id) VALUES (?)');
    const insertFts = db.prepare('INSERT INTO conversations_fts VALUES (?, ?, ?)');
    const insertParent = db.prepare('INSERT INTO conversation_parents VALUES (?, ?)');
    for (const id of [...protectedIds.slice(0, -1), 'stale-all-22', 'summary-only-22', 'will-return-22']) insertSummary.run(id);
    for (const id of [...protectedIds, 'stale-all-22', 'fts-only-22']) insertFts.run(id, '', 13);
    insertFts.run('fts-only-22', '', 14);
    for (const id of [...protectedIds, 'stale-all-22', 'parent-only-22']) insertParent.run(id, IDs.parent);

    const expected = ['active-run-22', ...stale];
    assert.deepEqual(findStaleIndexIds(paths, { env: options.env }), expected);
    const script = exportOfflineScript(options);
    assert.deepEqual([script.deletedIndexCount, script.pendingFileCount, script.staleIndexCount], [0, 0, expected.length]);
    writeConversation(paths, 'will-return-22');
    const lateId = 'arrived-after-export-22';
    insertSummary.run(lateId);
    insertFts.run(lateId, '', 24);
    insertParent.run(lateId, IDs.parent);
    runEmbeddedOffline(options, script, 'ACTIVE-RUN-22');
    for (const table of ['conversation_summaries', 'conversations_fts', 'conversation_parents']) {
      const count = db.prepare(`SELECT count(*) AS count FROM ${table} WHERE conversation_id = ?`);
      for (const id of [...stale.slice(0, -1), lateId]) assert.equal(count.get(id).count, 0, `${table}: ${id}`);
      for (const id of protectedIds) assert.equal(count.get(id).count, 1, `${table}: ${id}`);
    }
    assert.ok(db.prepare('SELECT 1 FROM conversation_summaries WHERE conversation_id = ?').get('will-return-22'));
  } finally { db.close(); }
});

test('Windows 离线回收命令能通过 Add-Type 编译，无目标时不会调用回收站', { skip: process.platform !== 'win32' }, async t => {
  const options = fixture(t);
  await queueOfflineDelete({ ...options, id: IDs.orphan, mode: 'recycle' });
  const brain = path.join(options.paths.brainDir, IDs.orphan);
  fs.renameSync(brain, path.join(options.home, 'removed-before-offline'));
  runEmbeddedOffline(options, exportOfflineScript(options));
  assert.deepEqual(getOfflineQueue(options.dataDir).pendingFileDeletes, []);
});

test('Windows 独占探针能识别子进程句柄并拦截永久删除', { skip: process.platform !== 'win32' }, async t => {
  const options = fixture(t);
  const file = path.join(options.paths.conversationsDir, `${IDs.side}.db`);
  const other = path.join(options.paths.conversationsDir, `${IDs.folder}.db`);
  const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', String.raw`
$ErrorActionPreference = 'Stop'
$file = [IO.File]::Open($env:AGY_TEST_LOCK_PATH, 'Open', 'Read', 'None')
try { [Console]::WriteLine('ready'); [Console]::ReadLine() | Out-Null } finally { $file.Dispose() }
`], { env: { ...process.env, AGY_TEST_LOCK_PATH: file }, windowsHide: true });
  const exit = once(holder, 'exit');
  try {
    const [stdout] = await once(holder.stdout, 'data', { signal: AbortSignal.timeout(10000) });
    assert.match(stdout.toString(), /ready/);
    const locked = probeLocksBatch([file, other]);
    assert.equal(locked.get(file), true);
    assert.equal(locked.get(other), false);
    const result = await deleteItems({ ...options, probeLocks: probeLocksBatch, ids: [IDs.side], kind: 'side_question',
      mode: 'permanent' });
    assert.deepEqual(result.skippedLocked, [IDs.side]);
    assert.ok(fs.existsSync(path.join(options.paths.conversationsDir, `${IDs.side}.db`)));
  } finally {
    holder.stdin.end('\n');
    const killTimer = setTimeout(() => holder.kill(), 5000);
    try { await exit; } finally { clearTimeout(killTimer); }
  }
});

test('MCP stdio 注册入口、App 资源、私有工具与轻量结构化结果', async t => {
  const options = fixture(t);
  const db = new DatabaseSync(options.paths.summariesDbPath);
  db.prepare('INSERT INTO conversations_fts VALUES (?, ?, ?)').run('mcp-stale-22', '', 12);
  db.close();
  const appHtml = path.join(options.home, 'app test #.html');
  fs.writeFileSync(appHtml, '<!doctype html><title>测试</title>');
  const server = fileURLToPath(new URL('../src/server.mjs', import.meta.url));
  const client = new Client({ name: 'side-questions-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [server, `--data-dir=${options.dataDir}`, '--app-html', appHtml],
    env: {
      ...process.env, USERPROFILE: options.home, HOME: options.home, APPDATA: path.join(options.home, 'appdata'),
      ANTIGRAVITY_LS_ADDRESS: '', ANTIGRAVITY_CSRF_TOKEN: '', ANTIGRAVITY_CONVERSATION_ID: '',
    },
    stderr: 'pipe',
  });
  let stderr = '';
  transport.stderr.on('data', chunk => { stderr += chunk; });
  try {
    await client.connect(transport, { timeout: 15000 });
    const { tools } = await client.listTools();
    const open = tools.find(tool => tool.name === 'open_side_questions');
    assert.equal(tools.length, 8);
    assert.equal(open._meta['com.google.antigravity/ui'].entrypoints[1].hideFloatingComposer, true);
    assert.ok(tools.filter(tool => tool !== open).every(tool => tool._meta.ui.visibility.includes('app')));
    const uri = 'ui://side-questions/app.html';
    assert.equal((await client.listResources()).resources[0]._meta.ui.prefersBorder, false);
    const { contents } = await client.readResource({ uri });
    assert.equal(contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.match(contents[0].text, /测试/);
    const result = await client.callTool({ name: open.name, arguments: { tab: 'orphans', project_id: 'folder-project' } });
    assert.equal(result.structuredContent.initialTab, 'orphans');
    assert.equal(result.structuredContent.initialProjectId, 'folder-project');
    assert.equal(result.structuredContent.stats.sideQuestionsCount, 4);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) < 10000);
    const scan = await client.callTool({ name: 'app_scan_all', arguments: {} });
    assert.equal(scan.structuredContent.sideQuestions.length, 4);
    assert.equal(scan.structuredContent.offlineQueueSummary.deletedIdsCount, 0);
    assert.equal(scan.structuredContent.offlineQueueSummary.staleIndexCount, 1);
    assert.equal(scan.structuredContent.offlineQueueSummary.totalCount, 1);
    const queue = await client.callTool({ name: 'app_get_offline_queue' });
    assert.deepEqual(queue.structuredContent.staleIndexIds, ['mcp-stale-22']);
    const preview = await client.callTool({ name: 'app_get_preview', arguments: { id: IDs.side, kind: 'side_questions' } });
    assert.equal(preview.structuredContent.kind, 'side_question');
    assert.equal(preview.structuredContent.messages[0].text, '本次问题');
    assert.equal(preview.content[0].type, 'text');
    const rejected = await client.callTool({
      name: 'app_delete_items', arguments: { ids: [IDs.normal], kind: 'side_question', mode: 'permanent' },
    });
    assert.equal(rejected.isError, true);
    assert.match(rejected.structuredContent.error, /条目类型不匹配/);
    assert.equal(stderr, '');
  } finally {
    await client.close();
  }
});
