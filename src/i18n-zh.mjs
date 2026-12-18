// 全部面向用户的简体中文文案集中定义（供服务端与前端 UI 共享）
export const ZH = {
  appTitle: "侧边对话管理",
  appSubtitle: "集中查看、只读预览并安全清理被隐藏的 /btw 侧边对话",

  tabs: {
    sideQuestions: "/btw 侧边对话",
    subagents: "列表外子代理",
    orphans: "孤儿沉积目录",
  },

  projectFilter: {
    all: "全部项目",
    unassigned: "未归属项目",
    groupHeaderSuffix: "条",
  },

  toolbar: {
    searchPlaceholder: "搜索首句提问、标题、父对话或工作区…",
    sortLabel: "排序",
    sortOptions: {
      lastActiveDesc: "按最后活跃（新→旧）",
      createdDesc: "按创建时间（新→旧）",
      sizeDesc: "按占用体积（大→小）",
      sizeAsc: "按占用体积（小→大）",
    },
    refresh: "刷新扫描",
    refreshing: "扫描中…",
    selectAllCleanable: "全选可清理",
    clearSelection: "取消选择",
    batchDelete: "删除已选",
    cleanAllClosed: "一键清理已关闭 /btw",
    offlineIndexBtn: "离线索引清理脚本",
    deleteModeRecycle: "移入回收站（推荐）",
    deleteModePermanent: "彻底删除（不可恢复）",
    unlockSubagentDelete: "解锁子代理清理",
    subagentReadOnlyHint: "默认仅只读预览，防误删父对话回溯依赖；勾选「解锁子代理清理」后才可删除已关闭项。",
  },

  stats: {
    sideQuestionsCount: "/btw 侧边对话",
    cleanableCount: "可安全清理",
    lockedCount: "活跃锁定",
    totalSize: "当前视图占用",
    allHiddenSize: "隐藏沉积总计",
  },

  status: {
    cleanable: "已关闭·可清理",
    locked: "活跃锁定",
    lockedTooltip: "检测到宿主进程正占用句柄或 WAL 尚未落盘，已禁止删除",
  },

  item: {
    untitled: "（无标题侧边对话）",
    untitledSubagent: "（无标题子代理）",
    parentPrefix: "主对话：",
    parentUnknown: "未关联到已知主对话",
    workspacePrefix: "项目：",
    createdPrefix: "创建",
    lastActivePrefix: "活跃",
    turnsSuffix: "轮问答",
    stepsSuffix: "步",
    sizeBreakdown: {
      db: "数据库",
      wal: "WAL/SHM",
      brain: "Brain 目录",
      presence: "锁文件",
    },
    deleteOne: "清理此条",
    markPending: "加入退出后清理",
    copyId: "复制 ID",
    copiedId: "已复制",
  },

  preview: {
    emptyTitle: "选择左侧条目查看只读问答预览",
    emptyDesc: "采用 SQLite 只读不可变模式读取，不干扰宿主写入；支持按项目分组、关键词搜索与批量回收站清理。",
    loading: "正在只读解析问答记录…",
    sectionMeta: "会话信息",
    sectionQa: "问答记录（仅 /btw 自身内容，已剥离父对话上下文）",
    sectionSubagentQa: "会话记录预览",
    sectionOrphanFiles: "目录文件清单",
    roleUser: "用户提问",
    roleAssistant: "助手回复",
    roleSystem: "系统步骤",
    toggleThinking: "展开思考摘要",
    hideThinking: "收起思考摘要",
    noQaFound: "未解析到文本问答记录（可能为空会话或尚未落盘）。",
    missingFile: "该会话文件已不存在，可能已被清理，正在自动刷新列表。",
    truncated: "正文较长，已截断部分内容。",
    sourceNoteWalFallback: "该会话存在未落盘 WAL，正文已自动由 transcript_full.jsonl 补齐预览。",
    sourceNoteDb: "数据来源：本地 SQLite（mode=ro&immutable=1 只读模式）",
    orphanNote: "该目录在 brain/ 下无对应 conversations/*.db 文件，属于孤儿沉积目录。",
    storageDetail: "占用明细",
  },

  confirm: {
    titleSingle: "确认清理该条目？",
    titleBatch: "确认批量清理已选条目？",
    titleCleanAll: "确认一键清理全部已关闭的 /btw 侧边对话？",
    recycleNotice: "将同步把对应的 conversations/<uuid>.db*、brain/<uuid>/ 与 presence/<uuid>.lock 移入 Windows 回收站，误删可从回收站还原。",
    permanentNotice: "警告：已选择「彻底删除」，文件将永久移除且无法从回收站恢复！",
    indexGhostNote: "注：为避免干扰运行中的宿主，不会直写 conversation_summaries.db；已删 ID 会自动记入离线清理清单，可随时在退出 Antigravity 后运行清理脚本消除 FTS 残留行。",
    countLabel: "预计清理条目",
    releaseLabel: "预计释放空间",
    skippedLockedLabel: "已自动跳过活跃锁定条目",
    cancel: "取消",
    confirmRecycle: "移入回收站",
    confirmPermanent: "确认彻底删除",
  },

  offlineModal: {
    title: "退出后清理脚本（索引幽灵行与挂起项）",
    desc: "当 Antigravity 完全退出、conversation_summaries.db 释放句柄后，运行下方脚本即可安全清理已删会话在 conversations_fts / conversation_parents 中的残留索引行，以及此前处于活跃锁定状态的挂起条目。",
    pendingDeleted: "待清索引的已删会话",
    detectedStaleIndex: "自动检测到索引库残留幽灵行（对应 .db 已删除）",
    pendingFiles: "待退出后清理的锁定条目",
    exportBtn: "生成并定位 .ps1 脚本",
    exportedPrefix: "已生成脚本：",
    clearQueueBtn: "清空待处理队列",
    emptyQueue: "当前没有待处理的残留索引或挂起项。",
    close: "关闭",
  },

  emptyStates: {
    noSideQuestions: "当前没有发现隐藏的 /btw 侧边对话。",
    noSubagents: "当前没有发现列表外子代理会话。",
    noOrphans: "当前没有发现孤儿沉积目录（已自动排除系统目录 tempmediaStorage）。",
    noSearchMatch: "没有符合当前筛选或关键词条件的记录。",
  },

  toast: {
    deleteSuccessRecycle: "已安全移入回收站",
    deleteSuccessPermanent: "已彻底删除",
    deleteProgress: "正在分批清理",
    deletePartial: "部分条目清理完成，已跳过被锁定项",
    deleteBlockedLocked: "目标条目当前处于活跃锁定状态，已拦截删除",
    offlineExported: "已生成离线清理脚本",
    offlineQueued: "已加入退出后清理队列",
    offlineCleared: "已清空待处理队列",
    errorPrefix: "操作失败：",
  },

  toolText: {
    openedSummary: "已打开「侧边对话管理」面板。",
  },
};
