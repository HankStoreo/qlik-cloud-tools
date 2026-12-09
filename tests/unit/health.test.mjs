// The health check's due-time logic and task checks, on invented tasks around the clock change in London on Sunday
// 25 October 2026 (BST to GMT).
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  check,
  checkTask,
  evaluate,
  FAILED_PROMISE,
  formatReport,
  lastDue,
  MAX_PROMISE,
  nextDue,
  restamp,
  rruleSpec,
  STALE_GRACE,
  staleAfter,
  statusFiles,
  summarise,
  writeStatus,
  zoned,
} from '../../src/health.mjs'

const LON = 'Europe/London'
const T = (iso) => Date.parse(iso)
const WEEKDAYS_7 = 'RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=MO,TU,WE,TH,FR;BYHOUR=7;BYMINUTE=0;BYSECOND=0'
const weekdays = rruleSpec(WEEKDAYS_7)
const task = (o = {}) => ({
  id: 't1',
  name: 'Revenue nightly',
  enabled: true,
  createdAt: null,
  recurrence: WEEKDAYS_7,
  timezone: LON,
  parentId: null,
  parentStatus: null,
  appId: 'app-rev',
  lastRun: null,
  ...o,
})
const run = (startedAt, status = 'SUCCEEDED') => ({ startedAt, endedAt: startedAt, status, triggeredBy: 'scheduler' })
// triggeredBy as Qlik writes it: "scheduler" for a calendar run, the parent task's name for a chained run, "manual" for
// Run now.
const manual = (startedAt, status = 'SUCCEEDED') => ({ ...run(startedAt, status), triggeredBy: 'manual' })
const ctx = (now, o = {}) => ({ now: T(now), timeZone: LON, ...o })
const level = (t, now, o) => checkTask(t, ctx(now, o)).level

describe('calendars', () => {
  it('converts wall-clock times across the clock change', () => {
    assert.equal(zoned(2026, 10, 23, 7, 0, LON), T('2026-10-23T06:00:00Z')) // BST
    assert.equal(zoned(2026, 10, 26, 7, 0, LON), T('2026-10-26T07:00:00Z')) // GMT
  })
  it('weekday: due this morning once the time has passed, yesterday before it', () => {
    assert.equal(lastDue([weekdays], LON, T('2026-10-22T09:00:00Z')), T('2026-10-22T06:00:00Z'))
    assert.equal(lastDue([weekdays], LON, T('2026-10-22T05:59:00Z')), T('2026-10-21T06:00:00Z'))
  })
  it('weekend and Monday before the run: Friday is the last due time, across the clock change', () => {
    assert.equal(lastDue([weekdays], LON, T('2026-10-24T12:00:00Z')), T('2026-10-23T06:00:00Z'))
    assert.equal(lastDue([weekdays], LON, T('2026-10-26T06:30:00Z')), T('2026-10-23T06:00:00Z'))
    assert.equal(lastDue([weekdays], LON, T('2026-10-26T07:30:00Z')), T('2026-10-26T07:00:00Z'))
  })
  it('the next slot: later today, or Monday from a Friday afternoon', () => {
    assert.equal(nextDue([weekdays], LON, T('2026-10-22T05:00:00Z')), T('2026-10-22T06:00:00Z'))
    assert.equal(nextDue([weekdays], LON, T('2026-10-23T12:00:00Z')), T('2026-10-26T07:00:00Z'))
  })
  it('reads hourly, daily and weekly rules, and nothing it would have to guess', () => {
    assert.deepEqual(rruleSpec('RRULE:FREQ=HOURLY;BYMINUTE=15')?.minutes, [15])
    assert.deepEqual(rruleSpec('RRULE:FREQ=DAILY;BYHOUR=6,12;BYMINUTE=15')?.hours, [6, 12])
    assert.equal(rruleSpec('RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO;BYHOUR=7;BYMINUTE=0'), null)
    assert.equal(rruleSpec('RRULE:FREQ=MONTHLY;BYMONTHDAY=1;BYHOUR=7'), null)
    assert.equal(rruleSpec('RRULE:FREQ=DAILY;BYMINUTE=0'), null, 'no hour')
    assert.equal(
      rruleSpec('RRULE:FREQ=WEEKLY;BYDAY=XX;BYHOUR=7'),
      null,
      'an unknown day code is amber, not "nothing due"',
    )
    assert.equal(lastDue([{ days: [], hours: [7], minutes: [0] }], LON, T('2026-10-22T09:00:00Z')), null)
    assert.equal(nextDue([{ days: [], hours: [7], minutes: [0] }], LON, T('2026-10-22T09:00:00Z')), null)
  })
})

describe('checkTask', () => {
  it('a calendar task: ran, waiting, missed, failed, stuck', () => {
    const now = '2026-10-26T07:20:00Z'
    assert.equal(level(task({ lastRun: run('2026-10-26T07:00:02Z') }), now), 'ok')
    assert.equal(level(task({ lastRun: run('2026-10-23T06:00:02Z') }), now), 'ok', 'inside the grace period')
    const missed = checkTask(task({ lastRun: run('2026-10-23T06:00:02Z') }), ctx('2026-10-26T08:00:00Z'))
    assert.equal(missed.level, 'red')
    assert.match(missed.text, /no run since due Mon 07:00/)
    assert.equal(level(task({ lastRun: run('2026-10-26T07:00:02Z', 'FAILED') }), now), 'red')
    assert.equal(
      level(task({ lastRun: run('2026-10-23T06:00:02Z', 'FAILED') }), '2026-10-24T12:00:00Z'),
      'red',
      'a failure stays red over the weekend',
    )
    assert.equal(level(task({ lastRun: run('2026-10-26T07:00:02Z', 'RUNNING') }), now), 'ok')
    assert.equal(level(task({ lastRun: run('2026-10-26T07:00:02Z', 'RUNNING') }), '2026-10-26T11:00:00Z'), 'red')
  })
  it('a task with no zone of its own uses the tenant zone', () => {
    const utc = task({ timezone: null, lastRun: run('2026-10-26T07:00:02Z') })
    assert.equal(checkTask(utc, { now: T('2026-10-26T07:20:00Z'), timeZone: 'UTC' }).level, 'ok')
    assert.equal(checkTask(utc, { now: T('2026-10-27T07:40:00Z'), timeZone: 'UTC' }).level, 'red')
  })
  it('a failed run reads as recovered once a later reload of the same app succeeds', () => {
    const at8 = task({
      recurrence: WEEKDAYS_7.replace('BYHOUR=7', 'BYHOUR=8'),
      lastRun: run('2026-11-25T08:00:02Z', 'FAILED'),
    })
    const now = '2026-11-25T12:00:00Z'
    const fixed = checkTask(at8, ctx(now, { appReload: { at: '2026-11-25T10:52:00Z', status: 'SUCCEEDED' } }))
    assert.equal(fixed.level, 'ok')
    assert.match(fixed.text, /failed \(Wed 08:00\), recovered by a reload Wed 10:52/)
    assert.equal(level(at8, now, { appReload: { at: '2026-11-25T07:00:00Z', status: 'SUCCEEDED' } }), 'red', 'before')
    assert.equal(level(at8, now, { appReload: { at: '2026-11-25T10:52:00Z', status: 'FAILED' } }), 'red', 'failed too')
    assert.equal(level(at8, now), 'red', 'no reload record')
    const missedNext = checkTask(
      at8,
      ctx('2026-11-26T09:00:00Z', { appReload: { at: '2026-11-25T10:52:00Z', status: 'SUCCEEDED' } }),
    )
    assert.equal(missedNext.level, 'red', 'the next slot after a recovery still counts')
    assert.match(missedNext.text, /no run since due Thu 08:00/)
  })
  it('a task created after its latest slot has not missed it, until its first slot passes', () => {
    const created = '2026-10-26T09:00:00Z'
    assert.equal(level(task({ createdAt: created }), '2026-10-26T12:00:00Z'), 'ok')
    assert.equal(level(task({ createdAt: created }), '2026-10-27T08:00:00Z'), 'red', 'first slot after creation missed')
    assert.equal(level(task({ createdAt: '2026-10-26T06:00:00Z' }), '2026-10-26T08:00:00Z'), 'red', 'created before')
  })
  it('Saturday after a good Friday is green', () => {
    assert.equal(level(task({ lastRun: run('2026-10-23T06:00:01Z') }), '2026-10-24T12:00:00Z'), 'ok')
  })
  it('a chained task runs after its parent finishes', () => {
    const parent = task({ id: 'p', lastRun: { ...run('2026-10-26T07:00:00Z'), endedAt: '2026-10-26T07:10:00Z' } })
    const child = (o) =>
      task({ id: 'c', recurrence: null, timezone: null, parentId: 'p', parentStatus: 'succeeded', ...o })
    const o = { parent, parentApp: 'Revenue' }
    assert.equal(level(child({ lastRun: run('2026-10-26T07:10:05Z') }), '2026-10-26T09:00:00Z', o), 'ok')
    assert.equal(level(child({ lastRun: run('2026-10-23T06:10:05Z') }), '2026-10-26T07:20:00Z', o), 'ok', 'in grace')
    const late = checkTask(child({ lastRun: run('2026-10-23T06:10:05Z') }), ctx('2026-10-26T09:00:00Z', o))
    assert.equal(late.level, 'red')
    assert.match(late.text, /did not run after Revenue/)
    const failedParent = { ...parent, lastRun: { ...parent.lastRun, status: 'FAILED' } }
    assert.equal(
      level(child({ lastRun: run('2026-10-23T06:10:05Z') }), '2026-10-26T09:00:00Z', { parent: failedParent }),
      'ok',
      'the parent carries the red',
    )
    assert.equal(level(child(), '2026-10-26T09:00:00Z'), 'amber', 'parent not visible')
  })
  it('a chained task that waits for any outcome is due after any finished run, never waiting for ever', () => {
    const parent = task({ id: 'p', lastRun: { ...run('2026-10-26T07:00:00Z'), endedAt: '2026-10-26T07:10:00Z' } })
    const child = task({
      id: 'c',
      recurrence: null,
      parentId: 'p',
      parentStatus: 'any',
      lastRun: run('2026-10-23T06:10:05Z'),
    })
    const late = checkTask(child, ctx('2026-10-26T09:00:00Z', { parent, parentApp: 'Revenue' }))
    assert.equal(late.level, 'red')
    assert.match(late.text, /did not run after Revenue/)
    const failed = { ...parent, lastRun: { ...parent.lastRun, status: 'FAILED' } }
    assert.equal(level(child, '2026-10-26T09:00:00Z', { parent: failed }), 'red', 'a failed parent fires it too')
    const kept = task({ ...child, lastRun: run('2026-10-26T07:10:05Z') })
    assert.equal(level(kept, '2026-10-26T09:00:00Z', { parent }), 'ok')
  })
  it('a disabled task is information; an unreadable schedule or an event start is amber', () => {
    const now = '2026-10-26T09:00:00Z'
    assert.equal(level(task({ enabled: false, lastRun: run('2026-10-01T06:00:00Z', 'FAILED') }), now), 'info')
    assert.equal(level(task({ recurrence: 'RRULE:FREQ=MONTHLY;BYMONTHDAY=1;BYHOUR=7' }), now), 'amber')
    assert.equal(level(task({ recurrence: null }), now), 'amber')
  })
  it('a chained task after a disabled parent is amber, not waiting', () => {
    const parent = task({
      id: 'p',
      enabled: false,
      lastRun: { ...run('2026-10-20T06:00:00Z', 'FAILED'), endedAt: '2026-10-20T06:10:00Z' },
    })
    const child = task({ id: 'c', recurrence: null, parentId: 'p', lastRun: run('2026-10-19T06:10:05Z') })
    const f = checkTask(child, ctx('2026-10-26T09:00:00Z', { parent, parentApp: 'Revenue' }))
    assert.equal(f.level, 'amber')
    assert.match(f.text, /disabled/)
  })
  it('a chained task whose parent has never finished a run is amber; one still running is waiting', () => {
    const child = task({ id: 'c', recurrence: null, parentId: 'p', parentStatus: 'succeeded' })
    const now = '2026-10-26T09:00:00Z'
    assert.equal(level(child, now, { parent: task({ id: 'p' }), parentApp: 'Revenue' }), 'amber')
    const running = task({ id: 'p', lastRun: { ...run('2026-10-26T08:50:00Z', 'RUNNING'), endedAt: null } })
    assert.equal(level(child, now, { parent: running }), 'ok')
  })
  it('a missed slot caught up by hand is amber, not ok', () => {
    const now = '2026-11-25T12:00:00Z' // due Wed 07:00 GMT
    const f = checkTask(
      task({ lastRun: manual('2026-11-25T11:31:00Z'), lastScheduledRun: run('2026-11-24T07:00:02Z') }),
      ctx(now),
    )
    assert.equal(f.level, 'amber')
    assert.match(f.text, /missed, caught up by hand/)
    assert.equal(level(task({ lastRun: manual('2026-11-25T11:31:00Z') }), now), 'amber', 'no scheduled run known')
  })
  it('a hand run after a kept slot stays ok; inside the grace period it is still waiting', () => {
    const now = '2026-11-25T12:00:00Z'
    const hand = manual('2026-11-25T11:31:00Z')
    assert.equal(level(task({ lastRun: hand, lastScheduledRun: run('2026-11-25T07:00:02Z') }), now), 'ok')
    const fixed = checkTask(task({ lastRun: hand, lastScheduledRun: run('2026-11-25T07:00:02Z', 'FAILED') }), ctx(now))
    assert.equal(fixed.level, 'ok', 'a failed slot put right by hand reads as recovered')
    assert.match(fixed.text, /recovered by hand/)
    const early = checkTask(
      task({ lastRun: manual('2026-11-25T07:05:00Z'), lastScheduledRun: run('2026-11-24T07:00:02Z') }),
      ctx('2026-11-25T07:10:00Z'),
    )
    assert.equal(early.level, 'ok')
    assert.match(early.text, /waiting/)
  })
  it('a chained task run by hand instead of after its parent is amber', () => {
    const parent = task({ id: 'p', lastRun: { ...run('2026-10-26T07:00:00Z'), endedAt: '2026-10-26T07:10:00Z' } })
    const child = task({
      id: 'c',
      recurrence: null,
      parentId: 'p',
      parentStatus: 'succeeded',
      lastRun: manual('2026-10-26T08:30:00Z'),
      lastScheduledRun: { ...run('2026-10-23T06:10:05Z'), triggeredBy: 'Revenue nightly' },
    })
    assert.equal(level(child, '2026-10-26T09:00:00Z', { parent, parentApp: 'Revenue' }), 'amber')
  })
  it('a chained task whose parent failed and was put right by a reload is red once the grace has passed', () => {
    // The parent's 07:00 run failed; a reload of its app at 08:00 put it right, so the parent reads recovered. The chain
    // never fired, so the child's app has not reloaded since.
    const parent = task({
      id: 'p',
      lastRun: { ...run('2026-10-26T07:00:00Z', 'FAILED'), endedAt: '2026-10-26T07:05:00Z' },
    })
    const parentReload = { at: '2026-10-26T08:00:00Z', status: 'SUCCEEDED' }
    const child = task({
      id: 'c',
      recurrence: null,
      parentId: 'p',
      parentStatus: 'succeeded',
      lastRun: run('2026-10-23T06:10:05Z'),
    })
    const o = (extra = {}) => ({ parent, parentApp: 'Revenue', parentReload, ...extra })
    const late = checkTask(child, ctx('2026-10-26T09:00:00Z', o()))
    assert.equal(late.level, 'red')
    assert.match(late.text, /did not run after Revenue was recovered/)
    assert.equal(level(child, '2026-10-26T08:20:00Z', o()), 'ok', 'inside the grace period')
    const own = { appReload: { at: '2026-10-26T08:15:00Z', status: 'SUCCEEDED' } }
    assert.equal(level(child, '2026-10-26T09:00:00Z', o(own)), 'ok', "the child's own app reloaded after the recovery")
    assert.equal(level(child, '2026-10-26T09:00:00Z', o({ parentReload: null })), 'ok', 'the parent carries the red')
    const ranAfter = task({ ...child, lastRun: run('2026-10-26T08:10:00Z') })
    assert.equal(level(ranAfter, '2026-10-26T09:00:00Z', o()), 'ok', 'it ran by itself after the recovery')
  })
})

describe('evaluate and summarise', () => {
  const data = (tasks, o = {}) => ({
    tasks,
    apps: new Map([
      ['app-a', 'Alpha'],
      ['app-b', 'Beta'],
      ['app-c', 'Gamma'],
    ]),
    reloads: new Map(),
    timeZone: LON,
    ...o,
  })
  const now = T('2026-10-26T09:00:00Z')

  it('counts the red, and amber is counted but not red; the summary never names an app', () => {
    const tasks = [
      task({ id: 'a', appId: 'app-a', lastRun: run('2026-10-23T06:00:00Z') }),
      task({ id: 'b', appId: 'app-b', lastRun: run('2026-10-26T07:00:00Z', 'FAILED') }),
      task({ id: 'c', appId: 'app-c', recurrence: null }),
    ]
    const s = summarise(evaluate(data(tasks), { now }))
    assert.deepEqual(s, { status: 'error', summary: '2 of 3 tasks not current · 1 to check' })
    assert.doesNotMatch(s.summary, /Alpha|Beta|Gamma/)
  })
  it('amber with no red is warn, never ok', () => {
    const tasks = [task({ id: 'c', appId: 'app-c', recurrence: null }), task({ id: 'd', enabled: false })]
    assert.deepEqual(summarise(evaluate(data(tasks), { now })), {
      status: 'warn',
      summary: '0 tasks current · 1 to check · 1 disabled',
    })
  })
  it('all current is ok', () => {
    const tasks = [task({ id: 'a', appId: 'app-a', lastRun: run('2026-10-26T07:00:00Z') })]
    assert.deepEqual(summarise(evaluate(data(tasks), { now })), { status: 'ok', summary: '1 task current' })
  })
  it('a task whose app is not in the apps list is still checked, under its own name, and is amber', () => {
    const lost = task({ id: 'x', name: 'Lost task', appId: 'app-gone', lastRun: run('2026-10-26T07:00:00Z') })
    const [f] = evaluate(data([lost]), { now })
    assert.equal(f?.level, 'amber')
    assert.equal(f?.subject, 'Lost task')
    assert.match(f?.text ?? '', /not in the apps list/)
    const failed = task({ ...lost, lastRun: run('2026-10-26T07:00:00Z', 'FAILED') })
    assert.equal(evaluate(data([failed]), { now })[0]?.level, 'red', 'its red stays red')
  })
  it("passes the parent app's reload, so a chain after a recovered parent is due (through evaluate)", () => {
    const parent = task({
      id: 'p',
      appId: 'app-a',
      lastRun: { ...run('2026-10-26T07:00:00Z', 'FAILED'), endedAt: '2026-10-26T07:05:00Z' },
    })
    const child = task({ id: 'c', appId: 'app-b', recurrence: null, parentId: 'p', parentStatus: 'succeeded' })
    const reloads = new Map([
      ['app-a', { at: '2026-10-26T08:00:00Z', status: 'SUCCEEDED' }],
      ['app-b', { at: '2026-10-23T06:10:05Z', status: 'SUCCEEDED' }],
    ])
    const out = evaluate(data([parent, { ...child, lastRun: run('2026-10-23T06:10:05Z') }], { reloads }), { now })
    assert.deepEqual(
      out.map((f) => `${f.subject} ${f.level}`),
      ['Alpha ok', 'Beta red'],
    )
    const orphan = { ...child, parentId: 'p-gone', lastRun: run('2026-10-23T06:10:05Z') }
    assert.equal(evaluate(data([orphan]), { now })[0]?.level, 'amber', 'parent not in the list')
  })
})

describe('stale_after', () => {
  const data = (tasks) => ({ tasks, apps: new Map(), reloads: new Map(), timeZone: 'UTC' })
  const daily = (h, o = {}) => task({ recurrence: `RRULE:FREQ=DAILY;BYHOUR=${h};BYMINUTE=0`, timezone: 'UTC', ...o })

  it('is the next slot plus its grace, plus the stale grace', () => {
    const now = T('2026-03-02T09:00:00Z')
    assert.equal(staleAfter(data([daily(12), daily(18)]), now), T('2026-03-02T12:30:00Z') + STALE_GRACE)
  })
  it('is sooner while a slot that has just passed is still inside its grace', () => {
    const now = T('2026-03-02T12:10:00Z')
    assert.equal(staleAfter(data([daily(12)]), now), T('2026-03-02T12:30:00Z') + STALE_GRACE)
  })
  it('is sooner while a run is going: it turns stuck', () => {
    const now = T('2026-03-02T13:00:00Z')
    const going = daily(12, { lastRun: { ...run('2026-03-02T12:00:00Z', 'RUNNING'), endedAt: null } })
    assert.equal(staleAfter(data([going]), now), T('2026-03-02T15:00:00Z') + STALE_GRACE)
  })
  it("a chained task falls due once its parent's run has ended", () => {
    const now = T('2026-03-02T12:05:00Z')
    const parent = daily(23, { id: 'p', lastRun: { ...run('2026-03-02T12:00:00Z'), endedAt: '2026-03-02T12:02:00Z' } })
    const child = task({ id: 'c', recurrence: null, parentId: 'p' })
    assert.equal(staleAfter(data([parent, child]), now), T('2026-03-02T12:32:00Z') + STALE_GRACE)
  })
  it('promises at most a day, and ignores disabled and unreadable tasks', () => {
    const now = T('2026-03-02T09:00:00Z')
    const weekly = task({ recurrence: 'RRULE:FREQ=WEEKLY;BYDAY=SU;BYHOUR=9;BYMINUTE=0', timezone: 'UTC' })
    const off = daily(10, { enabled: false })
    const odd = task({ recurrence: 'RRULE:FREQ=MONTHLY;BYMONTHDAY=1;BYHOUR=7' })
    assert.equal(staleAfter(data([weekly, off, odd]), now), now + MAX_PROMISE + STALE_GRACE)
  })
})

describe('the status file (contract v1)', () => {
  it('has every v1 field, and a detail file with the findings and their names', () => {
    const findings = [{ kind: 'task', level: 'ok', subject: 'Alpha', text: 'ran Mon 07:00' }]
    const times = { lastRun: T('2026-12-08T09:00:00Z'), writtenAt: T('2026-12-08T09:00:05Z'), staleAfter: 0 }
    const { status, detail } = statusFiles({ findings, tasks: 1 }, { ...times, staleAfter: T('2026-12-08T12:45:00Z') })
    assert.deepEqual(status, {
      schema: 1,
      status: 'ok',
      summary: '1 task current',
      last_run: '2026-12-08T09:00:00.000Z',
      written_at: '2026-12-08T09:00:05.000Z',
      stale_after: '2026-12-08T12:45:00.000Z',
      detail: 'detail.json',
    })
    assert.equal(detail.tasks, 1)
    assert.deepEqual(detail.findings, findings)
  })
  it('restamp moves the times to the real clock and keeps the promised interval', () => {
    const findings = [{ kind: 'task', level: 'red', subject: 'Alpha', text: 'no run since due Mon 07:00' }]
    const judged = T('2026-03-02T09:00:00Z')
    const files = statusFiles(
      { findings, tasks: 1 },
      { lastRun: judged, writtenAt: judged, staleAfter: T('2026-03-02T13:00:00Z') },
    )
    const { status, detail } = restamp(files, T('2026-12-09T10:00:05Z'))
    for (const f of [status, detail]) {
      assert.equal(f.last_run, '2026-12-09T10:00:05.000Z')
      assert.equal(f.written_at, '2026-12-09T10:00:05.000Z')
      assert.equal(f.stale_after, '2026-12-09T14:00:05.000Z')
      assert.equal(f.status, 'error')
    }
    assert.deepEqual(detail.findings, findings)
    assert.equal(files.status.last_run, '2026-03-02T09:00:00.000Z', 'the files it was given are unchanged')
  })
  it('is renamed into place beside detail.json, and a failed write warns and never throws', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'qct-health-')), 'out')
    const files = statusFiles({ findings: [], tasks: 0 }, { lastRun: 0, writtenAt: 0, staleAfter: 0 })
    assert.equal(writeStatus(dir, files), true)
    writeFileSync(join(dir, 'status.json'), '{"half":')
    assert.equal(writeStatus(dir, files), true)
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8')), files.status)
    assert.deepEqual(readdirSync(dir).sort(), ['detail.json', 'status.json'], 'no temporary file left')
    const warned = []
    chmodSync(dir, 0o500)
    try {
      assert.equal(
        writeStatus(dir, files, (line) => warned.push(line)),
        false,
      )
    } finally {
      chmodSync(dir, 0o700)
    }
    assert.match(warned[0] ?? '', /^health: could not write the status file/)
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8')), files.status, 'old file intact')
  })
})

describe('check', () => {
  const tasks = [task({ id: 'a', appId: 'app-a', lastRun: run('2026-10-23T06:00:02Z') })]
  const data = { tasks, apps: new Map([['app-a', 'Alpha']]), reloads: new Map(), timeZone: LON }

  it('takes now after the read: a slow read can turn a waiting task late', async () => {
    let clock = T('2026-10-26T07:20:00Z')
    const late = await check({
      read: async () => {
        clock += 15 * 60e3
        return data
      },
      clock: () => clock,
    })
    assert.equal(late.status.status, 'error')
    assert.equal(late.status.last_run, '2026-10-26T07:35:00.000Z')
  })
  it('a read that fails twice is error, never ok, and says why only in the detail', async () => {
    let calls = 0
    const clock = () => T('2026-10-26T09:00:00Z')
    const bad = await check({
      read: () => {
        calls++
        throw new Error('no tasks read from Qlik\nmore')
      },
      clock,
      retryMs: 0,
    })
    assert.equal(calls, 2, 'retried once')
    assert.equal(bad.status.status, 'error')
    assert.equal(bad.status.summary, 'cannot read Qlik')
    assert.equal(bad.status.stale_after, new Date(clock() + FAILED_PROMISE).toISOString())
    assert.deepEqual(bad.detail.findings, [
      { kind: 'read', level: 'red', subject: 'Qlik', text: 'cannot read Qlik: no tasks read from Qlik' },
    ])
  })
  it('a read that fails once and then works is judged on the second read', async () => {
    let calls = 0
    const ok = await check({
      read: () => {
        if (++calls === 1) throw new Error('blip')
        return data
      },
      clock: () => T('2026-10-23T09:00:00Z'),
      retryMs: 0,
    })
    assert.equal(ok.status.status, 'ok')
  })
})

describe('formatReport', () => {
  const files = statusFiles(
    {
      findings: [
        { kind: 'task', level: 'ok', subject: 'Alpha', text: 'ran Mon 07:00' },
        { kind: 'task', level: 'red', subject: 'Beta', text: 'no run since due Mon 07:00' },
      ],
      tasks: 2,
    },
    { lastRun: 0, writtenAt: 0, staleAfter: T('2026-03-02T13:00:00Z') },
  )
  it('puts the worst first and ends with the status and how long it holds', () => {
    const out = formatReport(files, { tenant: 'demo', timeZone: 'UTC' }).split('\n')
    assert.deepEqual(out, [
      'red    Beta   no run since due Mon 07:00',
      'ok     Alpha  ran Mon 07:00',
      '',
      'demo: error · 1 of 2 tasks not current',
      'Stale after Mon 2 Mar 13:00 unless checked again. Times UTC.',
    ])
  })
  it('colours red lines only when asked', () => {
    assert.ok(formatReport(files, { tenant: 'demo', timeZone: 'UTC', color: true }).includes('\u001b[31mred'))
  })
})
