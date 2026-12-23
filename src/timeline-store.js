import { isoAt, dateInZone, zoneNow } from './timeline-time.js';
import { openDB } from './store.js';
import { newId, reviseEntry, mergeEntries, validateCollection, validateEntry } from './timeline-model.js';
export const TIMELINE_STORES = ['timelineEntries', 'timelineConflicts', 'timelineMeta'];
const listeners = new Set();
let channel;
export function onTimelineChange(fn) {
  listeners.add(fn);
  if (!channel && typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined') {
    channel = new BroadcastChannel('today-timeline');
    channel.onmessage = () => notifyTimeline('remote', false);
  }
  return () => listeners.delete(fn);
}
export function notifyTimeline(origin = 'local', broadcast = true) {
  for (const fn of listeners) { try { fn(origin); } catch { /* UI cannot undo a committed write */ } }
  if (broadcast) channel?.postMessage({ changed: true });
}
export async function readSnapshot(names = TIMELINE_STORES) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(names, 'readonly'), result = {};
    tx.oncomplete = () => resolve(result);
    tx.onabort = tx.onerror = () => reject(tx.error || new Error('Could not read saved records.'));
    for (const name of names) {
      const req = tx.objectStore(name).getAll(); req.onsuccess = () => { result[name] = req.result; };
    }
  });
}
// Transform is synchronous and executes inside the transaction, after all reads.
// Never await network or a second transaction inside this boundary.
export async function atomicData(names, transform) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(names, 'readwrite'), snapshot = {};
    let left = names.length, result, failed;
    tx.oncomplete = () => resolve(result);
    tx.onabort = tx.onerror = () => reject(failed || tx.error || new Error('Save was cancelled. Your input is kept.'));
    for (const name of names) {
      const req = tx.objectStore(name).getAll();
      req.onsuccess = () => {
        snapshot[name] = req.result;
        if (--left) return;
        try {
          const output = transform(snapshot);
          result = output.value;
          for (const [storeName, rows] of Object.entries(output.writes || {})) {
            const store = tx.objectStore(storeName); store.clear();
            for (const row of rows) store.put(storeName === 'timelineEntries' ? { ...row, runningKey: !row.deletedAt && row.isRunning ? 1 : 0 } : row);
          }
        } catch (error) { failed = error; tx.abort(); }
      };
    }
  });
}
// Derived index keys do not enter backups/sync, keeping revision payloads canonical.
export const cleanEntry = ({ runningKey: _key, ...entry }) => entry;
export function dirtyMeta(meta, buckets) {
  const result = new Map(meta.map(r => [r.key, r]));
  for (const bucket of new Set(buckets)) result.set(`dirty:${bucket}`, { key: `dirty:${bucket}`, value: newId() });
  return [...result.values()];
}
export async function readDay(date) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['timelineEntries', 'timelineConflicts'], 'readonly');
    const store = tx.objectStore('timelineEntries'), found = new Map();
    let conflicts = [];
    const add = req => { req.onsuccess = () => req.result.forEach(r => { if (!r.deletedAt) found.set(r.id, cleanEntry(r)); }); };
    add(store.index('startDate').getAll(date));
    add(store.index('endDate').getAll(IDBKeyRange.lowerBound(date)));
    add(store.index('runningKey').getAll(1));
    const req = tx.objectStore('timelineConflicts').getAll(); req.onsuccess = () => { conflicts = req.result; };
    tx.oncomplete = () => resolve({ entries: [...found.values()].filter(r => r.startDate === date || r.isRunning || (r.startDate < date && r.endedAt.slice(0, 19) > `${date}T00:00:00`)), conflicts });
    tx.onabort = tx.onerror = () => reject(tx.error || new Error('Could not load timeline.'));
  });
}
export async function saveEntry(draft, { expectedRevision = null, switchCurrent = false, resolve = false, now = Date.now(), allowFuture = false } = {}) {
  const result = await atomicData(TIMELINE_STORES, snapshot => {
    const entries = snapshot.timelineEntries.map(cleanEntry);
    const previous = entries.find(r => r.id === draft.id) || null;
    if ((previous?.revisionId || null) !== expectedRevision) throw new Error('This record changed in another tab or device. Close and reopen it before saving; your input is still here.');
    const alternatives = snapshot.timelineConflicts.filter(r => r.id === draft.id);
    const next = reviseEntry(draft, previous, { now, known: resolve ? alternatives : [], allowFuture });
    const others = entries.filter(r => r.id !== next.id && r.isRunning && !r.deletedAt);
    if (next.isRunning && others.length && !switchCurrent) {
      const error = new Error('Another activity is current.'); error.running = others; throw error;
    }
    const changed = new Map([[next.id, next]]);
    if (next.isRunning && switchCurrent) for (const r of others) {
      changed.set(r.id, reviseEntry({ ...r, endedAt: isoAt(Date.parse(next.startedAt), r.timeZone), timeZone: r.timeZone }, r, { now }));
    }
    // Convert a switch instant to each previous activity's own zone.
    const output = entries.map(r => changed.get(r.id) || r);
    if (!previous) output.push(next);
    return { writes: { timelineEntries: output,
      timelineConflicts: resolve ? snapshot.timelineConflicts.filter(r => r.id !== next.id) : snapshot.timelineConflicts,
      timelineMeta: dirtyMeta(snapshot.timelineMeta, [...changed.values()].map(r => r.bucket)),
    }, value: next };
  });
  notifyTimeline(); return result;
}
// The same finished Focus session can reach Today by its "Send to Today" link and
// by the automatic import, on several devices. Same title, same end minute and a
// start no later than the session's (a Current entry may begin before the timer
// did) means it is already here. A deleted match counts: it was removed on purpose.
const isSession = (row, { title, start, end }) => !row.isRunning && row.endedAt && row.title === title
  && Date.parse(row.endedAt) === end && Date.parse(row.startedAt) <= start;
const safeId = value => (/^[a-zA-Z0-9:_-]{1,128}$/.test(value) ? value : newId());
export async function logFocusSession({ eventId = '', title, startedAt, endedAt, zone = zoneNow() }) {
  const name = String(title || 'Focus session').replace(/\s+/g, ' ').trim().slice(0, 140);
  const start = Date.parse(isoAt(startedAt, zone)), end = Date.parse(isoAt(endedAt, zone));
  const result = await atomicData(TIMELINE_STORES, snapshot => {
    const entries = snapshot.timelineEntries.map(cleanEntry);
    if (entries.some(r => isSession(r, { title: name, start, end }) || (eventId && r.id === `focus:${eventId}`))) return { value: null };
    const running = entries.find(r => r.isRunning && !r.deletedAt && r.title === name && Date.parse(r.startedAt) <= end);
    // Everything about an imported entry is derived from the event, so two devices
    // that import it at the same moment write the same record, not two.
    const at = new Date(endedAt).toISOString();
    let next;
    if (running) {
      next = reviseEntry({ ...running, endedAt: isoAt(endedAt, running.timeZone), isRunning: false }, running, eventId ? { now: endedAt } : {});
      if (eventId) next.revisionId = safeId(`${eventId}:${running.revisionId}`);
    } else {
      next = reviseEntry({ title: name, startedAt: isoAt(startedAt, zone), endedAt: isoAt(endedAt, zone), timeZone: zone, isRunning: false });
      if (eventId && safeId(`focus:${eventId}`) === `focus:${eventId}`) Object.assign(next, {
        id: `focus:${eventId}`, createdAt: at, updatedAt: at, bucket: dateInZone(endedAt, 'UTC').slice(0, 7),
        revisionId: safeId(`${eventId}:${zone.replace(/[^a-zA-Z0-9-]/g, '_')}`),
      });
    }
    validateEntry(next);
    return { writes: { timelineEntries: [...entries.filter(r => r.id !== next.id), next],
      timelineMeta: dirtyMeta(snapshot.timelineMeta, [next.bucket]) }, value: next };
  });
  if (result) notifyTimeline();
  return result;
}
// A link handled on one device and an import on another still give two entries.
// Remove the untouched imported one, again with a record every device derives alike.
export async function collapseFocusDuplicates() {
  const removed = await atomicData(TIMELINE_STORES, snapshot => {
    const entries = snapshot.timelineEntries.map(cleanEntry), changed = new Map();
    for (const row of entries) {
      if (row.deletedAt || row.baseRevisionId || !row.id.startsWith('focus:') || !row.endedAt) continue;
      if (snapshot.timelineConflicts.some(r => r.id === row.id)) continue;
      const session = { title: row.title, start: Date.parse(row.startedAt), end: Date.parse(row.endedAt) };
      if (!entries.some(r => r.id !== row.id && !r.id.startsWith('focus:') && !r.deletedAt && isSession(r, session))) continue;
      const at = new Date(Date.parse(row.updatedAt) + 1).toISOString();
      changed.set(row.id, { ...row, deletedAt: at, updatedAt: at, baseRevisionId: row.revisionId,
        revisionId: safeId(`dup:${row.revisionId}`), supersedes: [row.revisionId] });
    }
    if (!changed.size) return { value: 0 };
    return { writes: { timelineEntries: entries.map(r => changed.get(r.id) || r),
      timelineMeta: dirtyMeta(snapshot.timelineMeta, [...changed.values()].map(r => r.bucket)) }, value: changed.size };
  });
  if (removed) notifyTimeline();
  return removed;
}
export async function mergeRemote(rows, conflicts = []) {
  validateCollection(rows); validateCollection(conflicts, { uniqueIds: false });
  await atomicData(TIMELINE_STORES, snapshot => {
    const merged = mergeEntries(snapshot.timelineEntries.map(cleanEntry), snapshot.timelineConflicts, rows, conflicts);
    return { writes: { timelineEntries: merged.entries, timelineConflicts: merged.conflicts } };
  });
  notifyTimeline('remote');
}
export async function acknowledgeBucket(bucket, sentToken, paths = []) {
  await atomicData(['timelineMeta'], snapshot => {
    const meta = new Map(snapshot.timelineMeta.map(r => [r.key, r]));
    if (meta.get(`dirty:${bucket}`)?.value === sentToken) meta.delete(`dirty:${bucket}`);
    for (const { path, sha } of paths) meta.set(`sha:${path}`, { key: `sha:${path}`, value: sha });
    return { writes: { timelineMeta: [...meta.values()] } };
  });
}
export async function setMeta(row) {
  await atomicData(['timelineMeta'], s => ({ writes: { timelineMeta: [...s.timelineMeta.filter(r => r.key !== row.key), row] } }));
}
