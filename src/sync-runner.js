/* sync-runner.js — 언제 동기화를 돌릴지, 무엇을 올릴지 정하는 곳.
   실제 GitHub 통신은 sync.js가 합니다. loom의 sync-runner.js와 같은 순서입니다.

   순서를 어기면 데이터가 사라집니다(2026-08-09 focus에서 실제로 겪은 사고).

     1. 받아오기 (pullData)
     2. 합치기  — 로컬에 없거나 오래된 것만 넣습니다. **지우지 않습니다.**
     3. 올리기  — 올릴 목록은 **저장소에서 새로 읽습니다.** 화면 상태를 쓰지 않습니다.

   올리기가 받아오기보다 먼저 돌면, 아직 아무것도 못 받은 빈 상태가 원격을 덮어씁니다.
   today는 이벤트(B층)를 요청받지 않았으므로 그 단계는 없습니다. */

import * as store from "./store.js";
import * as sync from "./sync.js";
import { onTimelineChange, logFocusSession, collapseFocusDuplicates } from "./timeline-store.js";
import { runTimelineSync } from "./timeline-sync.js";

// 공용 모듈과 같은 4초 디바운스입니다. 항목을 연달아 고칠 때 요청이 쌓이지 않게 합니다.
const PUSH_DEBOUNCE_MS = 4000;

let pushTimer = null;
let inFlight = null;
let listener = null;

function notify(state, detail) {
  if (listener) {
    try { listener(state, detail); } catch { /* UI 갱신 실패가 동기화를 막지 않습니다. */ }
  }
}

/** 설정 화면이 상태 줄을 갱신할 수 있도록 등록합니다. */
export function onSyncState(fn) {
  listener = typeof fn === "function" ? fn : null;
}

/** 앱 시작 시 한 번 부릅니다. 동기화가 꺼져 있어도 tombstone은 기록해 둡니다
    — 나중에 켰을 때 그동안 지운 것이 되살아나지 않게 하기 위해서입니다. */
export function attach() {
  onTimelineChange(origin => { if (origin === 'local') schedulePush(); });
  store.setSyncTaskChangeHook((next, previous, { deletedAt } = {}) => {
    if (next) sync.clearTaskTombstone(next.id);
    else if (previous) sync.recordTaskDeletion(previous, deletedAt);
    schedulePush();
  });
}

export function schedulePush() {
  if (!sync.isReady()) return;
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => {
    // A run that is already going may have read the list before this change.
    if (inFlight) schedulePush();
    else runSync().catch(() => {});
  }, PUSH_DEBOUNCE_MS);
}

async function importFocusSessions() {
  let events;
  try { events = await sync.findUnimportedFocusEvents(); }
  catch { return 0; }
  let imported = 0;
  for (const event of events) {
    try {
      await logFocusSession({
        eventId: event.id, title: event.title,
        startedAt: Date.parse(event.startedAt), endedAt: Date.parse(event.at),
      });
      sync.markFocusEventsImported([event.id]);
      imported += 1;
    } catch { /* left unmarked — retried on the next sync */ }
  }
  await collapseFocusDuplicates();
  return imported;
}

/** @returns {Promise<{skipped?:boolean, pulled?:number, error?:Error}>} */
export function runSync() {
  if (inFlight) return inFlight;
  inFlight = (async () => {
    const task = await runSyncOnce();
    let timeline;
    try { timeline = await runTimelineSync(); }
    catch (error) { timeline = { error }; }
    let focusImported = 0;
    try { focusImported = await importFocusSessions(); }
    catch { /* best-effort; next sync retries */ }
    const error = task?.error || timeline?.error;
    if (error) notify('error', { error });
    else notify('idle', { pulled: (task?.pulled || 0) + (timeline?.pulled || 0) + focusImported });
    return { pulled: (task?.pulled || 0) + (timeline?.pulled || 0) + focusImported, ...(error ? { error } : {}) };
  })().finally(() => { inFlight = null; });
  return inFlight;
}

async function runSyncOnce() {
  if (!sync.isReady()) return { skipped: true };
  clearTimeout(pushTimer);
  notify("syncing");

  try {
    // 1·2. 받아오기 → 합치기
    const remote = await sync.pullData();
    let pulled = 0;
    if (remote) {
      // 받은 것은 Journal·동기화 큐로 되돌리지 않습니다. 기록할 때마다 저장된 값과
      // 다시 비교하므로, 받는 동안 이 기기에서 고치거나 지운 것이 이깁니다.
      pulled = await store.mergeRemoteTasks(remote.tasks, sync.getTaskTombstones);
    }

    // 3. 올리기 — 저장소에서 새로 읽습니다. 화면 상태는 쓰지 않습니다.
    const tasks = await store.getAllTasks();
    await sync.pushData({ settings: store.getSettings(), tasks });

    // Final status is reported after both task and timeline sync finish.
    return { pulled };
  } catch (error) {
    notify("error", { error });
    return { error };
  }
}
