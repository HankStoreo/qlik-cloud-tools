// Reading the tenant for the health check: every page of apps and tasks, the newest reload of every app with a task, and
// a task's last scheduled run. On invented pages served through the qlik-cli seam.
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { check, lastScheduledRun, newestReloads, readTenant } from '../../src/health.mjs'
import { createQlik } from '../../src/qlik.mjs'

const HOST = 'https://tenant.example/api/'

/**
 * A fake qlik-cli: answers `raw get <path> --raw --query k=v …` from lists, `size` records a page, linking the next page
 * with `page=` as the Scheduling Tasks API does. `fail(path, query)` can throw to break a call.
 */
function tenant(lists, { size = 100, fail = () => {} } = {}) {
  const calls = []
  const exec = (_bin, args) => {
    const [, , , , path, , ...rest] = args
    const query = {}
    for (let i = 0; i < rest.length; i += 2) {
      const [k, v] = rest[i + 1].split('=')
      query[k] = v
    }
    calls.push({ path, query })
    fail(path, query)
    const records = (lists[path] ?? []).filter((r) => !query.appId || r.appId === query.appId)
    const page = Number(query.page ?? 1)
    const n = Math.min(Number(query.limit ?? size), size)
    const more = page * n < records.length
    const links = more ? { next: { href: `${HOST}${path}?limit=${n}&page=${page + 1}` } } : {}
    return JSON.stringify({ data: records.slice((page - 1) * n, page * n), links })
  }
  return { qlik: createQlik({ context: 'demo', exec }), calls }
}

const item = (id, name) => ({ name, resourceAttributes: { id } })
const calTask = (id, appId, lastRun) => ({
  id,
  name: `Task ${id}`,
  resourceId: appId,
  enabled: true,
  start: { schedule: { recurrence: 'RRULE:FREQ=DAILY;BYHOUR=6;BYMINUTE=0', timezone: 'UTC' } },
  metadata: { orchestration: lastRun ? { lastRun } : {} },
})
const run = (startedAt, status = 'SUCCEEDED', triggeredBy = 'scheduler') => ({
  startedAt,
  endedAt: startedAt,
  status,
  triggeredBy,
})

describe('readTenant', () => {
  it('reads every page, so task 101 is checked, and a failure on it is red', async () => {
    const tasks = Array.from({ length: 250 }, (_, i) => calTask(`t${i + 1}`, 'app-a', run('2026-03-02T06:00:01Z')))
    tasks[100] = calTask('t101', 'app-a', run('2026-03-02T06:00:01Z', 'FAILED'))
    const { qlik, calls } = tenant({ 'v1/items': [item('app-a', 'Alpha')], 'scheduling/tasks': tasks })
    const data = readTenant(qlik, { timeZone: 'UTC' })
    assert.equal(data.tasks.length, 250)
    assert.equal(calls.filter((c) => c.path === 'scheduling/tasks').length, 3)
    const files = await check({ read: () => data, clock: () => Date.parse('2026-03-02T09:00:00Z') })
    assert.equal(files.status.summary, '1 of 250 tasks not current')
    assert.equal(files.detail.findings[100].level, 'red')
  })
  it('a read cut short fails loudly, so the check is error', async () => {
    const tasks = Array.from({ length: 150 }, (_, i) => calTask(`t${i}`, 'app-a'))
    const { qlik } = tenant(
      { 'v1/items': [], 'scheduling/tasks': tasks },
      {
        fail: (path, query) => {
          if (path === 'scheduling/tasks' && query.page === '2') throw new Error('unexpected end of JSON input')
        },
      },
    )
    assert.throws(() => readTenant(qlik, { timeZone: 'UTC' }), /scheduling\/tasks.*unexpected end/)
    const files = await check({ read: () => readTenant(qlik, { timeZone: 'UTC' }), retryMs: 0 })
    assert.equal(files.status.status, 'error')
  })
  it('no tasks at all means Qlik was not read, never that all is well', () => {
    const { qlik } = tenant({ 'v1/items': [item('app-a', 'Alpha')], 'scheduling/tasks': [] })
    assert.throws(() => readTenant(qlik, { timeZone: 'UTC' }), /no tasks read from Qlik/)
  })
  it('upper-cases run and reload statuses, and keeps the tenant zone', () => {
    const { qlik } = tenant({
      'v1/items': [item('app-a', 'Alpha')],
      'scheduling/tasks': [calTask('t1', 'app-a', run('2026-03-02T06:00:01Z', 'succeeded'))],
      'v1/reloads': [{ appId: 'app-a', status: 'failed', startTime: '2026-03-02T06:00:02Z' }],
    })
    const data = readTenant(qlik, { timeZone: 'Europe/Paris' })
    assert.equal(data.tasks[0].lastRun.status, 'SUCCEEDED')
    assert.deepEqual(data.reloads.get('app-a'), { at: '2026-03-02T06:00:02Z', status: 'FAILED' })
    assert.equal(data.apps.get('app-a'), 'Alpha')
    assert.equal(data.timeZone, 'Europe/Paris')
  })
  it('reads the runs of a task last run by hand, and of no other', () => {
    const { qlik, calls } = tenant({
      'v1/items': [],
      'scheduling/tasks': [
        calTask('t1', 'app-a', run('2026-03-02T08:40:00Z', 'SUCCEEDED', 'manual')),
        calTask('t2', 'app-b', run('2026-03-02T06:00:01Z')),
      ],
      'scheduling/tasks/t1/runs': [run('2026-03-02T08:40:00Z', 'SUCCEEDED', 'manual'), run('2026-02-27T06:00:01Z')],
    })
    const data = readTenant(qlik, { timeZone: 'UTC' })
    assert.equal(data.tasks[0].lastScheduledRun?.startedAt, '2026-02-27T06:00:01Z')
    assert.equal('lastScheduledRun' in data.tasks[1], false)
    assert.deepEqual(
      calls.filter((c) => c.path.endsWith('/runs')).map((c) => c.query),
      [{ limit: '20' }],
      'one page of the newest runs',
    )
  })
  it('a look-up that fails leaves the safe default: no scheduled run, no reload', () => {
    const { qlik } = tenant(
      {
        'v1/items': [],
        'scheduling/tasks': [calTask('t1', 'app-a', run('2026-03-02T08:40:00Z', 'SUCCEEDED', 'manual'))],
      },
      {
        fail: (path, query) => {
          if (path.endsWith('/runs') || query.appId) throw new Error('404')
        },
      },
    )
    const data = readTenant(qlik, { timeZone: 'UTC' })
    assert.equal(data.tasks[0].lastScheduledRun, null)
    assert.equal(data.reloads.size, 0)
  })
  it('asks for an app by itself only when its newest reload is not on the first page', () => {
    const reloads = [
      ...Array.from({ length: 100 }, (_, i) => ({ appId: 'app-a', status: 'SUCCEEDED', startTime: `2026-03-02T${i}` })),
      { appId: 'app-b', status: 'SUCCEEDED', startTime: '2026-02-01T06:00:00Z' },
    ]
    const { qlik, calls } = tenant({
      'v1/items': [],
      'scheduling/tasks': [calTask('t1', 'app-a'), calTask('t2', 'app-b')],
      'v1/reloads': reloads,
    })
    const data = readTenant(qlik, { timeZone: 'UTC' })
    assert.equal(data.reloads.get('app-b')?.at, '2026-02-01T06:00:00Z')
    assert.deepEqual(
      calls.filter((c) => c.path === 'v1/reloads').map((c) => c.query),
      [{ limit: '100' }, { appId: 'app-b', limit: '1' }],
    )
  })
})

describe('newestReloads', () => {
  it('takes page one newest first, then looks up only the apps missing from it', () => {
    const pageOne = [
      { appId: 'a', status: 'SUCCEEDED', startTime: '2026-12-08T09:00:00Z' },
      { appId: 'a', status: 'FAILED', startTime: '2026-12-08T08:00:00Z' },
    ]
    const asked = []
    const byApp = (id) => {
      asked.push(id)
      return id === 'b' ? { appId: 'b', status: 'SUCCEEDED', startTime: '2026-12-01T09:00:00Z' } : null
    }
    const out = newestReloads(pageOne, ['a', 'b', 'c'], byApp)
    assert.deepEqual(asked, ['b', 'c'])
    assert.equal(out.get('a')?.status, 'SUCCEEDED')
    assert.equal(out.get('b')?.at, '2026-12-01T09:00:00Z')
    assert.equal(out.has('c'), false)
  })
})

describe('lastScheduledRun', () => {
  it('skips hand runs; a chained run counts as scheduled', () => {
    const runs = [
      run('2026-11-25T11:31:37Z', 'SUCCEEDED', 'manual'),
      run('2026-11-25T08:00:02Z', 'FAILED', 'Revenue nightly'),
      run('2026-11-24T08:00:02Z'),
    ]
    assert.deepEqual(lastScheduledRun(runs), {
      startedAt: '2026-11-25T08:00:02Z',
      endedAt: '2026-11-25T08:00:02Z',
      status: 'FAILED',
      triggeredBy: 'Revenue nightly',
    })
    assert.equal(lastScheduledRun([runs[0]]), null)
  })
})
