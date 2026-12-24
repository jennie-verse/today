import {
  DEFAULT_SETTINGS, LIMITS,
  normalizeTask, subtaskProgress, todayKey, taskType, dateKey, clampText,
  reconcileToday, todayCandidates, somedayTasks, todaySlotTasks,
  migrateOrder, sortTodayTiers, autoPromoteEvents, todayDoneTasks,
  nextStamp, keepFinalized, hasEqualOrders, renumberMove,
  nextOrder, somedayFiltered, switchTaskKind, splitNoteLines, tasksFromNoteLines,
} from "./model.js";
import { parseNaturalLanguage } from "./nlp-date.js";
import * as store from "./store.js";
import * as journal from "./journal.js";
import * as syncRunner from "./sync-runner.js";
import { recordTaskDeletion, clearTaskTombstone } from "./sync.js";
import { toast, undoToast, confirmDialog, announce, holdFocus } from "./ui.js";
import { readAddIntake } from "./intake.js";
import { openSettingsSheet } from "./settings.js";

import { initTimeline } from './timeline-ui.js';
import { saveEntry, readSnapshot as readTimelineSnapshot, logFocusSession } from './timeline-store.js';
import { zoneNow, isoAt, formatClock as formatClockAmPm } from './timeline-time.js';
import { recoverRestore } from './data-transfer.js';
const $ = (id) => document.getElementById(id);

const state = { tasks: [], settings: DEFAULT_SETTINGS };

function applyFont() {
  document.documentElement.style.setProperty("--f", `${state.settings.font}px`);
}

async function loadTasks() {
  state.tasks = await store.getAllTasks();
}

async function reconcile() {
  const { tasks, rolled, finalized } = reconcileToday(state.tasks, todayKey());
  if (rolled.length) {
    const toWrite = tasks.filter((t) => rolled.includes(t.id));
    await store.bulkPutTasks(toWrite);
    journal.recordRollover(toWrite).catch(() => {});
  }
  state.tasks = tasks;
  if (finalized.length) await finalizeEndedDay(finalized);

  // Event auto-promotion only (plan §3-3): a Someday event scheduled for
  // today moves to the top of Today. Tasks/notes are never auto-promoted.
  const { tasks: afterPromote, promoted } = autoPromoteEvents(state.tasks, todayKey());
  if (promoted.length) {
    const toWrite = afterPromote.filter((t) => promoted.includes(t.id));
    await store.bulkPutTasks(toWrite);
    state.tasks = afterPromote;
  }
}

// Event/Note whose day ended still unmarked: it never rolls forward. Daybook
// gets its last-known state for the day it was open for, and only once that
// record is queued is the row removed here (journal: false keeps the normal
// delete record from overwriting the one written by hand; the removal still
// syncs). Without Journal this row is the only copy, so it goes to Someday.
// So does an Event whose date is still to come.
//
// Both outcomes carry the same stamp, derived from the row itself: devices that
// disagree converge (a removal wins a tie, because Daybook has the record), and
// an edit made on another device in the meantime beats either.
async function finalizeEndedDay(finalized) {
  const key = todayKey();
  const recorded = await Promise.race([
    journal.recordRollover(finalized.filter((t) => !(t.scheduledFor >= key))),
    new Promise((resolve) => { setTimeout(resolve, 5000, new Set()); }), // never hold the app back
  ]).catch(() => new Set());
  let kept = 0;
  for (const task of finalized) {
    if (recorded.has(task.id)) {
      await store.replaceTaskIfUnchanged(task, null, { journal: false, deletedAt: nextStamp(task.updatedAt) });
    } else {
      const next = keepFinalized(task, key);
      if (await store.replaceTaskIfUnchanged(task, next, { journal: false }) && next.scheduledFor !== key) kept += 1;
    }
  }
  await loadTasks();
  if (kept) toast(`Moved ${kept} unfinished ${kept === 1 ? "item" : "items"} from an earlier day to Someday`, { duration: 6000 });
}

// One-time additive migration: records saved before `type`/`order` existed
// get an `order` assigned by ascending createdAt, numbered separately per
// status bucket. Does not touch the IndexedDB schema version — same store,
// same keyPath, just filling in a field that used to be absent.
async function migrate() {
  const changed = migrateOrder(state.tasks);
  if (!changed.length) return;
  await store.bulkPutTasks(changed);
  const byId = new Map(changed.map((t) => [t.id, t]));
  state.tasks = state.tasks.map((t) => byId.get(t.id) || t);
}

async function refresh() {
  await loadTasks();
  await migrate();
  await reconcile();
  render();
}

// ---------- row builders ----------

function node(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text != null) el.textContent = text;
  return el;
}

function subtaskRow(task, subtask) {
  const row = node("div", "subtask-row" + (subtask.done ? " done" : ""));
  const check = node("button", "check");
  check.type = "button";
  check.setAttribute("aria-label", `${subtask.done ? "Mark not done" : "Mark done"}: ${subtask.title}`);
  const dot = node("span", "dot");
  check.appendChild(dot);
  check.addEventListener("click", async () => {
    const next = { ...task, subtasks: task.subtasks.map((s) => s.id === subtask.id ? { ...s, done: !s.done } : s) };
    await store.putTask(normalizeTask({ ...next, status: next.status }));
    await refresh();
  });
  row.append(check, node("span", "title", subtask.title));
  return row;
}

function actionButton(label, glyph, onClick) {
  const b = document.createElement("button");
  b.type = "button";
  b.setAttribute("aria-label", label);
  b.title = label;
  b.textContent = glyph;
  b.addEventListener("click", onClick);
  return b;
}

async function completeTask(task) {
  const done = task.status !== "done";
  const destStatus = done ? "done" : "someday";
  const next = normalizeTask({
    ...task,
    status: destStatus,
    order: nextOrder(state.tasks, destStatus),
    doneAt: done ? new Date().toISOString() : null,
    doneDate: done ? todayKey() : null,
  });
  await store.putTask(next);
  announce(`${next.title} ${done ? "completed" : "reopened"}`);
  if (done && taskType(next) === "task") await maybeLogTaskToTimeline(next);
  await refresh();
}

// Dismisses a "today candidate" suggestion without promoting it — clears
// scheduledFor so it stops matching todayCandidates and quietly stays a
// normal Someday item (still reachable there, just no longer suggested).
async function skipCandidate(task) {
  const next = normalizeTask({ ...task, scheduledFor: null });
  await store.putTask(next);
  toast(`Kept in Someday`);
  await refresh();
}

async function promoteTask(task) {
  const next = normalizeTask({ ...task, status: "today", order: nextOrder(state.tasks, "today"), todayDate: todayKey() });
  await store.putTask(next);
  toast(`Moved to Today`);
  await refresh();
}

// "Soon" toggle (not today's must-do, but should stay visible instead of
// disappearing into Someday). Only meaningful while in Today — see model.js.
async function toggleSoon(task) {
  const next = normalizeTask({ ...task, soon: !task.soon });
  await store.putTask(next);
  toast(next.soon ? "Marked as Soon" : "Unmarked");
  await refresh();
}

// "Mark as Cancel" (Task/Event only — see openRowMenu). Distinct from
// Delete: the task leaves Today for good (no rollover, per model.js) but
// Daybook keeps a "cancelled" record of it for the day, instead of losing
// the entry entirely the way a Delete's tombstone would.
async function cancelTask(task) {
  const next = normalizeTask({
    ...task,
    status: "canceled",
    order: nextOrder(state.tasks, "canceled"),
    todayDate: null,
    canceledAt: new Date().toISOString(),
    canceledDate: todayKey(),
  });
  await store.putTask(next);
  // No list shows cancelled items, so a slip has to be reversible right here.
  undoToast("Cancelled", { onUndo: async () => {
    try { await store.putTask(normalizeTask(task)); await refresh(); }
    catch (err) { toast(err?.message || "Couldn't undo that"); }
  } });
  await refresh();
}

async function deferTask(task) {
  const next = normalizeTask({ ...task, status: "someday", order: nextOrder(state.tasks, "someday"), todayDate: null });
  await store.putTask(next);
  toast(`Moved to Someday`);
  await refresh();
}

// Hands the task off to Focus (plan: today<->focus handoff) — opens Focus
// with the title pre-filled so the user doesn't retype it there. Today keeps
// its own copy of the task untouched; Focus decides what to do with it.
async function sendToFocus(task) {
  // Starts a Current activity entry right away so the Timeline reflects the
  // handoff even though Focus can't write back until the session ends — the
  // user (or the completion handoff/auto-import) adds the end time later.
  const zone = zoneNow();
  try {
    await saveEntry({ title: clampText(task.title, 140), startedAt: isoAt(Date.now(), zone), endedAt: null, timeZone: zone, isRunning: true }, { switchCurrent: true });
    refresh();
  } catch { /* best-effort; Focus still opens even if the Timeline entry couldn't start */ }
  const params = new URLSearchParams({ task: task.title, from: "today", taskId: task.id });
  location.href = `../focus/?${params.toString().replace(/\+/g, "%20")}`;
}

async function deleteTask(task) {
  const ok = await confirmDialog({
    title: "Delete task?",
    message: `"${task.title}" will be removed.`,
    confirmLabel: "Delete",
    danger: true,
  });
  if (!ok) return;
  // Without the deletion mark the next sync would bring the task back, so it is
  // stored first and nothing is deleted when that fails (storage full).
  try { recordTaskDeletion(task); }
  catch { toast("Couldn't delete this item. Free some storage and try again."); return; }
  try { await store.deleteTaskById(task.id); }
  catch (err) {
    try { clearTaskTombstone(task.id); } catch { /* the item is still here to delete again */ }
    toast(err?.message || "Couldn't delete this item.");
    return;
  }
  toast("Deleted");
  await refresh();
}

// Edits a task's title (and, for tasks created via natural-language input,
// its date/time) through the same NL parser and normalizeTask/store.putTask
// path as creation — so IndexedDB, sync, and Journal ("edited" activity via
// inferTaskAction) all stay consistent with every other mutation.
function openTaskEditor(task) {
  const overlay = node("div", "overlay");
  let release = () => {};
  const frame = node("div", "frame");
  const sheet = node("div", "sheet");
  sheet.setAttribute("role", "dialog");
  sheet.setAttribute("aria-modal", "true");
  const header = node("div", "sheet-hdr");
  const isNote = task.type === "note";
  header.append(node("h2", "", isNote ? "Edit note" : "Edit task"), (() => {
    const b = node("button", "ico", "✕"); b.type = "button"; b.setAttribute("aria-label", "Close"); return b;
  })());
  const closeBtn = header.lastChild;

  const body = node("div", "sheet-body");
  // Note keeps its multi-line textarea in Edit too — Enter must insert a
  // newline there (same as the add-bar's Note textarea), not submit. Only
  // Task/Event use the single-line input where Enter saves, and only those
  // go through the NL parser: a Note's raw text is never reinterpreted as a
  // date/time phrase and its internal newlines must survive the round trip.
  const input = isNote ? document.createElement("textarea") : document.createElement("input");
  if (!isNote) input.type = "text";
  input.maxLength = isNote ? 2000 : 140;
  input.value = task.title;
  input.style.width = "100%";
  if (isNote) { input.style.minHeight = "120px"; input.style.resize = "vertical"; }
  input.setAttribute("aria-label", isNote ? "Note text" : "Task title");
  const hint = node("p", "hint", isNote ? "" : "You can include a date, e.g. \"tomorrow\", to reschedule.");
  body.append(input, hint);

  // Explicit, visible time control — separate from the free-text date
  // parser above. A Task keeps its kind as Task even with a time set (no
  // time badge in Today; the time only matters for Timeline later). Only
  // Task/Event get this row; a Note has no time concept.
  const kind = taskType(task);
  let timeInput = null;
  let endTimeInput = null;
  let endTimeRow = null;
  if (!isNote) {
    const timeRow = node("div", "field-row");
    timeRow.style.display = "flex";
    timeRow.style.alignItems = "center";
    timeRow.style.gap = "8px";
    timeRow.style.marginTop = "10px";
    const timeLabel = node("label", "", kind === "event" ? "Time" : "Start time");
    timeLabel.style.flex = "0 0 auto";
    timeInput = document.createElement("input");
    timeInput.type = "time";
    timeInput.value = minutesToTimeValue(task.scheduledAtMinutes);
    // Global input[type="time"] CSS sets width:100% for the single-column
    // forms elsewhere; override to a fixed width here since this one shares
    // its row with a label and a Clear button.
    timeInput.style.flex = "0 0 auto";
    timeInput.style.width = "140px";
    const timeInputId = "task-editor-time-" + task.id;
    timeInput.id = timeInputId;
    timeLabel.setAttribute("for", timeInputId);
    const clearTimeBtn = node("button", "btn ghost", "Clear");
    clearTimeBtn.type = "button";
    clearTimeBtn.setAttribute("aria-label", "Clear time");
    clearTimeBtn.addEventListener("click", () => { timeInput.value = ""; updateEndTimeVisibility(); });
    timeRow.append(timeLabel, timeInput, clearTimeBtn);
    body.appendChild(timeRow);

    // End time only makes sense alongside a start time — an all-day Event
    // ("00:00", no start time) or a Task with no start time hides it. For a
    // Task, giving both times here is what opts it into Timeline on save
    // (see maybeSyncTimelineOnSave); for an Event a start time alone still
    // triggers the end-time prompt on save if this is left blank.
    endTimeRow = node("div", "field-row");
    endTimeRow.style.display = "flex";
    endTimeRow.style.alignItems = "center";
    endTimeRow.style.gap = "8px";
    endTimeRow.style.marginTop = "8px";
    const endTimeLabel = node("label", "", "End time");
    endTimeLabel.style.flex = "0 0 auto";
    endTimeInput = document.createElement("input");
    endTimeInput.type = "time";
    endTimeInput.value = minutesToTimeValue(task.scheduledEndMinutes);
    endTimeInput.style.flex = "0 0 auto";
    endTimeInput.style.width = "140px";
    const endTimeInputId = "task-editor-endtime-" + task.id;
    endTimeInput.id = endTimeInputId;
    endTimeLabel.setAttribute("for", endTimeInputId);
    const clearEndTimeBtn = node("button", "btn ghost", "Clear");
    clearEndTimeBtn.type = "button";
    clearEndTimeBtn.setAttribute("aria-label", "Clear end time");
    clearEndTimeBtn.addEventListener("click", () => { endTimeInput.value = ""; });
    endTimeRow.append(endTimeLabel, endTimeInput, clearEndTimeBtn);
    body.appendChild(endTimeRow);

    function updateEndTimeVisibility() {
      // "00:00" is the app's all-day/no-time placeholder everywhere else
      // (formatClock, the Today badge) — treated the same as empty here,
      // so an all-day Event never shows an End time row to fill in.
      const hasTime = timeInput.value && timeInput.value !== "00:00";
      // Inline display:flex (set above) would otherwise outrank the
      // `hidden` attribute's UA-stylesheet display:none, so toggle the
      // inline style directly rather than `.hidden`.
      endTimeRow.style.display = hasTime ? "flex" : "none";
      if (!hasTime) endTimeInput.value = "";
    }
    timeInput.addEventListener("change", updateEndTimeVisibility);
    timeInput.addEventListener("input", updateEndTimeVisibility);
    updateEndTimeVisibility();
  }

  const foot = node("div", "sheet-foot");
  const cancelBtn = node("button", "btn ghost", "Cancel");
  cancelBtn.type = "button";
  const saveBtn = node("button", "btn primary", "Save");
  saveBtn.type = "button";
  foot.append(cancelBtn, saveBtn);

  let composing = false;
  input.addEventListener("compositionstart", () => { composing = true; });
  input.addEventListener("compositionend", () => { composing = false; });

  async function save() {
    if (composing) return;
    const raw = input.value;
    if (!raw.trim()) { toast("Title is required."); return; }
    try {
      let next;
      let movedTo = null;
      let startMinutes = null;
      let endMinutes = null;
      if (isNote) {
        next = normalizeTask({ ...task, title: raw, type: "note" });
      } else {
        const parsed = parseNaturalLanguage(raw, { now: new Date(), dateOnly: true });
        startMinutes = timeInput ? timeValueToMinutes(timeInput.value) : task.scheduledAtMinutes;
        endMinutes = endTimeInput && hasRealTime(startMinutes) ? timeValueToMinutes(endTimeInput.value) : null;
        // Editing never changes kind — a Task stays a Task even if the text
        // or the time field includes a time; only "Change type" switches
        // kind. The time field is the single source of truth for the time
        // (empty = cleared); the text is only ever read for a date phrase.
        // A new date after today takes the row out of Today: it would
        // otherwise be closed at midnight, before the day it is meant for.
        const later = task.status === "today" && parsed.scheduledFor > todayKey();
        if (later) movedTo = parsed.scheduledFor;
        next = normalizeTask({
          ...task,
          title: parsed.title,
          type: taskType(task),
          scheduledFor: parsed.scheduledFor ?? task.scheduledFor,
          scheduledAtMinutes: startMinutes,
          scheduledEndMinutes: endMinutes,
          ...(later ? { status: "someday", todayDate: null, order: nextOrder(state.tasks, "someday") } : {}),
        });
      }
      await store.putTask(next);
      close();
      toast(movedTo ? `Moved to Someday · ${movedTo}` : "Task updated");
      if (!isNote) await maybeSyncTimelineOnSave(next, startMinutes, endMinutes);
      await refresh();
    } catch (err) {
      toast(err?.message || "Couldn't update that task");
    }
  }

  function close() {
    if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
    release();
  }
  closeBtn.addEventListener("click", close);
  cancelBtn.addEventListener("click", close);
  saveBtn.addEventListener("click", save);
  if (!isNote) {
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !composing && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); save(); }
    });
  }
  overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });

  sheet.append(header, body, foot);
  frame.appendChild(sheet);
  overlay.appendChild(frame);
  $("sheet-host").appendChild(overlay);
  release = holdFocus(sheet, close);
  input.focus();
  input.select();
}

function openSubtaskEditor(task) {
  const overlay = node("div", "overlay");
  let release = () => {};
  const frame = node("div", "frame");
  const sheet = node("div", "sheet");
  sheet.setAttribute("role", "dialog");
  sheet.setAttribute("aria-modal", "true");
  const header = node("div", "sheet-hdr");
  header.append(node("h2", "", "Subtasks"), (() => {
    const b = node("button", "ico", "✕"); b.type = "button"; b.setAttribute("aria-label", "Close"); return b;
  })());
  const closeBtn = header.lastChild;

  const body = node("div", "sheet-body");
  const list = node("div", "group-list");
  body.appendChild(list);

  const addRow = node("div");
  addRow.style.display = "flex"; addRow.style.gap = "8px"; addRow.style.marginTop = "10px";
  const addInput = document.createElement("input");
  addInput.type = "text"; addInput.maxLength = 100; addInput.placeholder = "Add a subtask"; addInput.style.flex = "1";
  const addBtn = node("button", "btn", "Add");
  addBtn.type = "button";
  addRow.append(addInput, addBtn);
  const limitHint = node("p", "hint", "");
  body.append(addRow, limitHint);

  let current = task;
  function renderList() {
    list.replaceChildren();
    current.subtasks.forEach((s) => {
      const row = node("div", "subtask-row" + (s.done ? " done" : ""));
      const check = node("button", "check");
      check.type = "button";
      check.setAttribute("aria-label", `Toggle: ${s.title}`);
      check.appendChild(node("span", "dot"));
      check.addEventListener("click", async () => {
        current = normalizeTask({ ...current, subtasks: current.subtasks.map((x) => x.id === s.id ? { ...x, done: !x.done } : x) });
        await store.putTask(current);
        renderList();
      });
      const titleEl = node("span", "title", s.title);
      titleEl.style.cursor = "pointer";
      titleEl.setAttribute("role", "button");
      titleEl.setAttribute("tabindex", "0");
      titleEl.setAttribute("aria-label", `Edit: ${s.title}`);
      async function startEdit() {
        const input = document.createElement("input");
        input.type = "text";
        input.maxLength = 100;
        input.value = s.title;
        input.style.flex = "1";
        row.replaceChild(input, titleEl);
        input.focus();
        input.select();
        let editComposing = false;
        input.addEventListener("compositionstart", () => { editComposing = true; });
        input.addEventListener("compositionend", () => { editComposing = false; });
        let done = false;
        async function commit() {
          if (done) return;
          done = true;
          const value = input.value.trim();
          if (value && value !== s.title) {
            current = normalizeTask({ ...current, subtasks: current.subtasks.map((x) => x.id === s.id ? { ...x, title: value.slice(0, 100) } : x) });
            await store.putTask(current);
          }
          renderList();
        }
        input.addEventListener("blur", commit);
        input.addEventListener("keydown", (e) => {
          if (e.key === "Enter" && !editComposing && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); input.blur(); }
          if (e.key === "Escape" && !e.isComposing && e.keyCode !== 229) { done = true; renderList(); }
        });
      }
      titleEl.addEventListener("click", startEdit);
      titleEl.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); startEdit(); }
      });
      const del = node("button", "", "✕");
      del.type = "button"; del.setAttribute("aria-label", `Remove: ${s.title}`);
      del.style.minWidth = "44px"; del.style.minHeight = "44px"; del.style.background = "none"; del.style.border = "0"; del.style.color = "var(--text-3)"; del.style.cursor = "pointer";
      del.addEventListener("click", async () => {
        current = normalizeTask({ ...current, subtasks: current.subtasks.filter((x) => x.id !== s.id) });
        await store.putTask(current);
        renderList();
      });
      row.append(check, titleEl, del);
      list.appendChild(row);
    });
    limitHint.textContent = current.subtasks.length
      ? `${current.subtasks.length} subtask${current.subtasks.length === 1 ? "" : "s"}. Tap a title to rename it.`
      : "No subtasks yet.";
  }
  renderList();

  let composing = false;
  addInput.addEventListener("compositionstart", () => { composing = true; });
  addInput.addEventListener("compositionend", () => { composing = false; });
  async function addSubtask() {
    if (composing) return;
    const title = addInput.value.trim();
    if (!title) return;
    current = normalizeTask({ ...current, subtasks: [...current.subtasks, { title, done: false }] });
    await store.putTask(current);
    addInput.value = "";
    renderList();
  }
  addBtn.addEventListener("click", addSubtask);
  addInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !composing && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); addSubtask(); }
  });

  function close() {
    if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
    release();
    refresh();
  }
  closeBtn.addEventListener("click", close);
  overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });

  sheet.append(header, body);
  frame.appendChild(sheet);
  overlay.appendChild(frame);
  $("sheet-host").appendChild(overlay);
  release = holdFocus(sheet, close);
}

// Move up/down (from the row's ⋯ menu) swaps `order` with the adjacent
// neighbor in `tierList` — the caller passes whatever already-sorted list
// `task` belongs to: a Today tier (from sortTodayTiers) or the current
// Someday list (from somedayFiltered). No-op at either end of that list.
async function moveTask(task, direction, tierList) {
  const idx = tierList.findIndex((t) => t.id === task.id);
  const targetIdx = idx + direction;
  if (idx < 0 || targetIdx < 0 || targetIdx >= tierList.length) return;
  const other = tierList[targetIdx];
  // A Someday filter can hide rows, so equal numbers are looked for in the whole list.
  const list = task.status === "someday" ? somedayFiltered(state.tasks) : tierList;
  if (hasEqualOrders(list)) {
    const updatedAt = new Date().toISOString();
    const rows = renumberMove(list, task.id, other.id, direction).map((t) => ({ ...t, updatedAt }));
    await store.bulkPutTasks(rows, { notify: true, journal: false });
    await refresh();
    return;
  }
  const a = normalizeTask({ ...task, order: other.order ?? 0 });
  const b = normalizeTask({ ...other, order: task.order ?? 0 });
  await store.putTask(a);
  await store.putTask(b);
  await refresh();
}

// Task -> Note kind-switching drops subtasks (Notes have no subtask concept —
// decision documented in docs/TEST-REPORT.md §8). Warn/confirm first if any
// exist; Note -> Task never fabricates subtasks. Switching to/from "event"
// leaves scheduledFor/scheduledAtMinutes untouched (simplest safe option —
// the user picks a time afterwards via Edit if needed).
async function changeTaskKind(task, kind) {
  if (kind === taskType(task)) return;
  if (kind === "note" && task.subtasks?.length) {
    const ok = await confirmDialog({
      title: "Change to Note?",
      message: `${task.subtasks.length} subtask${task.subtasks.length === 1 ? "" : "s"} will be removed.`,
      confirmLabel: "Change to Note",
      danger: true,
    });
    if (!ok) return;
  }
  const next = switchTaskKind(task, kind);
  await store.putTask(next);
  toast("Kind changed");
  await refresh();
}

function openKindSheet(task) {
  const overlay = node("div", "overlay");
  let release = () => {};
  const frame = node("div", "frame");
  const sheet = node("div", "sheet");
  sheet.setAttribute("role", "dialog");
  sheet.setAttribute("aria-modal", "true");
  const header = node("div", "sheet-hdr");
  header.append(node("h2", "", "Change type"), (() => {
    const b = node("button", "ico", "✕"); b.type = "button"; b.setAttribute("aria-label", "Close"); return b;
  })());
  const closeBtn = header.lastChild;
  const body = node("div", "sheet-body menu-list");
  function close() {
    if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
    release();
  }
  [["task", "☐ Task"], ["note", "— Note"], ["event", "⏱ Event"]].forEach(([kind, label]) => {
    body.appendChild(menuItemButton(label, () => { close(); changeTaskKind(task, kind); }));
  });
  overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
  closeBtn.addEventListener("click", close);
  sheet.append(header, body);
  frame.appendChild(sheet);
  overlay.appendChild(frame);
  $("sheet-host").appendChild(overlay);
  release = holdFocus(sheet, close);
}

// Turn into tasks (plan §4): shows the note verbatim, splits only on
// newlines (blank lines discarded), each line is an editable checked-by-
// default row; "Create" creates the checked lines as new Someday Tasks with
// `order` continuing right after the source note's order. The original note
// is never modified or deleted.
function openTurnIntoTasksSheet(note) {
  const overlay = node("div", "overlay");
  let release = () => {};
  const frame = node("div", "frame");
  const sheet = node("div", "sheet");
  sheet.setAttribute("role", "dialog");
  sheet.setAttribute("aria-modal", "true");
  const header = node("div", "sheet-hdr");
  header.append(node("h2", "", "Turn into tasks"), (() => {
    const b = node("button", "ico", "✕"); b.type = "button"; b.setAttribute("aria-label", "Close"); return b;
  })());
  const closeBtn = header.lastChild;

  const body = node("div", "sheet-body");
  const original = node("p", "hint");
  original.style.whiteSpace = "pre-wrap";
  original.textContent = note.title;
  body.appendChild(original);

  const list = node("div", "group-list");
  body.appendChild(list);

  const lines = splitNoteLines(note.title);
  const rows = lines.map((text) => ({ text, checked: true }));

  function renderRows() {
    list.replaceChildren();
    rows.forEach((r, idx) => {
      const row = node("div", "subtask-row");
      const check = node("button", "check" + (r.checked ? "" : ""));
      check.type = "button";
      check.setAttribute("aria-label", `${r.checked ? "Uncheck" : "Check"}: ${r.text}`);
      const dot = node("span", "dot");
      if (r.checked) dot.style.background = "var(--accent)";
      check.appendChild(dot);
      check.addEventListener("click", () => { r.checked = !r.checked; renderRows(); });

      const titleEl = node("span", "title", r.text);
      titleEl.style.cursor = "pointer";
      titleEl.setAttribute("role", "button");
      titleEl.setAttribute("tabindex", "0");
      async function startEdit() {
        const input = document.createElement("input");
        input.type = "text";
        input.maxLength = 140;
        input.value = r.text;
        input.style.flex = "1";
        row.replaceChild(input, titleEl);
        input.focus();
        input.select();
        let editComposing = false;
        input.addEventListener("compositionstart", () => { editComposing = true; });
        input.addEventListener("compositionend", () => { editComposing = false; });
        function commit() {
          const value = input.value.trim();
          if (value) { rows[idx] = { ...rows[idx], text: value }; }
          renderRows();
        }
        input.addEventListener("blur", commit);
        input.addEventListener("keydown", (e) => {
          if (e.key === "Enter" && !editComposing && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); input.blur(); }
          if (e.key === "Escape" && !e.isComposing && e.keyCode !== 229) { renderRows(); }
        });
      }
      titleEl.addEventListener("click", startEdit);
      titleEl.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); startEdit(); } });

      row.append(check, titleEl);
      list.appendChild(row);
    });
  }
  renderRows();

  const foot = node("div", "sheet-foot");
  const cancelBtn = node("button", "btn ghost", "Cancel");
  cancelBtn.type = "button";
  const createBtn = node("button", "btn primary", "Create");
  createBtn.type = "button";
  foot.append(cancelBtn, createBtn);

  createBtn.addEventListener("click", async () => {
    const chosen = rows.filter((r) => r.checked).map((r) => r.text);
    if (!chosen.length) { close(); return; }
    const drafts = tasksFromNoteLines(chosen, note.order);
    for (const draft of drafts) await store.putTask(draft);
    close();
    toast(`${drafts.length} task${drafts.length === 1 ? "" : "s"} created`);
    await refresh();
  });

  function close() {
    if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
    release();
  }
  cancelBtn.addEventListener("click", close);
  overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
  closeBtn.addEventListener("click", close);

  sheet.append(header, body, foot);
  frame.appendChild(sheet);
  overlay.appendChild(frame);
  $("sheet-host").appendChild(overlay);
  release = holdFocus(sheet, close);
}

function menuItemButton(label, onClick, { danger = false } = {}) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "menu-item" + (danger ? " danger" : "");
  b.textContent = label;
  b.addEventListener("click", onClick);
  return b;
}

// Row "⋯" menu (plan §3-6): consolidates the per-row actions that used to be
// separate icon buttons, plus the new move up/down actions. Only the items
// relevant to stage 1's feature set — no Turn-into-tasks, no kind-switching.
function openRowMenu(task, { context, tierList }) {
  const overlay = node("div", "overlay");
  let release = () => {};
  const frame = node("div", "frame");
  const sheet = node("div", "sheet");
  sheet.setAttribute("role", "dialog");
  sheet.setAttribute("aria-modal", "true");
  const header = node("div", "sheet-hdr");
  header.append(node("h2", "", task.title), (() => {
    const b = node("button", "ico", "✕"); b.type = "button"; b.setAttribute("aria-label", "Close"); return b;
  })());
  const closeBtn = header.lastChild;

  const body = node("div", "sheet-body menu-list");

  function close() {
    if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
    release();
  }
  function act(fn) { return () => { close(); fn(); }; }

  const kind = taskType(task);
  body.appendChild(menuItemButton("Edit", act(() => openTaskEditor(task))));
  if (context !== "done") {
    body.appendChild(menuItemButton("Send to Focus", act(() => sendToFocus(task))));
  }
  if (context !== "done" && kind === "task") {
    body.appendChild(menuItemButton("Edit subtasks", act(() => openSubtaskEditor(task))));
  }
  if (context === "today") {
    body.appendChild(menuItemButton("Move up", act(() => moveTask(task, -1, tierList))));
    body.appendChild(menuItemButton("Move down", act(() => moveTask(task, 1, tierList))));
    // Soon only changes how an unfinished plain Task is judged in Daybook
    // (open vs. cancelled) — a Note is never marked cancelled there and an
    // Event always shows its time badge, so the toggle would be a no-op for
    // either and is hidden to avoid a confusing dead option.
    if (kind === "task") {
      body.appendChild(menuItemButton(task.soon ? "Unmark Soon" : "Mark as Soon", act(() => toggleSoon(task))));
    }
    // Event/Note have no checkbox, so "Mark as Done" is their only path to
    // Done (completeTask, gated purely on task.status) — Task uses the
    // circle checkbox instead. Someday must not offer this (per spec), which
    // is why it lives inside this context === "today" branch rather than a
    // standalone `kind === "note"` check.
    if (kind === "event" || kind === "note") {
      body.appendChild(menuItemButton("Mark as Done", act(() => completeTask(task))));
    }
    // Mark as Cancel (Task/Event only, per spec — a Note has no cancelled
    // concept in Daybook). Leaves Today for good, unlike an unfinished plain
    // Task which keeps rolling forward.
    if (kind === "task" || kind === "event") {
      body.appendChild(menuItemButton("Mark as Cancel", act(() => cancelTask(task)), { danger: true }));
    }
    body.appendChild(menuItemButton("Move to Someday", act(() => deferTask(task))));
  } else if (context === "someday") {
    body.appendChild(menuItemButton("Move up", act(() => moveTask(task, -1, tierList))));
    body.appendChild(menuItemButton("Move down", act(() => moveTask(task, 1, tierList))));
    body.appendChild(menuItemButton("Move to Today", act(() => promoteTask(task))));
  } else if (context === "done") {
    body.appendChild(menuItemButton("Reopen", act(() => completeTask(task))));
  }
  if (context !== "done") {
    body.appendChild(menuItemButton("Change type", act(() => openKindSheet(task))));
  }
  if (context !== "done" && kind === "note") {
    body.appendChild(menuItemButton("Turn into tasks", act(() => openTurnIntoTasksSheet(task))));
  }
  body.appendChild(menuItemButton("Delete", act(() => deleteTask(task)), { danger: true }));

  overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
  closeBtn.addEventListener("click", close);

  sheet.append(header, body);
  frame.appendChild(sheet);
  overlay.appendChild(frame);
  $("sheet-host").appendChild(overlay);
  release = holdFocus(sheet, close);
}

// 00:00 is the all-day placeholder (no time set) and stays unadorned;
// any real scheduled time gets the 12-hour AM/PM form used elsewhere.
function formatClock(minutes) {
  const m = Number.isFinite(minutes) ? minutes : 0;
  if (m === 0) return "00:00";
  return formatClockAmPm(m);
}

// <input type="time"> always takes/returns 24-hour "HH:MM" regardless of
// the visitor's locale, independent of the AM/PM display used elsewhere.
function minutesToTimeValue(minutes) {
  if (!Number.isFinite(minutes)) return "";
  const h = Math.floor(minutes / 60) % 24;
  const m = minutes % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}
function timeValueToMinutes(value) {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(value || ""));
  if (!m) return null;
  return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
}

// ---------- Today -> Timeline handoff ----------
//
// A Task/Event only ever reaches Timeline through one of two paths: the Edit
// sheet's Start/End time fields (below), or completing a Task from Today
// (maybeLogTaskToTimeline). Both funnel into pushTimelineEntry, which keeps
// a task and its Timeline entry linked via task.timelineEntryId so repeated
// edits update the same entry instead of creating duplicates.

function currentMinutesOfDay(date = new Date()) {
  return date.getHours() * 60 + date.getMinutes();
}

function dayMinutesToMs(dateKeyStr, minutes) {
  const [y, m, d] = String(dateKeyStr).split("-").map(Number);
  return new Date(y, (m || 1) - 1, d || 1, Math.floor(minutes / 60), minutes % 60, 0, 0).getTime();
}

// Small time-only prompt — used both for "add a start time" (Done flow) and
// "add an end time" (Edit sheet / Event save). Resolves the chosen "HH:MM",
// or null if the user cancels/closes without picking one.
function openTimePromptSheet({ title, initialValue = "" }) {
  return new Promise((resolvePromise) => {
    const overlay = node("div", "overlay");
    let release = () => {};
    const frame = node("div", "frame");
    const sheet = node("div", "sheet");
    sheet.setAttribute("role", "dialog");
    sheet.setAttribute("aria-modal", "true");
    const header = node("div", "sheet-hdr");
    header.append(node("h2", "", title), (() => {
      const b = node("button", "ico", "✕"); b.type = "button"; b.setAttribute("aria-label", "Close"); return b;
    })());
    const closeBtn = header.lastChild;

    const body = node("div", "sheet-body");
    const input = document.createElement("input");
    input.type = "time";
    input.value = initialValue;
    input.style.width = "140px";
    input.setAttribute("aria-label", title);
    body.appendChild(input);

    const foot = node("div", "sheet-foot");
    const cancelBtn = node("button", "btn ghost", "Skip");
    cancelBtn.type = "button";
    const saveBtn = node("button", "btn primary", "Save");
    saveBtn.type = "button";
    foot.append(cancelBtn, saveBtn);

    let settled = false;
    function finish(value) {
      if (settled) return;
      settled = true;
      if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
      release();
      resolvePromise(value);
    }
    closeBtn.addEventListener("click", () => finish(null));
    cancelBtn.addEventListener("click", () => finish(null));
    saveBtn.addEventListener("click", () => finish(timeValueToMinutes(input.value) != null ? input.value : null));
    overlay.addEventListener("click", (e) => { if (e.target === overlay) finish(null); });

    sheet.append(header, body, foot);
    frame.appendChild(sheet);
    overlay.appendChild(frame);
    $("sheet-host").appendChild(overlay);
    release = holdFocus(sheet, () => finish(null));
    input.focus();
  });
}

// Offered whenever a timed Event is saved with no end time yet (plan: "이 외
// 정해진 시간이있는 event는 timeline에 넣을 end time 물어봐주기"). Three ways
// out, matching the two "start but no end" cases plus deferring entirely:
//   'end'   — user picked an end time just now
//   'thin'  — done in under 5 minutes; log without an end time (Timeline
//             already renders a no-end entry as a thin point marker)
//   'later' — undecided; don't push to Timeline yet at all
function openEndTimeChoiceSheet() {
  return new Promise((resolvePromise) => {
    const overlay = node("div", "overlay");
    let release = () => {};
    const frame = node("div", "frame");
    const sheet = node("div", "sheet");
    sheet.setAttribute("role", "dialog");
    sheet.setAttribute("aria-modal", "true");
    const header = node("div", "sheet-hdr");
    header.append(node("h2", "", "Add to Timeline"), (() => {
      const b = node("button", "ico", "✕"); b.type = "button"; b.setAttribute("aria-label", "Close"); return b;
    })());
    const closeBtn = header.lastChild;

    const body = node("div", "sheet-body menu-list");
    body.appendChild(node("p", "hint", "This event has a start time. Add an end time for Timeline?"));

    function close() {
      if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
      release();
    }
    function act(fn) { return () => { close(); fn(); }; }

    body.appendChild(menuItemButton("Set end time…", act(async () => {
      const value = await openTimePromptSheet({ title: "End time" });
      resolvePromise(value != null ? { mode: "end", minutes: timeValueToMinutes(value) } : { mode: "later" });
    })));
    body.appendChild(menuItemButton("Under 5 minutes (no end time)", act(() => resolvePromise({ mode: "thin" }))));
    body.appendChild(menuItemButton("Decide later", act(() => resolvePromise({ mode: "later" }))));

    overlay.addEventListener("click", (e) => { if (e.target === overlay) { close(); resolvePromise({ mode: "later" }); } });
    closeBtn.addEventListener("click", () => { close(); resolvePromise({ mode: "later" }); });

    sheet.append(header, body);
    frame.appendChild(sheet);
    overlay.appendChild(frame);
    $("sheet-host").appendChild(overlay);
    release = holdFocus(sheet, () => { close(); resolvePromise({ mode: "later" }); });
  });
}

// Creates or updates (via task.timelineEntryId) the Timeline entry for this
// Task/Event. `endMinutes` may be null — Timeline already renders that as a
// thin, no-duration marker (timeline-ui.js's recordCard/"Add end time").
// Best-effort: a failure here never blocks the Today-side save that already
// completed, matching the existing Focus handoff's saveEntry(...).catch().
async function pushTimelineEntry(task, startMinutes, endMinutes, dateKeyStr) {
  try {
    const zone = zoneNow();
    const startedAt = isoAt(dayMinutesToMs(dateKeyStr, startMinutes), zone);
    const endedAt = Number.isFinite(endMinutes) ? isoAt(dayMinutesToMs(dateKeyStr, endMinutes), zone) : null;
    let expectedRevision = null;
    let entryId = task.timelineEntryId || undefined;
    if (entryId) {
      const snapshot = await readTimelineSnapshot(["timelineEntries"]);
      const existing = (snapshot.timelineEntries || []).find((r) => r.id === entryId && !r.deletedAt);
      if (existing) expectedRevision = existing.revisionId;
      else entryId = undefined; // stale link (deleted elsewhere) — create fresh
    }
    const saved = await saveEntry(
      { id: entryId, title: clampText(task.title, 140), startedAt, endedAt, timeZone: zone, isRunning: false },
      { expectedRevision, allowFuture: true }
    );
    if (saved.id !== task.timelineEntryId) {
      await store.putTask(normalizeTask({ ...task, timelineEntryId: saved.id }));
    }
    toast("Added to Timeline");
  } catch (err) {
    toast(err?.message || "Couldn't add to Timeline");
  }
}

// 00:00 is the app's existing all-day/"no time set" placeholder everywhere
// else (formatClock, the Today time badge) — a literal midnight entered
// into the new time field is treated the same way here, so it never
// triggers an end-time prompt or a Timeline push on its own.
function hasRealTime(minutes) {
  return Number.isFinite(minutes) && minutes !== 0;
}

// Called after saving the Edit sheet for a non-Note row. A Task's time is
// "필요시" (opt-in) — it's only sent to Timeline once the user has filled in
// both Start and End themselves; no prompt is forced on a Task. An Event
// with a real (non-all-day) time always gets the end-time prompt.
async function maybeSyncTimelineOnSave(task, startMinutes, endMinutes) {
  if (!hasRealTime(startMinutes)) return; // all-day / no time set — never pushed
  const dateKeyStr = task.scheduledFor || task.todayDate || todayKey();
  if (taskType(task) === "event") {
    let finalEnd = endMinutes;
    if (finalEnd == null) {
      const choice = await openEndTimeChoiceSheet();
      if (choice.mode === "later") return;
      finalEnd = choice.mode === "end" ? choice.minutes : null;
    }
    await pushTimelineEntry(task, startMinutes, finalEnd, dateKeyStr);
  } else if (taskType(task) === "task") {
    if (endMinutes == null) return; // opt-in — only push once both times are given
    await pushTimelineEntry(task, startMinutes, endMinutes, dateKeyStr);
  }
}

// Called right after a plain Task is checked off (plan: "done → timeline
// 입력 여부 물어보기"). The moment Done was clicked becomes the end time; a
// missing start time is offered as its own follow-up question rather than
// assumed, so "now for both" stays a deliberate choice, not a guess.
async function maybeLogTaskToTimeline(task) {
  const logIt = await confirmDialog({
    title: "Log to Timeline?",
    message: `Add "${task.title}" to today's Timeline?`,
    confirmLabel: "Log to Timeline",
    cancelLabel: "Skip",
  });
  if (!logIt) return;
  const nowMinutes = currentMinutesOfDay();
  let startMinutes = task.scheduledAtMinutes;
  // Done before the planned start: the plan is not when it began.
  const early = hasRealTime(startMinutes) && startMinutes > nowMinutes;
  if (early || !hasRealTime(startMinutes)) {
    const addStart = await confirmDialog({
      title: "Add a start time?",
      message: early ? "This task was planned to start later than now." : "No start time was set for this task.",
      confirmLabel: "Add start time",
      cancelLabel: "Use now for both",
    });
    if (addStart) {
      const value = await openTimePromptSheet({ title: "Start time", initialValue: minutesToTimeValue(nowMinutes) });
      startMinutes = value != null ? Math.min(timeValueToMinutes(value), nowMinutes) : nowMinutes;
    } else {
      startMinutes = nowMinutes;
    }
  }
  await pushTimelineEntry(task, startMinutes, nowMinutes, task.doneDate || todayKey());
}

// Note has no checkbox (plan §1.3/§3-6) — a plain dash marker instead, kept
// even after archiving to Done. Event always shows a time badge in place of
// the checkbox: its scheduledAtMinutes when set, otherwise 00:00 as the
// all-day placeholder (e.g. a birthday with no set time).
function taskRow(task, { context, tierList = [] }) {
  const wrap = node("div");
  const kind = taskType(task);
  const row = node("div", "task-row" + (task.status === "done" ? " done" : "") + (kind === "task" && task.soon ? " soon" : "") + ` type-${kind}`);

  if (kind === "note") {
    row.appendChild(node("span", "kind-mark", "—"));
  } else if (kind === "event") {
    const badge = node("span", "kind-mark time-badge", formatClock(task.scheduledAtMinutes));
    badge.setAttribute("aria-label", `Scheduled ${formatClock(task.scheduledAtMinutes)}`);
    row.appendChild(badge);
  } else {
    const check = node("button", "check");
    check.type = "button";
    check.setAttribute("aria-label", task.status === "done" ? `Mark not done: ${task.title}` : `Mark done: ${task.title}`);
    check.appendChild(node("span", "dot"));
    check.addEventListener("click", () => completeTask(task));
    row.appendChild(check);
  }

  const main = node("div", "main");
  // Line 1 holds "Soon" (if any) and the title side by side, so the badge
  // always sits inline right before the content on the same line, wrapping
  // together only when the title itself runs long — not stacked below it.
  const line1 = node("div", "main-line1");
  if (context === "today" && kind === "task" && task.soon) {
    const soonBadge = node("span", "soon-badge", "Soon");
    soonBadge.setAttribute("aria-label", "Marked as soon — not required today, but kept visible as a reminder");
    line1.appendChild(soonBadge);
  }
  const titleEl = node("div", "title", task.title);
  // Someday Note cards clamp to 4 lines (plan §3-4); tapping toggles the
  // .expanded class. textContent only — no innerHTML.
  if (context === "someday" && kind === "note") {
    titleEl.classList.add("note-clamp");
    titleEl.setAttribute("role", "button");
    titleEl.setAttribute("tabindex", "0");
    titleEl.setAttribute("aria-label", "Expand note");
    const toggle = () => titleEl.classList.toggle("expanded");
    titleEl.addEventListener("click", toggle);
    titleEl.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(); } });
  }
  line1.appendChild(titleEl);
  main.appendChild(line1);
  const progress = subtaskProgress(task);
  if (progress.total) main.appendChild(node("div", "sub-progress", `${progress.done}/${progress.total} subtasks`));
  row.appendChild(main);

  const actions = node("div", "actions");
  actions.appendChild(actionButton("More actions", "⋯", () => openRowMenu(task, { context, tierList })));
  row.appendChild(actions);

  wrap.appendChild(row);

  if (progress.total) {
    const list = node("div", "subtasks");
    task.subtasks.forEach((s) => list.appendChild(subtaskRow(task, s)));
    wrap.appendChild(list);
  }
  return wrap;
}

// ---------- Someday filter chips (plan §3-4) ----------

const SOMEDAY_FILTERS = [["all", "All"], ["task", "☐ Tasks"], ["note", "— Notes"]];

function renderSomedayFilterChips() {
  const host = $("someday-filter-chips");
  host.replaceChildren();
  SOMEDAY_FILTERS.forEach(([value, label]) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "chip";
    b.textContent = label;
    b.setAttribute("aria-pressed", String((state.settings.somedayFilter || "all") === value));
    b.addEventListener("click", async () => {
      state.settings = store.setSettings({ somedayFilter: value });
      render();
    });
    host.appendChild(b);
  });
}

// ---------- render ----------

function render() {
  applyFont();
  const key = todayKey();

  const slots = todaySlotTasks(state.tasks, key);
  $("today-count").textContent = `${slots.length}`;
  const slotsHost = $("today-slots");
  slotsHost.replaceChildren();
  if (!slots.length) {
    slotsHost.appendChild(node("div", "slot empty", "Nothing in Today — add a task or move one from Someday"));
  } else {
    // 3-tier sort (plan §3-2): Event -> Task -> Note. The tiers order the
    // list but are not separated by any divider. Move up/down only reorders
    // within the tierList the row belongs to.
    const tiered = sortTodayTiers(slots);
    tiered.forEach(({ task, tier }) => {
      const tierList = tiered.filter((r) => r.tier === tier).map((r) => r.task);
      const box = node("div", "slot");
      box.appendChild(taskRow(task, { context: "today", tierList }));
      slotsHost.appendChild(box);
    });
  }

  const candidates = todayCandidates(state.tasks, key);
  $("section-candidates").hidden = candidates.length === 0;
  $("candidates-count").textContent = `(${candidates.length})`;
  const candHost = $("candidates-list");
  candHost.replaceChildren();
  candidates.forEach((task) => {
    const row = node("div", "candidate-row");
    row.appendChild(node("div", "title", task.title));
    const actions = node("div", "candidate-actions");
    const skipBtn = node("button", "ghost", "Keep in Someday");
    skipBtn.type = "button";
    skipBtn.setAttribute("aria-label", `Keep in Someday: ${task.title}`);
    skipBtn.addEventListener("click", () => skipCandidate(task));
    const btn = node("button", "", "Add to Today");
    btn.type = "button";
    btn.addEventListener("click", () => promoteTask(task));
    actions.append(skipBtn, btn);
    row.appendChild(actions);
    candHost.appendChild(row);
  });

  renderSomedayFilterChips();
  // Someday sorts by `order` ascending — input order — replacing the old
  // scheduledFor/title sort (plan §3-4). Filter chip narrows by kind.
  const someday = somedayFiltered(state.tasks, state.settings.somedayFilter);
  $("someday-count").textContent = `(${someday.length})`;
  const somedayHost = $("someday-list");
  somedayHost.replaceChildren();
  if (!someday.length) somedayHost.appendChild(node("p", "empty-hint", "Nothing in Someday."));
  someday.forEach((task) => {
    const kind = taskType(task);
    const box = node("div", "someday-row" + (kind === "note" ? " type-note" : ""));
    box.appendChild(taskRow(task, { context: "someday", tierList: someday }));
    somedayHost.appendChild(box);
  });

  // Show only today’s completions, while keeping older records locally for
  // backups and journal backfill even when journal sync is off or offline.
  const doneToday = todayDoneTasks(state.tasks, key);
  $("done-count").textContent = `(${doneToday.length})`;
  const doneHost = $("done-list");
  doneHost.replaceChildren();
  if (!doneToday.length) {
    doneHost.appendChild(node("p", "empty-hint", "Nothing done yet."));
  } else {
    doneToday.forEach((task) => doneHost.appendChild(taskRow(task, { context: "done" })));
  }
  doneHost.appendChild(node("p", "empty-hint done-note", "Older Done items stay in your backups. Journaled items are also in Daybook."));
}

// ---------- add bar ----------

const ADD_KINDS = [["task", "☐ Task"], ["note", "— Note"], ["event", "⏱ Event"]];
let composingAdd = false;
let composingNote = false;

function currentAddKind() {
  const kind = state.settings.lastAddKind;
  return ADD_KINDS.some(([k]) => k === kind) ? kind : "task";
}

function applyAddKindUI() {
  const input = $("add-input");
  const textarea = $("add-textarea");
  const isNote = currentAddKind() === "note";
  // Note grows the input into a ~3-line textarea that preserves newlines
  // (plan §3-1); Task/Event keep the single-line input, whose kind is still
  // resolved by the NL parser at submit time (a parsed time -> Event).
  input.hidden = isNote;
  textarea.hidden = !isNote;
  $("add-kind-chips").querySelectorAll(".chip").forEach((b) => {
    b.setAttribute("aria-pressed", String(b.dataset.kind === currentAddKind()));
  });
}

function wireAddKindChips() {
  const host = $("add-kind-chips");
  host.replaceChildren();
  ADD_KINDS.forEach(([kind, label]) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "chip";
    b.dataset.kind = kind;
    b.textContent = label;
    b.addEventListener("click", () => {
      state.settings = store.setSettings({ lastAddKind: kind });
      applyAddKindUI();
      (kind === "note" ? $("add-textarea") : $("add-input")).focus();
    });
    host.appendChild(b);
  });
  applyAddKindUI();
}

function wireAddBar() {
  const input = $("add-input");
  const textarea = $("add-textarea");
  const submit = $("add-submit");
  input.addEventListener("compositionstart", () => { composingAdd = true; });
  input.addEventListener("compositionend", () => { composingAdd = false; });
  // Same Korean IME composition guard as the existing input, replicated on
  // the new Note textarea so Enter during composition never submits early.
  textarea.addEventListener("compositionstart", () => { composingNote = true; });
  textarea.addEventListener("compositionend", () => { composingNote = false; });

  let adding = false;
  async function submitAdd() {
    const kind = currentAddKind();
    const isNote = kind === "note";
    if (adding || (isNote ? composingNote : composingAdd)) return;
    const field = isNote ? textarea : input;
    const raw = field.value;
    if (!raw.trim()) return;
    adding = true;
    submit.disabled = true;
    try {
      const parsed = isNote ? null : parseNaturalLanguage(raw, { now: new Date() });
      // Kind is whatever chip the user picked — never silently flipped to
      // "event" just because the typed text happened to include a time.
      // A Task with a start time is still a Task (no time badge in Today);
      // only the Event chip produces an Event.
      const type = isNote ? "note" : kind;
      const task = normalizeTask({
        title: isNote ? raw : parsed.title,
        type,
        status: "someday",
        order: nextOrder(state.tasks, "someday"),
        scheduledFor: parsed?.scheduledFor,
        scheduledAtMinutes: parsed?.scheduledAtMinutes,
      });
      await store.putTask(task);
      if (intakePending) clearIntakeAddress();
      // A slow save must not erase text typed for the next item.
      if (field.value === raw) field.value = "";
      await refresh();
      toast(parsed?.scheduledFor ? `Added to Someday · ${parsed.scheduledFor}` : "Added to Someday");
    } catch (err) {
      toast(err?.message || `Couldn't add that ${isNote ? "note" : "task"}`);
    } finally {
      adding = false;
      submit.disabled = false;
    }
  }

  submit.addEventListener("click", submitAdd);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !composingAdd && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); submitAdd(); }
  });
  // Enter inserts a newline in the Note textarea (multi-line input) — only
  // the ＋ button submits a note, unlike the single-line Task/Event input.
  wireAddKindChips();
}

// ---------- URL intake (?add= / ?start=) — used by Focus's handoffs ----------

// The address is the only other copy of the text until it is saved.
let intakePending = false;
function clearIntakeAddress() {
  intakePending = false;
  try { history.replaceState({}, "", location.pathname); } catch { /* ignore */ }
}

// Saving failed (storage full or blocked): put the text where it can be seen,
// copied and sent again. The address stays, so a reload tries again too.
function keepIntakeText(text, error) {
  const long = text.length > LIMITS.title || text.includes("\n");
  state.settings = { ...state.settings, lastAddKind: long ? "note" : "task" };
  applyAddKindUI();
  const field = long ? $("add-textarea") : $("add-input");
  field.value = text;
  toast(`Not saved — ${error?.message || "storage is unavailable"}. The text is in the box below.`, { duration: 15000 });
}

async function handleUrlIntake() {
  let params, intake;
  try {
    params = new URLSearchParams(location.search);
    // A bare "#" at the very end leaves location.hash empty but is still text.
    intake = readAddIntake(location.search, location.hash || (location.href.endsWith("#") ? "#" : ""));
  } catch { return; }

  // Focus hands off a session that just started, before it knows the end
  // time — this starts a Current activity entry the same way Today's own
  // Start button does, so an end time can be added manually whenever.
  const start = params.get("start");
  if (!intake && params.get("from") === "focus" && start?.trim()) {
    const zone = zoneNow();
    const startedAtMs = Date.parse(params.get("startedAt") || "");
    clearIntakeAddress();
    try {
      await saveEntry({ title: clampText(start, 140), startedAt: isoAt(Number.isFinite(startedAtMs) ? startedAtMs : Date.now(), zone), endedAt: null, timeZone: zone, isRunning: true }, { switchCurrent: true });
      await refresh();
      toast("Added to Today's timeline — add an end time when you finish.");
    } catch { toast("Could not start a timeline entry."); }
    return;
  }

  if (!intake || !intake.text.trim()) {
    if (location.search) clearIntakeAddress();
    return;
  }
  const { text, from, startedAt, endedAt } = intake;
  const fromFocus = from === "focus" && Number.isFinite(startedAt) && Number.isFinite(endedAt);
  intakePending = true;
  let message;
  try {
    if (fromFocus) {
      // Focus hands off a finished session, not a new someday item — it already
      // knows its own start/end, so this creates a completed Done task plus a
      // matching Timeline entry instead of running the NL date parser on it.
      await store.putTask(normalizeTask({
        title: text, type: "task", status: "done", order: nextOrder(state.tasks, "done"),
        doneAt: new Date(endedAt).toISOString(), doneDate: dateKey(new Date(endedAt)), source: "focus",
      }));
      message = "Logged from Focus";
    } else {
      // Longer than a Task title: a Note keeps it whole.
      const isNote = text.trim().length > LIMITS.title;
      const parsed = isNote ? { title: text } : parseNaturalLanguage(text, { now: new Date() });
      const source = from === "tide" ? "tide" : from === "clip" ? "clip" : "manual";
      await store.putTask(normalizeTask({
        title: parsed.title, type: isNote ? "note" : Number.isFinite(parsed.scheduledAtMinutes) ? "event" : "task",
        status: "someday", order: nextOrder(state.tasks, "someday"),
        scheduledFor: parsed.scheduledFor, scheduledAtMinutes: parsed.scheduledAtMinutes, source,
      }));
      message = `Added to Someday from ${source === "tide" ? "Tide" : source === "clip" ? "Clip" : "link"}`;
      if (isNote) message += text.trim().length > LIMITS.note ? ` as a note, cut at ${LIMITS.note} characters` : " as a note";
    }
  } catch (error) {
    keepIntakeText(text.trim(), error);
    return;
  }
  clearIntakeAddress();
  // Best-effort: the Done task above is already saved.
  if (fromFocus) await logFocusSession({ title: text, startedAt, endedAt }).catch(() => {});
  await refresh().catch(() => {});
  toast(message);
}

// ---------- boot ----------

async function boot() {
  state.settings = store.getSettings();
  applyFont();
  // Local changes start queueing (tombstones/pushes) immediately, even while
  // sync is off — turning it on later should not treat everything since
  // install as new. Matches loom's boot order.
  syncRunner.attach();
  journal.attachJournal();
  await recoverRestore().catch((error) => {
    // A blocked v1->v2 upgrade rejects here too; boot().catch shows the right message for that.
    if (!/reload|other .*tab/i.test(String(error?.message || ''))) toast('Task-history recovery is pending. Retry in Settings.');
  });
  await refresh();
  const timeline = await initTimeline({ onTasksVisible: () => refresh().catch(error => toast(error.message)) });
  wireAddBar();
  handleUrlIntake();
  $("open-settings").addEventListener("click", () => {
    openSettingsSheet({ onChanged: (settings) => { state.settings = settings; applyFont(); applyAddKindUI(); timeline.refresh(); refresh().catch(() => toast("Couldn’t refresh tasks. Please reopen Today.")); } });
  });

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw.js").catch(() => { /* offline install still works via cache-on-fetch */ });
  }

  // Runs only when sync is enabled and a token and context exist. Failures
  // are silent: the app is fully usable offline and the queue keeps changes.
  syncRunner.runSync().then((result) => {
    if (result?.pulled) refresh();
  }).catch(() => { /* local storage is always the source of truth */ });
}

let wakeSyncAt = 0;
function wakeSync() {
  if (document.hidden || Date.now() - wakeSyncAt < 10000) return;
  wakeSyncAt = Date.now(); syncRunner.runSync().then(() => refresh()).catch(() => {});
}
window.addEventListener('online', wakeSync);
document.addEventListener('visibilitychange', wakeSync);
boot().catch(error => {
  toast(error.message || 'Could not open saved data. Close other Today tabs and reload.', { duration: 30000 });
  const retry = document.createElement('button'); retry.className = 'btn'; retry.textContent = 'Reload Today'; retry.onclick = () => location.reload();
  document.getElementById('body-scroll')?.prepend(retry);
});
