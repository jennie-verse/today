// Regression tests for the 2026-12-23 audit (data loss, sync, dates, ?add=).
import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import * as model from '../src/model.js';
import { parseNaturalLanguage } from '../src/nlp-date.js';
import { readAddIntake } from '../src/intake.js';

const values = new Map();
globalThis.localStorage = {
  getItem: (key) => (values.has(key) ? values.get(key) : null),
  setItem: (key, value) => values.set(key, String(value)),
  removeItem: (key) => values.delete(key),
};
const sync = await import('../src/sync.js');
const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const DEC = new Date(2026, 11, 23, 10);
const parse = (text, options = {}) => parseNaturalLanguage(text, { now: DEC, ...options });

test('N월 N일 without a year means the next time that day comes', () => {
  assert.equal(parse('1월 3일 치과').scheduledFor, '2027-01-03');
  assert.equal(parse('12월 23일 저녁').scheduledFor, '2026-12-23');
  assert.equal(parse('2026년 1월 3일 사진 정리').scheduledFor, '2026-01-03');
  assert.equal(parse('2026년 1월 3일 사진 정리').title, '사진 정리');
  assert.equal(parse('2월 29일 파티').scheduledFor, null); // 2026 and 2027 have no such day
  assert.equal(parseNaturalLanguage('2월 29일 파티', { now: new Date(2027, 11, 1) }).scheduledFor, '2028-02-29');
});

test('date words inside other Korean words are left alone', () => {
  for (const text of ['사내일정 정리', '오늘의집 주문', '국내일주 계획', '내일은행 방문', '제11월 5일간 여행', '1월 3일 동안 휴가', '1월 3일차 기록']) {
    assert.deepEqual(parse(text), { title: text, scheduledFor: null, scheduledAtMinutes: null });
  }
  assert.deepEqual(parse('내일모레 회의'), { title: '회의', scheduledFor: '2026-12-25', scheduledAtMinutes: null });
  assert.deepEqual(parse('내일까지 보고서'), { title: '보고서', scheduledFor: '2026-12-24', scheduledAtMinutes: null });
  assert.deepEqual(parse('내일오후 3시 치과'), { title: '치과', scheduledFor: '2026-12-24', scheduledAtMinutes: 900 });
  assert.equal(parse('회의(내일)').scheduledFor, '2026-12-24');
});

test('the edit sheet reads only a date: a time stays in the title and moves nothing', () => {
  assert.deepEqual(parse('Call mom 15:00', { dateOnly: true }), { title: 'Call mom 15:00', scheduledFor: null, scheduledAtMinutes: null });
  assert.equal(parse('Dentist tomorrow', { dateOnly: true }).scheduledFor, '2026-12-24');
  assert.match(read('../src/app.js'), /parseNaturalLanguage\(raw, \{ now: new Date\(\), dateOnly: true \}\)/);
});

test('a Today date still ahead (another time zone) is neither finalized nor rolled back, and stays visible', () => {
  const rows = ['event', 'note', 'task'].map((type) => ({ id: type, type, title: type, status: 'today', todayDate: '2026-12-24' }));
  const result = model.reconcileToday(rows, '2026-12-23');
  assert.deepEqual([result.finalized, result.rolled, result.tasks], [[], [], rows]);
  assert.equal(model.todaySlotTasks(rows, '2026-12-23').length, 3);
  // A missing date still counts as past.
  assert.equal(model.reconcileToday([{ ...rows[1], todayDate: null }], '2026-12-23').finalized.length, 1);
});

test('an unrecorded Event/Note goes back to Someday with a stamp every device derives alike', () => {
  const note = { id: 'n', type: 'note', title: 'long', status: 'today', todayDate: '2026-12-22', scheduledFor: '2026-12-22', order: 3, updatedAt: '2026-12-22T01:00:00.000Z' };
  const kept = model.keepFinalized(note, '2026-12-23');
  assert.deepEqual([kept.status, kept.todayDate, kept.scheduledFor, kept.order, kept.title], ['someday', null, null, 3, 'long']);
  assert.deepEqual(kept, model.keepFinalized(note, '2026-12-25'));
  assert.equal(kept.updatedAt, '2026-12-22T01:00:00.001Z');
  // The device that recorded it in Daybook deletes with the same stamp: the deletion wins ...
  const tombstones = [{ id: 'n', deletedAt: model.nextStamp(note.updatedAt) }];
  assert.deepEqual(sync.applyTaskTombstones([note, kept], tombstones), []);
  // ... but a real edit made in the meantime beats it.
  const edited = { ...kept, updatedAt: '2026-12-23T01:00:00.000Z' };
  assert.deepEqual(sync.applyTaskTombstones([edited], tombstones), [edited]);
  // An Event already moved to a later day keeps that day.
  assert.equal(model.keepFinalized({ ...note, type: 'event', scheduledFor: '2026-12-23' }, '2026-12-23').scheduledFor, '2026-12-23');
});

test('Move up/down renumbers a list with equal order values', () => {
  const list = [['a', 5], ['b', 5], ['c', 7]].map(([id, order]) => ({ id, order }));
  assert.equal(model.hasEqualOrders(list), true);
  const apply = (rows) => list.map((t) => rows.find((r) => r.id === t.id) || t).sort((x, y) => x.order - y.order).map((t) => t.id);
  assert.deepEqual(apply(model.renumberMove(list, 'a', 'b', 1)), ['b', 'a', 'c']);
  assert.deepEqual(apply(model.renumberMove(list, 'c', 'b', -1)), ['a', 'c', 'b']);
  assert.equal(model.hasEqualOrders([{ order: 1 }, { order: 2 }]), false);
});

test('?add= keeps raw & # and +, drops %00, and still reads the options after it', () => {
  const text = (search, hash) => readAddIntake(search, hash)?.text;
  assert.equal(text('?add=C++ & D', '# notes'), 'C++ & D# notes');
  assert.equal(text('?add=R%26D%20plan'), 'R&D plan');
  assert.equal(text('?add=abc%00def'), 'abcdef');
  assert.equal(text('?add=%2B82%2010'), '+82 10');
  assert.equal(text('?add=https://a.test/?x=1&from=clip'), 'https://a.test/?x=1&from=clip');
  assert.deepEqual([text('?from=clip&add=milk'), readAddIntake('?from=clip&add=milk').from], ['milk', 'clip']);
  assert.equal(readAddIntake('?add=milk&from=tide').from, 'tide');
  assert.equal(text('?add'), '');
  assert.equal(readAddIntake('?start=x&from=focus'), null);
});

test('the Focus hand-off is read whether its spaces arrive as + or %20', () => {
  const tail = '&from=focus&startedAt=2026-12-23T04%3A00%3A00.000Z&endedAt=2026-12-23T04%3A30%3A00.000Z&durationSec=1800';
  for (const title of ['Write+C%2B%2B', 'Write%20C%2B%2B']) {
    const intake = readAddIntake(`?add=${title}${tail}`);
    assert.equal(intake.text, 'Write C++');
    assert.equal(intake.endedAt - intake.startedAt, 1800000);
  }
});

test('a sync pull never overwrites or revives what changed locally while it ran', async () => {
  const source = read('../src/store.js');
  const code = source.slice(source.indexOf('function stamp(item)'), source.indexOf('// Used by reconciliation (bulk')).replaceAll('export ', '');
  const rows = new Map([
    ['edited', { id: 'edited', title: 'local', updatedAt: '2026-12-23T03:00:00.000Z' }],
    ['old', { id: 'old', title: 'old', updatedAt: '2026-12-20T00:00:00.000Z' }],
    ['gone', { id: 'gone', title: 'gone', updatedAt: '2026-12-20T00:00:00.000Z' }],
  ]);
  const store = {
    getAll: () => { const request = { result: [...rows.values()] }; queueMicrotask(() => { request.onsuccess(); queueMicrotask(() => transaction.oncomplete()); }); return request; },
    put: (row) => rows.set(row.id, row), delete: (id) => rows.delete(id),
  };
  const transaction = { objectStore: () => store };
  const context = vm.createContext({ openDB: async () => ({ transaction: () => transaction }), notifyTaskChange: () => assert.fail('a pull is not a local change') });
  vm.runInContext(`${code}\nthis.merge = mergeRemoteTasks;`, context);
  const changed = await context.merge([
    { id: 'edited', title: 'remote', updatedAt: '2026-12-23T02:00:00.000Z' },
    { id: 'old', title: 'newer', updatedAt: '2026-12-21T00:00:00.000Z' },
    { id: 'deleted-meanwhile', title: 'x', updatedAt: '2026-12-22T00:00:00.000Z' },
    { id: 'fresh', title: 'fresh', updatedAt: '2026-12-22T00:00:00.000Z' },
  ], () => [{ id: 'gone', deletedAt: '2026-12-21T00:00:00.000Z' }, { id: 'deleted-meanwhile', deletedAt: '2026-12-23T00:00:00.000Z' }]);
  assert.equal(changed, 3);
  assert.deepEqual([...rows.values()].map((row) => row.title).sort(), ['fresh', 'local', 'newer']);
});

test('more than 1000 imported Focus sessions are all remembered', () => {
  const ids = Array.from({ length: 1500 }, (_, i) => `focus:${i}`);
  sync.markFocusEventsImported(ids);
  assert.equal(JSON.parse(values.get('today.importedFocusEvents.v1')).length, 1500);
});

test('the event hook and the pull no longer share a global switch', () => {
  assert.doesNotMatch(read('../src/store.js'), /hookSuppressed|withoutTaskHook/i);
  assert.doesNotMatch(read('../src/sync-runner.js'), /withoutTaskHook/);
});

test('a Journal record without the text does not count as a copy of an ended Event/Note', async () => {
  const source = read('../src/journal.js');
  const code = source.slice(source.indexOf('export async function recordRollover'), source.indexOf('export function attachJournal')).replace('export ', '');
  const { taskToJournalRecord, journalDateFor } = await import('../src/journal-record.js');
  const sent = [];
  let content = true;
  const context = vm.createContext({ taskToJournalRecord, journalDateFor, isJournalEnabled: () => true, isSubtaskTextEnabled: () => false,
    isJournalContentEnabled: () => content, getClient: async () => ({ enqueue: async (record) => { sent.push(record.title); return { queued: true }; } }) });
  vm.runInContext(code, context);
  const note = { id: 'n', type: 'note', title: 'long note', status: 'today', todayDate: '2026-12-22', updatedAt: '2026-12-22T01:00:00.000Z' };
  assert.deepEqual([...await context.recordRollover([note])], ['n']);
  content = false;
  assert.deepEqual([...await context.recordRollover([note])], []);
  assert.deepEqual(sent, ['long note', 'Today task']);
});

test('a task is not deleted when its deletion mark cannot be stored (audit2)', async () => {
  const app = read('../src/app.js');
  const code = app.slice(app.indexOf('async function deleteTask('), app.indexOf('// Edits a task\'s title'));
  const run = async ({ full = false, broken = false }) => {
    const log = [], toasts = [];
    const context = vm.createContext({
      confirmDialog: async () => true, toast: (message) => toasts.push(message), refresh: async () => {},
      recordTaskDeletion: () => { if (full) throw new Error('full'); log.push('mark'); }, clearTaskTombstone: () => log.push('unmark'),
      store: { deleteTaskById: async () => { if (broken) throw new Error('Task save was cancelled'); log.push('delete'); } },
    });
    vm.runInContext(code, context);
    await context.deleteTask({ id: 'x', title: 'x' });
    return { log, toast: toasts.at(-1) };
  };
  assert.deepEqual(await run({}), { log: ['mark', 'delete'], toast: 'Deleted' });
  const full = await run({ full: true });
  assert.deepEqual(full.log, []);
  assert.match(full.toast, /Free some storage/);
  assert.deepEqual(await run({ broken: true }), { log: ['mark', 'unmark'], toast: 'Task save was cancelled' });
});
