import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import DOMPurify from "dompurify";
import { marked } from "marked";
import { ZH } from "../src/i18n-zh.mjs";

const $ = id => document.getElementById(id);
const app = new App({ name: ZH.appTitle, version: "1.0.0" }, {}, { autoResize: false });
const tabs = {
  sideQuestions: { count: "sideQuestionsCount", bytes: "sideQuestionsBytes", empty: ZH.emptyStates.noSideQuestions },
  subagents: { count: "subagentsCount", bytes: "subagentsBytes", empty: ZH.emptyStates.noSubagents },
  orphans: { count: "orphansCount", bytes: "orphansBytes", empty: ZH.emptyStates.noOrphans },
};
const number = new Intl.NumberFormat("zh-CN");
const date = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
const sizeFormat = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 });
const collator = new Intl.Collator("zh-CN", { numeric: true });
const CHUNK_SIZE = 5;
const sorts = {
  lastActiveDesc: (a, b) => timestamp(b.lastActiveAt) - timestamp(a.lastActiveAt),
  createdDesc: (a, b) => timestamp(b.createdAt) - timestamp(a.createdAt),
  sizeDesc: (a, b) => total(b) - total(a),
  sizeAsc: (a, b) => total(a) - total(b),
};
const state = {
  tab: "sideQuestions", project: null, query: "", sort: "lastActiveDesc", mode: "recycle",
  selected: new Set(), collapsed: new Set(), unlocked: false,
  scan: null, scanRequest: null, active: null, preview: null, previewError: null, previewVersion: 0,
  busy: false, deleteProgress: null, offlineLoading: false, offline: null, exported: null, offlineError: null,
};
let pendingOpen = {};
let connected = false;
let toolbar;
const shownHostStyles = new Set();
const deleteStatus = el("span", "delete-progress");
deleteStatus.setAttribute("role", "status");
$("header-actions").after(deleteStatus);

function el(tag, className, value) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value !== undefined) node.textContent = value;
  return node;
}

function button(label, action, className = "") {
  const node = el("button", className, label);
  node.type = "button";
  node.addEventListener("click", action);
  return node;
}

function pressed(node, value) {
  node.setAttribute("aria-pressed", String(value));
  return node;
}

function select(label, options, current, change) {
  const node = el("select");
  node.setAttribute("aria-label", label);
  for (const [key, text] of Object.entries(options)) node.add(new Option(text, key));
  node.value = current;
  node.addEventListener("change", () => change(node.value));
  return node;
}

function checkbox(label, checked, change, disabled = false) {
  const node = el("input");
  node.type = "checkbox";
  node.checked = checked;
  node.disabled = disabled;
  node.setAttribute("aria-label", label);
  node.addEventListener("change", () => change(node.checked));
  return node;
}

function bytes(value) {
  let size = Number(value) || 0;
  let unit = 0;
  const units = ["B", "KB", "MB", "GB"];
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit++;
  }
  return sizeFormat.format(size) + " " + units[unit];
}

const total = item => item.sizes?.total ?? 0;
const sum = items => items.reduce((value, item) => value + total(item), 0);
const stamp = value => value != null && Number.isFinite(new Date(value).getTime()) ? date.format(new Date(value)) : "—";
const timestamp = value => new Date(value).getTime() || 0;
const titleOf = item => item.title?.trim() || item.firstPrompt?.trim().slice(0, 100) || ZH.item.untitled;
const unassignedProjectId = "__unassigned__";
const projectOf = item => item.projectId === unassignedProjectId ? null : item.projectId || null;
const activeItems = () => state.scan?.[state.tab] ?? [];
const canManage = () => state.tab !== "subagents" || state.unlocked;
const canDelete = item => canManage() && !item.locked;
const modeText = mode => mode === "permanent" ? ZH.toolbar.deleteModePermanent : ZH.toolbar.deleteModeRecycle;
function errorText(error) {
  const message = String(error?.message ?? error);
  return message.startsWith(ZH.toast.errorPrefix) ? message : ZH.toast.errorPrefix + message;
}
const projectName = item => item.projectName || state.scan?.projects.find(project => project.id === projectOf(item))?.name
  || ZH.projectFilter.unassigned;

function visibleItems() {
  const query = state.query.trim().toLocaleLowerCase("zh-CN");
  return activeItems()
    .filter(item => state.project === null || projectOf(item) === (state.project || null))
    .filter(item => !query || [item.title, item.firstPrompt, item.parentTitle, item.projectName,
      projectName(item), item.workspaceUri, item.agentName, item.id]
      .some(value => value?.toLocaleLowerCase("zh-CN").includes(query)))
    .sort((a, b) => sorts[state.sort](a, b) || collator.compare(titleOf(a), titleOf(b)) || collator.compare(a.id, b.id));
}

function projectGroups(items) {
  const projects = new Map(state.scan?.projects.map(project => [project.id, project]));
  const groups = new Map();
  for (const item of items) {
    const id = projectOf(item);
    if (!groups.has(id)) {
      const project = projects.get(id);
      groups.set(id, { id, name: project?.name || projectName(item), order: project?.orderIndex ?? Infinity, items: [] });
    }
    groups.get(id).items.push(item);
  }
  return [...groups.values()].sort((a, b) => Number(a.id === null) - Number(b.id === null)
    || a.order - b.order || b.items.length - a.items.length || collator.compare(a.name, b.name));
}

function toast(text, level = "") {
  const node = el("p", ["toast", level].filter(Boolean).join(" "), text);
  $("toasts").append(node);
  setTimeout(() => node.remove(), level === "danger" ? 8500 : 5000);
}

async function server(name, args = {}) {
  const result = await app.callServerTool({ name, arguments: args });
  if (result.isError) {
    throw new Error(result.structuredContent?.error || result.content?.find(part => part.type === "text")?.text || name);
  }
  return result.structuredContent;
}

function metric(label, value, className = "") {
  const node = el("span", "metric " + className);
  node.append(el("span", "", label), el("strong", "", value));
  return node;
}

function renderHeader() {
  const stats = state.scan?.stats;
  const count = value => stats ? number.format(value) : "—";
  const queue = state.scan?.offlineQueueSummary;
  const queueCount = queue?.totalCount ?? (queue
    ? Math.max(queue.deletedIdsCount, queue.staleIndexCount ?? 0) + queue.pendingLockedIdsCount : 0);
  const refresh = button(!connected || state.scanRequest ? ZH.toolbar.refreshing : ZH.toolbar.refresh, scan, "button");
  refresh.disabled = !connected || !!state.scanRequest || state.busy;
  const offline = button(ZH.toolbar.offlineIndexBtn, openOffline, "button");
  offline.disabled = !connected || state.busy;
  if (queueCount) offline.append(el("span", "badge", number.format(queueCount)));
  $("header-actions").replaceChildren(refresh, offline);
  const progress = state.deleteProgress;
  deleteStatus.textContent = progress
    ? `${ZH.toast.deleteProgress} ${progress.done}/${progress.total}…` + (progress.freedBytes ? " · " + bytes(progress.freedBytes) : "")
    : "";
  $("stats").replaceChildren(
    metric(ZH.stats.sideQuestionsCount, count(stats?.sideQuestionsCount)),
    metric(ZH.stats.cleanableCount, count(stats?.sideQuestionsCleanable), "success"),
    metric(ZH.stats.lockedCount, count(stats?.sideQuestionsLocked), "warning"),
    metric(ZH.stats.totalSize, stats ? bytes(sum(visibleItems())) : "—"),
    metric(ZH.stats.allHiddenSize, stats ? bytes(stats.totalHiddenBytes) : "—"),
  );
}

function chooseTab(tab) {
  if (state.tab === tab) return;
  state.tab = tab;
  state.project = null;
  resetSelection();
  clearPreview();
  render();
  $("tabs").querySelector('[aria-pressed="true"]')?.focus();
}

function chooseProject(project) {
  if (state.project === project) return;
  state.project = project;
  resetSelection();
  clearPreviewIfFiltered();
  render();
  $("projects").querySelector('[aria-pressed="true"]')?.focus();
}

function renderNavigation() {
  const stats = state.scan?.stats;
  $("tabs").replaceChildren(...Object.entries(tabs).map(([tab, keys]) => {
    const node = pressed(button(ZH.tabs[tab], () => chooseTab(tab), "tab"), state.tab === tab);
    node.append(el("span", "badge", stats ? number.format(stats[keys.count]) + " · " + bytes(stats[keys.bytes]) : "—"));
    return node;
  }));
  const groups = projectGroups(activeItems());
  $("projects").replaceChildren(
    pressed(button(ZH.projectFilter.all, () => chooseProject(null), "project"), state.project === null),
    ...groups.map(group => {
      const key = group.id ?? "";
      const node = pressed(button(group.name, () => chooseProject(key), "project"), state.project === key);
      node.append(el("span", "badge", number.format(group.items.length)));
      return node;
    }),
  );
}

function resetSelection() {
  state.selected.clear();
}

function renderToolbar() {
  const previousFocus = document.activeElement;
  const search = el("input");
  search.type = "search";
  search.placeholder = ZH.toolbar.searchPlaceholder;
  search.setAttribute("aria-label", ZH.toolbar.searchPlaceholder);
  search.value = state.query;
  search.addEventListener("input", () => {
    state.query = search.value;
    const visibleIds = new Set(visibleItems().map(item => item.id));
    for (const id of state.selected) if (!visibleIds.has(id)) state.selected.delete(id);
    clearPreviewIfFiltered();
    renderHeader();
    renderList();
  });
  const sort = select(ZH.toolbar.sortLabel, ZH.toolbar.sortOptions, state.sort, value => {
    state.sort = value;
    renderList();
  });
  const filters = el("div", "filters");
  filters.append(search, sort);
  const controls = el("div", "actions cleanup");
  const mode = select(modeText(state.mode), {
    recycle: ZH.toolbar.deleteModeRecycle,
    permanent: ZH.toolbar.deleteModePermanent,
  }, state.mode, value => {
    state.mode = value;
    mode.setAttribute("aria-label", modeText(value));
  });
  const selectAll = button(ZH.toolbar.selectAllCleanable, () => {
    state.selected = new Set(visibleItems().filter(canDelete).map(item => item.id));
    renderList();
  }, "button");
  const clear = button(ZH.toolbar.clearSelection, () => {
    resetSelection();
    renderList();
  }, "button");
  const batch = button("", () => {
    const selected = visibleItems().filter(item => state.selected.has(item.id));
    confirmDelete(selected, "titleBatch");
  }, "button danger");
  const cleanAll = button(ZH.toolbar.cleanAllClosed, () => confirmDelete(activeItems(), "titleCleanAll"), "button");
  controls.append(mode, selectAll, clear, batch);
  if (state.tab === "sideQuestions") controls.append(cleanAll);
  const nodes = [filters];
  let unlock;
  if (state.tab === "subagents") {
    const notice = el("div", "notice info subagent-notice");
    const label = el("label", "check-label");
    unlock = checkbox(ZH.toolbar.unlockSubagentDelete, state.unlocked, checked => {
      state.unlocked = checked;
      resetSelection();
      controls.hidden = !canManage();
      renderList();
    });
    label.append(unlock, el("span", "", ZH.toolbar.unlockSubagentDelete));
    notice.append(el("p", "", ZH.toolbar.subagentReadOnlyHint), label);
    nodes.push(notice);
  }
  controls.hidden = !canManage();
  nodes.push(controls);
  $("toolbar").replaceChildren(...nodes);
  if (toolbar?.search === previousFocus) search.focus();
  if (toolbar?.sort === previousFocus) sort.focus();
  if (toolbar?.unlock === previousFocus && unlock) unlock.focus();
  toolbar = { search, sort, mode, selectAll, clear, batch, cleanAll, unlock };
}

function updateActions(items = visibleItems()) {
  toolbar.mode.disabled = state.busy;
  toolbar.selectAll.disabled = state.busy || !items.some(item => canDelete(item) && !state.selected.has(item.id));
  toolbar.clear.disabled = state.busy || !state.selected.size;
  toolbar.batch.disabled = state.busy || !state.selected.size;
  toolbar.batch.textContent = ZH.toolbar.batchDelete + " (" + number.format(state.selected.size) + ")";
  toolbar.cleanAll.disabled = state.busy || !activeItems().some(canDelete);
  if (toolbar.unlock) toolbar.unlock.disabled = state.busy;
}

function itemMeta(item) {
  const meta = el("div", "item-meta");
  meta.append(
    el("span", "", ZH.item.parentPrefix + (item.parentTitle || ZH.item.parentUnknown)),
    el("span", "", ZH.item.workspacePrefix + projectName(item)),
    el("span", "", ZH.item.createdPrefix + " " + stamp(item.createdAt)),
    el("span", "", ZH.item.lastActivePrefix + " " + stamp(item.lastActiveAt)),
  );
  if (item.turnCount != null) meta.append(el("span", "", number.format(item.turnCount) + ZH.item.turnsSuffix));
  if (item.stepCount != null) meta.append(el("span", "", number.format(item.stepCount) + ZH.item.stepsSuffix));
  return meta;
}

function itemCard(item) {
  const node = el("article", "card");
  const line = el("div", "card-title");
  const name = titleOf(item);
  const title = pressed(button(name, () => openPreview(item, true), "item-title"), state.active?.id === item.id);
  title.title = name;
  title.dataset.previewId = item.id;
  const status = el("span", item.locked ? "badge warning" : "badge success", item.locked ? ZH.status.locked : ZH.status.cleanable);
  if (item.locked) status.title = item.lockReason || ZH.status.lockedTooltip;
  if (canManage()) {
    const check = checkbox(name, state.selected.has(item.id), checked => {
      if (checked) state.selected.add(item.id);
      else state.selected.delete(item.id);
      node.classList.toggle("checked", checked);
      updateActions();
    }, item.locked || state.busy);
    line.append(check);
  }
  line.append(title, status);
  const footer = el("div", "card-footer");
  footer.append(el("strong", "size", bytes(total(item))));
  if (canManage() && !(item.locked && state.tab === "subagents")) {
    const action = item.locked
      ? button(ZH.item.markPending, () => queueItem(item), "quiet")
      : button(ZH.item.deleteOne, () => confirmDelete([item], "titleSingle"), "quiet");
    action.disabled = state.busy;
    footer.append(action);
  }
  node.classList.toggle("checked", state.selected.has(item.id));
  node.classList.toggle("active", state.active?.id === item.id);
  node.append(line, itemMeta(item), footer);
  return node;
}

function renderList() {
  const items = visibleItems();
  const list = $("list");
  list.setAttribute("aria-busy", String(!connected || Boolean(state.scanRequest)));
  if (!items.length) {
    const message = !state.scan ? (!connected || state.scanRequest ? ZH.toolbar.refreshing : "")
      : activeItems().length ? ZH.emptyStates.noSearchMatch : tabs[state.tab].empty;
    list.replaceChildren(...(message ? [el("p", "empty", message)] : []));
    updateActions(items);
    return;
  }
  const groups = projectGroups(items);
  list.replaceChildren(...groups.map(group => {
    const cards = el("div", "card-stack");
    cards.append(...group.items.map(itemCard));
    if (state.project !== null) return cards;
    const key = JSON.stringify([state.tab, group.id]);
    const section = el("details", "project-group");
    section.open = !state.collapsed.has(key);
    section.addEventListener("toggle", () => {
      if (section.open) state.collapsed.delete(key);
      else state.collapsed.add(key);
    });
    const heading = el("summary", "group-title");
    heading.append(el("strong", "", group.name), el("span", "badge",
      number.format(group.items.length) + " " + ZH.projectFilter.groupHeaderSuffix + " · " + bytes(sum(group.items))));
    section.append(heading, cards);
    return section;
  }));
  updateActions(items);
}

function render() {
  renderHeader();
  renderNavigation();
  renderToolbar();
  renderList();
  renderPreview();
}

function syncActiveCard() {
  for (const title of $("list").querySelectorAll("[data-preview-id]")) {
    const active = title.dataset.previewId === state.active?.id;
    pressed(title, active);
    title.closest(".card").classList.toggle("active", active);
  }
}

function clearPreview() {
  state.previewVersion++;
  state.active = null;
  state.preview = null;
  state.previewError = null;
  renderPreview();
}

function clearPreviewIfFiltered() {
  if (state.active && !visibleItems().some(item => item.id === state.active.id)) clearPreview();
}

async function openPreview(item, reveal = false) {
  const version = ++state.previewVersion;
  state.active = item;
  state.preview = null;
  state.previewError = null;
  syncActiveCard();
  renderPreview();
  const pane = $("preview");
  if (reveal && matchMedia("(max-width: 760px)").matches) {
    pane.focus({ preventScroll: true });
    pane.scrollIntoView({ block: "start" });
  } else {
    pane.scrollTop = 0;
  }
  try {
    const data = await server("app_get_preview", { id: item.id, kind: item.kind });
    if (version !== state.previewVersion) return;
    state.preview = data;
  } catch (error) {
    if (error.message === ZH.preview.missingFile) void scan();
    if (version !== state.previewVersion) return;
    state.previewError = errorText(error);
  }
  renderPreview();
}

async function copyId(id) {
  try {
    await navigator.clipboard.writeText(id);
    toast(ZH.item.copiedId);
  } catch {
    const field = $("preview").querySelector(".id-field");
    field.focus();
    field.select();
    if (document.execCommand("copy")) toast(ZH.item.copiedId);
    else toast(errorText(ZH.item.copyId), "danger");
  }
}

function renderPreview() {
  const pane = $("preview");
  const item = state.active;
  if (!item) {
    const empty = el("div", "empty preview-empty");
    empty.append(el("h2", "", ZH.preview.emptyTitle), el("p", "", ZH.preview.emptyDesc));
    pane.replaceChildren(empty);
    return;
  }
  const heading = el("header", "preview-header");
  const idRow = el("div", "id-row");
  const id = el("input", "id-field");
  id.readOnly = true;
  id.value = item.id;
  id.setAttribute("aria-label", ZH.item.copyId);
  idRow.append(id, button(ZH.item.copyId, () => copyId(item.id), "button"));
  const storage = el("div", "storage");
  storage.setAttribute("aria-label", ZH.preview.storageDetail);
  for (const [key, label] of Object.entries(ZH.item.sizeBreakdown)) {
    storage.append(metric(label, bytes(item.sizes?.[key === "wal" ? "walShm" : key])));
  }
  heading.append(el("h2", "", titleOf(item)), idRow, itemMeta(item), storage);
  const body = el("div", "preview-body");
  if (state.previewError) body.append(el("p", "notice danger", state.previewError));
  else if (!state.preview) body.append(el("p", "notice", ZH.preview.loading));
  else renderPreviewBody(body, item, state.preview);
  pane.replaceChildren(heading, body);
}

function markdown(text) {
  const container = el("div", "markdown");
  const fragment = DOMPurify.sanitize(marked.parse(text || ""), {
    RETURN_DOM_FRAGMENT: true,
    ALLOWED_TAGS: ["a", "p", "blockquote", "ol", "ul", "li", "code", "pre", "em", "strong", "del", "br", "hr",
      "h1", "h2", "h3", "h4", "h5", "h6", "table", "thead", "tbody", "tr", "th", "td"],
    ALLOWED_ATTR: ["href", "title", "start"],
    ALLOW_DATA_ATTR: false,
  });
  for (const link of fragment.querySelectorAll("a[href]")) {
    link.target = "_blank";
    link.rel = "noopener noreferrer";
  }
  container.append(fragment);
  return container;
}

function renderPreviewBody(body, item, preview) {
  if (preview.usedWalFallback) body.append(el("p", "notice warning", ZH.preview.sourceNoteWalFallback));
  if (item.kind === "orphan") {
    body.append(el("p", "notice info", ZH.preview.orphanNote), el("h3", "", ZH.preview.sectionOrphanFiles));
    const wrapper = el("div", "table-wrap");
    const table = el("table", "file-table");
    const rows = table.createTBody();
    for (const file of preview.orphanFiles ?? []) {
      const row = rows.insertRow();
      for (const value of [file.relPath, bytes(file.size), stamp(file.mtime)]) row.insertCell().textContent = value;
    }
    wrapper.append(table);
    body.append(wrapper);
  } else {
    if (!preview.usedWalFallback && preview.source === "sqlite") body.append(el("p", "source", ZH.preview.sourceNoteDb));
    body.append(el("h3", "", state.tab === "sideQuestions" ? ZH.preview.sectionQa : ZH.preview.sectionSubagentQa));
    if (!preview.messages?.length) body.append(el("p", "notice", ZH.preview.noQaFound));
    for (const message of preview.messages ?? []) {
      const user = message.role === "user";
      const box = el("article", user ? "message user" : "message assistant");
      const head = el("div", "message-head");
      head.append(el("strong", "", user ? ZH.preview.roleUser : ZH.preview.roleAssistant));
      if (message.model) head.append(el("span", "badge", message.model));
      if (message.createdAt) head.append(el("time", "", stamp(message.createdAt)));
      box.append(head, markdown(message.text));
      if (message.thinking) {
        const thought = el("details", "thinking");
        const toggle = el("summary", "", ZH.preview.toggleThinking);
        thought.addEventListener("toggle", () => {
          toggle.textContent = thought.open ? ZH.preview.hideThinking : ZH.preview.toggleThinking;
        });
        thought.append(toggle, markdown(message.thinking));
        box.append(thought);
      }
      body.append(box);
    }
  }
  if (preview.truncated && ZH.preview.truncated) body.append(el("p", "notice warning", ZH.preview.truncated));
}

function modalHeading(dialog, title) {
  const node = el("h2", "", title);
  node.id = dialog.id + "-title";
  dialog.setAttribute("aria-labelledby", node.id);
  return node;
}

function confirmDelete(items, titleKey) {
  const targets = items.filter(canDelete);
  const skipped = items.filter(item => item.locked).length;
  if (!targets.length || state.busy) {
    if (skipped) toast(ZH.toast.deleteBlockedLocked, "warning");
    return;
  }
  const dialog = $("confirm");
  const permanent = state.mode === "permanent";
  const metrics = el("div", "dialog-metrics");
  metrics.append(metric(ZH.confirm.countLabel, number.format(targets.length)),
    metric(ZH.confirm.releaseLabel, bytes(sum(targets))),
    metric(ZH.confirm.skippedLockedLabel, number.format(skipped)));
  const footer = el("div", "actions dialog-actions");
  const cancel = button(ZH.confirm.cancel, () => dialog.close(), "button");
  cancel.autofocus = true;
  const mode = state.mode;
  const unlocked = state.tab === "subagents" && state.unlocked;
  footer.append(cancel, button(permanent ? ZH.confirm.confirmPermanent : ZH.confirm.confirmRecycle, () => {
    dialog.close();
    void deleteItems(targets, mode, unlocked);
  }, permanent ? "button danger solid" : "button primary"));
  dialog.replaceChildren(modalHeading(dialog, ZH.confirm[titleKey]), metrics,
    el("p", permanent ? "notice danger" : "notice info", permanent ? ZH.confirm.permanentNotice : ZH.confirm.recycleNotice),
    el("p", "secondary", ZH.confirm.indexGhostNote), footer);
  dialog.showModal();
}

async function mutate(action) {
  if (state.busy) return;
  state.busy = true;
  renderHeader();
  renderList();
  renderOffline();
  try {
    if (state.scanRequest) await state.scanRequest;
    await action();
  } catch (error) {
    toast(errorText(error), "danger");
  } finally {
    state.busy = false;
    renderHeader();
    renderList();
    renderOffline();
  }
}

async function deleteItems(items, mode, unlocked) {
  await mutate(async () => {
    const progress = { done: 0, total: items.length, freedBytes: 0 };
    let deleted = 0;
    let skippedLocked = 0;
    const errors = [];
    state.deleteProgress = progress;
    renderHeader();
    try {
      for (let start = 0; start < items.length; start += CHUNK_SIZE) {
        const chunk = items.slice(start, start + CHUNK_SIZE);
        const result = await server("app_delete_items", {
          ids: chunk.map(item => item.id), kind: items[0].kind, mode,
          ...(unlocked ? { confirmSubagentUnlock: true } : {}),
        });
        deleted += result.deleted.length;
        skippedLocked += result.skippedLocked.length;
        errors.push(...result.errors);
        progress.done += chunk.length;
        progress.freedBytes += result.totalFreedBytes;
        renderHeader();
      }
    } finally {
      state.deleteProgress = null;
      resetSelection();
      if (deleted) {
        const label = skippedLocked ? ZH.toast.deletePartial
          : mode === "permanent" ? ZH.toast.deleteSuccessPermanent : ZH.toast.deleteSuccessRecycle;
        toast(label + " · " + number.format(deleted) + " · " + bytes(progress.freedBytes),
          skippedLocked ? "warning" : "success");
      } else if (skippedLocked) {
        toast(ZH.toast.deleteBlockedLocked, "warning");
      }
      for (const issue of errors) toast(errorText(issue.message), "danger");
      if (state.scanRequest) await state.scanRequest;
      await scan();
    }
  });
}

async function queueItem(item) {
  await mutate(async () => {
    await server("app_queue_offline", { id: item.id, title: titleOf(item), mode: state.mode });
    toast(ZH.toast.offlineQueued ?? ZH.offlineModal.pendingFiles, "success");
    await scan();
  });
}

function queueSection(label, entries, pending, limit = entries.length) {
  const section = el("section", "queue-section");
  section.append(el("h3", "", label + " · " + number.format(entries.length)));
  if (!entries.length) return section;
  const list = el("ul", "queue-list");
  for (const record of entries.slice(0, limit)) {
    const entry = typeof record === "string" ? { id: record } : record;
    const item = el("li");
    if (entry.title) item.append(el("strong", "", entry.title));
    item.append(el("code", "", entry.id));
    if (pending) item.append(el("span", "", [modeText(entry.mode), stamp(entry.queuedAt)].join(" · ")));
    else if (entry.deletedAt) item.append(el("span", "", stamp(entry.deletedAt)));
    list.append(item);
  }
  section.append(list);
  if (entries.length > limit) section.append(el("p", "queue-overflow", "… +" + number.format(entries.length - limit)));
  return section;
}

function renderOffline() {
  const dialog = $("offline");
  if (!dialog.open) return;
  const close = button(ZH.offlineModal.close, () => dialog.close(), "button");
  close.autofocus = true;
  const body = el("div", "offline-body");
  const queue = state.offline;
  const pending = queue && (queue.deletedIndexIds.length || queue.pendingFileDeletes.length);
  const stale = queue?.staleIndexIds ?? [];
  const canExport = pending || stale.length;
  if (state.offlineError) body.append(el("p", "notice danger", state.offlineError));
  if (queue) {
    body.append(queueSection(ZH.offlineModal.pendingDeleted, queue.deletedIndexIds, false),
      queueSection(ZH.offlineModal.pendingFiles, queue.pendingFileDeletes, true));
    const queuedIds = new Set(queue.deletedIndexIds.map(entry => typeof entry === "string" ? entry : entry.id));
    const staleOnly = stale.filter(id => !queuedIds.has(id));
    if (staleOnly.length) body.append(queueSection(ZH.offlineModal.detectedStaleIndex, staleOnly, false, 20));
    if (!canExport) body.append(el("p", "empty", ZH.offlineModal.emptyQueue));
  }
  if (state.offlineLoading) body.append(el("p", "notice", ZH.toolbar.refreshing));
  const scriptPath = state.exported?.scriptPath || queue?.lastScriptPath;
  if (scriptPath) {
    const output = el("div", "script-output");
    output.append(el("p", "", ZH.offlineModal.exportedPrefix), el("code", "", scriptPath));
    if (state.exported?.scriptPreview) output.append(el("pre", "", state.exported.scriptPreview));
    body.append(output);
  }
  const footer = el("div", "actions dialog-actions");
  const exportScript = button(ZH.offlineModal.exportBtn, exportOffline, "button primary");
  const clear = button(ZH.offlineModal.clearQueueBtn, clearOffline, "button");
  exportScript.disabled = !canExport || state.busy || state.offlineLoading;
  clear.disabled = !pending || state.busy || state.offlineLoading;
  footer.append(close, clear, exportScript);
  dialog.replaceChildren(modalHeading(dialog, ZH.offlineModal.title),
    el("p", "secondary", ZH.offlineModal.desc), body, footer);
}

async function loadOffline() {
  state.offlineLoading = true;
  state.offlineError = null;
  renderOffline();
  try {
    state.offline = await server("app_get_offline_queue");
  } catch (error) {
    state.offlineError = errorText(error);
  } finally {
    state.offlineLoading = false;
    renderOffline();
  }
}

function openOffline() {
  $("offline").showModal();
  void loadOffline();
}

async function exportOffline() {
  await mutate(async () => {
    state.exported = await server("app_export_offline_script");
    toast(ZH.toast.offlineExported, "success");
  });
}

async function clearOffline() {
  await mutate(async () => {
    await server("app_clear_offline_queue");
    state.exported = null;
    if (ZH.toast.offlineCleared) toast(ZH.toast.offlineCleared, "success");
    await Promise.all([loadOffline(), scan()]);
  });
}

function scan() {
  if (state.scanRequest) return state.scanRequest;
  const request = (async () => {
    try {
      state.scan = await server("app_scan_all");
      if (state.project !== null && !activeItems().some(item => projectOf(item) === (state.project || null))) {
        state.project = null;
      }
      const available = new Set(visibleItems().filter(canDelete).map(item => item.id));
      for (const id of state.selected) if (!available.has(id)) state.selected.delete(id);
      const fresh = state.active && activeItems().find(item => item.id === state.active.id);
      if (fresh) void openPreview(fresh);
      else if (state.active) clearPreview();
    } catch (error) {
      toast(errorText(error), "danger");
    } finally {
      state.scanRequest = null;
      render();
    }
  })();
  state.scanRequest = request;
  renderHeader();
  if (!state.scan) renderList();
  return request;
}

function applyOpen(options) {
  if (!options) return;
  if (Object.hasOwn(tabs, options.initialTab)) pendingOpen.initialTab = options.initialTab;
  if (typeof options.initialProjectId === "string") pendingOpen.initialProjectId = options.initialProjectId;
  if (!connected) return;
  if (pendingOpen.initialTab || pendingOpen.initialProjectId !== undefined) {
    state.tab = pendingOpen.initialTab ?? state.tab;
    state.project = pendingOpen.initialProjectId === unassignedProjectId ? "" : pendingOpen.initialProjectId ?? null;
    resetSelection();
    clearPreview();
    pendingOpen = {};
    render();
  }
}

function applyContext(ctx) {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  const variables = ctx?.styles?.variables ?? {};
  for (const key of shownHostStyles) {
    if (!(key in variables)) document.documentElement.style.removeProperty(key);
  }
  shownHostStyles.clear();
  applyHostStyleVariables(variables);
  for (const key of Object.keys(variables)) shownHostStyles.add(key);
}

document.title = $("title").textContent = ZH.appTitle;
$("subtitle").textContent = ZH.appSubtitle;

app.ontoolinput = ({ arguments: args }) => {
  if (!args) return;
  applyOpen({ initialTab: args.initialTab ?? (args.tab === "side_questions" ? "sideQuestions" : args.tab),
    initialProjectId: args.initialProjectId ?? args.project_id });
};
app.ontoolresult = result => applyOpen(result.structuredContent);
app.onhostcontextchanged = ctx => {
  const host = app.getHostContext() ?? {};
  applyContext({
    ...host,
    ...(ctx ?? {}),
    styles: { ...(host.styles ?? {}), ...(ctx?.styles ?? {}), variables: { ...(host.styles?.variables ?? {}), ...(ctx?.styles?.variables ?? {}) } },
  });
};
try {
  await app.connect();
  applyContext(app.getHostContext());
  connected = true;
  applyOpen(pendingOpen);
  render();
  $("app").hidden = false;
  void scan();
} catch (error) {
  render();
  $("app").hidden = false;
  toast(errorText(error), "danger");
}

