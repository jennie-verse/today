// store.js — IndexedDB CRUD for tasks, localStorage settings, persist() request.
// No DOM rendering here.

import { DEFAULT_SETTINGS } from "./model.js";

const DB_NAME = "today-db";
const DB_VERSION = 2;
const SETTINGS_KEY = "today.settings.v1";

let dbPromise = null;
let dbFailed = false;

export function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    let request;
    let blocked = false;
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (err) {
      dbFailed = true;
      reject(err);
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("tasks")) {
        const store = db.createObjectStore("tasks", { keyPath: "id" });
        store.createIndex("status", "status", { unique: false });
      }
      if (!db.objectStoreNames.contains("timelineEntries")) {
        const entries = db.createObjectStore("timelineEntries", { keyPath: "id" });
        for (const key of ["startDate", "endDate", "bucket", "runningKey"]) entries.createIndex(key, key);
      }
      if (!db.objectStoreNames.contains("timelineMeta")) db.createObjectStore("timelineMeta", { keyPath: "key" });
      if (!db.objectStoreNames.contains("timelineConflicts")) {
        const conflicts = db.createObjectStore("timelineConflicts", { keyPath: "revisionId" });
        conflicts.createIndex("entryId", "id");
      }
    };
    request.onblocked = () => {
      blocked = true;
      reject(new Error("Close other Today tabs, then reload to finish the update. Your data is kept."));
    };
    request.onsuccess = () => {
      if (blocked) { request.result.close(); return; }
      dbFailed = false;
      const db = request.result;
      db.onversionchange = () => { db.close(); dbPromise = null; };
      db.onclose = () => { dbPromise = null; };
      resolve(db);
    };
    request.onerror = () => {
      dbFailed = true;
      reject(request.error || new Error("Failed to open IndexedDB"));
    };
  }).catch(error => { dbPromise = null; throw error; });
  return dbPromise;
}

export function isDbFailed() {
  return dbFailed;
}

function tx(db, storeName, mode) {
  return db.transaction(storeName, mode).objectStore(storeName);
}

function reqToPromise(req) {
  return new Promise((resolve, reject) => {
    if (req.transaction?.mode === "readwrite") {
      const transaction = req.transaction;
      transaction.oncomplete = () => resolve(req.result);
      transaction.onabort = () => reject(transaction.error || new Error("Task save was cancelled"));
      transaction.onerror = () => reject(transaction.error || new Error("Couldn't save tasks"));
    } else {
      req.onsuccess = () => resolve(req.result);
    }
    req.onerror = () => reject(req.error);
  });
}

// ---------- change hooks (journal.js and sync-runner.js listen here) ----------
// A local mutation notifies both hooks. Rows that arrive from sync go through
// mergeRemoteTasks(), which notifies neither, so an incoming change does not
// re-queue a Journal record or re-trigger tombstone bookkeeping. This is decided
// per write (never by a global flag): an edit the user makes while a pull is
// running must still be recorded.

let journalTaskChangeHook = null;
let syncTaskChangeHook = null;

export function setJournalTaskChangeHook(fn) {
  journalTaskChangeHook = typeof fn === "function" ? fn : null;
}
export function setSyncTaskChangeHook(fn) {
  syncTaskChangeHook = typeof fn === "function" ? fn : null;
}

// journal: false skips only the Journal hook. Used when a mutation's Journal
// record is written by hand instead of by the generic next/previous-status
// inference — e.g. finalizing an Event/Note whose day ended still unmarked: the
// Journal record it leaves behind is its last-known state, not a deletion.
export function notifyTaskChange(next, previous, { journal = true, deletedAt } = {}) {
  if (syncTaskChangeHook) { try { syncTaskChangeHook(next, previous, { deletedAt }); } catch { /* sync never blocks a local save */ } }
  if (journal && journalTaskChangeHook) { try { journalTaskChangeHook(next, previous); } catch { /* journal-only, must not break saves */ } }
}

// ---------- tasks ----------

export async function getAllTasks() {
  const db = await openDB();
  return (await reqToPromise(tx(db, "tasks", "readonly").getAll())) || [];
}

export async function getTaskById(id) {
  const db = await openDB();
  return reqToPromise(tx(db, "tasks", "readonly").get(id));
}

export async function putTask(task) {
  const db = await openDB();
  const previous = await getTaskById(task.id);
  await reqToPromise(tx(db, "tasks", "readwrite").put(task));
  notifyTaskChange(task, previous || null);
  return task;
}

function stamp(item) {
  return String(item?.updatedAt || "");
}

// Replaces (or, when `next` is null, deletes) a row only if it is still the
// version the caller looked at. Returns false when it changed in the meantime.
export async function replaceTaskIfUnchanged(seen, next, options = {}) {
  const db = await openDB();
  const changed = await new Promise((resolve, reject) => {
    const transaction = db.transaction("tasks", "readwrite");
    const taskStore = transaction.objectStore("tasks");
    let written = false;
    transaction.oncomplete = () => resolve(written);
    transaction.onerror = () => reject(transaction.error || new Error("Couldn't save tasks"));
    transaction.onabort = () => reject(transaction.error || new Error("Task save was cancelled"));
    const request = taskStore.get(seen.id);
    request.onsuccess = () => {
      if (!request.result || stamp(request.result) !== stamp(seen)) return;
      if (next) taskStore.put(next); else taskStore.delete(seen.id);
      written = true;
    };
  });
  if (changed) notifyTaskChange(next, seen, options);
  return changed;
}

// Applies one sync pull in a single transaction: every row is compared with
// what is stored at that moment, so an edit or delete made while the network
// was busy is never overwritten. `readTombstones` is called inside the
// transaction to see the newest local deletions too.
export async function mergeRemoteTasks(tasks, readTombstones) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction("tasks", "readwrite");
    const taskStore = transaction.objectStore("tasks");
    let changed = 0;
    transaction.oncomplete = () => resolve(changed);
    transaction.onerror = () => reject(transaction.error || new Error("Couldn't save tasks"));
    transaction.onabort = () => reject(transaction.error || new Error("Task save was cancelled"));
    const request = taskStore.getAll();
    request.onsuccess = () => {
      const current = new Map((request.result || []).map((task) => [task.id, task]));
      const deleted = new Map(readTombstones().map((item) => [item.id, String(item.deletedAt)]));
      for (const [id, deletedAt] of deleted) {
        if (!current.has(id) || deletedAt < stamp(current.get(id))) continue;
        taskStore.delete(id);
        current.delete(id);
        changed += 1;
      }
      for (const task of tasks) {
        if (deleted.has(task.id) && deleted.get(task.id) >= stamp(task)) continue;
        if (current.has(task.id) && stamp(task) <= stamp(current.get(task.id))) continue;
        taskStore.put(task);
        changed += 1;
      }
    };
  });
}

// Used by reconciliation (bulk status change) and backup restore — skips the
// per-item change hook since these are bulk/background writes, matching
// loom's bulkPutBlocks (journalOnly bulk path).
// Resolve only after the whole transaction commits. In particular, a bad
// imported row must never leave an earlier clear/put partially applied.
export async function bulkPutTasks(tasks, { replace = false, notify = false, journal = true } = {}) {
  const db = await openDB();
  let previous = [];
  await new Promise((resolve, reject) => {
    const transaction = db.transaction("tasks", "readwrite");
    const taskStore = transaction.objectStore("tasks");
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error || new Error("Couldn't save tasks"));
    transaction.onabort = () => reject(transaction.error || new Error("Task save was cancelled"));
    try {
      if (notify) {
        const request = taskStore.getAll();
        request.onsuccess = () => { previous = request.result || []; };
      }
      if (replace) taskStore.clear();
      for (const task of tasks) taskStore.put(task);
    } catch (error) {
      transaction.abort();
      reject(error);
    }
  });
  if (notify) {
    const byId = new Map(previous.map((task) => [task.id, task]));
    const incomingIds = new Set(tasks.map((task) => task.id));
    if (replace) {
      for (const task of previous) if (!incomingIds.has(task.id)) notifyTaskChange(null, task, { journal });
    }
    for (const task of tasks) notifyTaskChange(task, byId.get(task.id) || null, { journal });
  }
  return tasks;
}

export async function deleteTaskById(id) {
  const db = await openDB();
  const previous = await getTaskById(id);
  await reqToPromise(tx(db, "tasks", "readwrite").delete(id));
  if (previous) notifyTaskChange(null, previous);
  return previous || null;
}

export async function clearAllTasks() {
  const db = await openDB();
  const all = await getAllTasks();
  await reqToPromise(tx(db, "tasks", "readwrite").clear());
  for (const task of all) notifyTaskChange(null, task);
}

// ---------- settings (localStorage) ----------

export function getSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function setSettings(partial) {
  const merged = { ...getSettings(), ...partial };
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(merged)); } catch { /* best effort */ }
  return merged;
}

export function resetSettings() {
  try { localStorage.removeItem(SETTINGS_KEY); } catch { /* best effort */ }
  return { ...DEFAULT_SETTINGS };
}
