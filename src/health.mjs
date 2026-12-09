// @ts-check
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PAGE, taskFacts } from './schedules.mjs'

/**
 * @typedef {object} Run
 * @property {string | null} startedAt
 * @property {string | null} endedAt
 * @property {string | null} status RUNNING, SUCCEEDED, FAILED (upper case here, whatever the API sent)
 * @property {string | null} triggeredBy "scheduler" for a calendar run, the parent task's name for a chained run, "manual"
 */

/**
 * A task as the check reads it: the schedule view's task facts, its app, and, when its last run was started by hand,
 * the newest run its schedule or chain started.
 * @typedef {Omit<import('./schedules.mjs').TaskFacts, 'lastRun'> & {
 *   appId: string | null, lastRun: Run | null, lastScheduledRun?: Run | null }} HealthTask
 */

/** @typedef {{ at: string | null, status: string | null }} Reload */

/**
 * @typedef {object} HealthData
 * @property {HealthTask[]} tasks
 * @property {Map<string, string>} apps App id to name, from the items list.
 * @property {Map<string, Reload>} reloads Each app's newest reload.
 * @property {string} timeZone Zone for tasks with none of their own, and for the times in findings.
 */

/** @typedef {'red' | 'amber' | 'info' | 'ok'} Level */
/** @typedef {{ kind: 'task' | 'read', level: Level, subject: string, text: string }} Finding */
/** @typedef {{ days: number[] | null, hours: number[], minutes: number[] }} Spec */

const MIN = 60e3
const HOUR = 60 * MIN
/** A task may start this late before its slot counts as missed. */
export const GRACE = 30 * MIN
/** A run still going after this long is stuck. */
export const RUN_LIMIT = 3 * HOUR
/** A run that starts this much before its slot still answers it. */
const EARLY = MIN
/** Days searched for a slot; every calendar the check understands repeats within a week. */
const LOOKBACK = 8
/** How long after the first moment a finding could change the check promises its file stays true. */
export const STALE_GRACE = 15 * MIN
/** The longest promise, so a tenant whose tasks run weekly still has its check re-run daily. */
export const MAX_PROMISE = 24 * HOUR
/** The promise after a failed read: try again soon. */
export const FAILED_PROMISE = 30 * MIN
/** Runs read for a task last run by hand, newest first, to find its newest scheduled run. */
export const RUNS = 20
const PENDING = new Set(['RUNNING', 'QUEUED', 'RELOADING', 'STARTED'])

// --- calendars ----------------------------------------------------------------------------------------------------

const ALL_HOURS = [...Array(24).keys()]
const RDAY = /** @type {Record<string, number>} */ ({ SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 })

/**
 * The RRULEs Qlik writes, as a spec. Anything else (an interval, a month day, an unknown day code) is null, and the
 * task reads amber: the check never guesses a calendar.
 * @param {string} rrule
 * @returns {Spec | null}
 */
export function rruleSpec(rrule) {
  /** @type {Record<string, string>} */
  const r = Object.fromEntries(
    String(rrule)
      .replace(/^RRULE:/, '')
      .split(';')
      .map((p) => /** @type {[string, string]} */ (p.split('='))),
  )
  if (Number(r.INTERVAL ?? 1) !== 1 || r.BYMONTHDAY || r.BYMONTH || r.BYSETPOS || r.COUNT || r.UNTIL) return null
  /** @param {string} v */
  const nums = (v) => v.split(',').map(Number)
  const days = r.BYDAY ? r.BYDAY.split(',').map((d) => RDAY[d] ?? -1) : null
  if (days?.includes(-1)) return null
  const minutes = nums(r.BYMINUTE ?? '0')
  if (r.FREQ === 'HOURLY') return { days, hours: ALL_HOURS, minutes }
  if (r.BYHOUR === undefined) return null
  if (r.FREQ === 'DAILY' || (r.FREQ === 'WEEKLY' && days)) return { days, hours: nums(r.BYHOUR), minutes }
  return null
}

/** @type {Map<string, Intl.DateTimeFormat>} */
const partsFormat = new Map()
/**
 * Wall-clock parts of an instant in a zone.
 * @param {number} ms
 * @param {string} tz
 */
function wall(ms, tz) {
  let f = partsFormat.get(tz)
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    })
    partsFormat.set(tz, f)
  }
  /** @type {Record<string, number>} */
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, Number(x.value)]))
  return {
    year: p.year ?? 0,
    month: p.month ?? 0,
    day: p.day ?? 0,
    hour: p.hour ?? 0,
    minute: p.minute ?? 0,
    second: p.second ?? 0,
  }
}

/**
 * The instant a wall-clock time in a zone happens. Two passes settle the offset across a clock change.
 * @param {number} y @param {number} mo @param {number} d @param {number} h @param {number} mi
 * @param {string} tz
 */
export function zoned(y, mo, d, h, mi, tz) {
  const guess = Date.UTC(y, mo - 1, d, h, mi)
  /** @param {number} ms */
  const offset = (ms) => {
    const p = wall(ms, tz)
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000
  }
  const first = guess - offset(guess)
  return guess - offset(first)
}

/**
 * Every slot of the specs on the day k days from today (negative for the past), in the zone.
 * @param {Spec[]} specs @param {string} tz @param {number} now @param {number} k
 */
function slotsOn(specs, tz, now, k) {
  const today = wall(now, tz)
  const date = new Date(Date.UTC(today.year, today.month - 1, today.day + k))
  const [y, mo, d, wd] = [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), date.getUTCDay()]
  const out = []
  for (const s of specs) {
    if (s.days && !s.days.includes(wd)) continue
    for (const h of s.hours) for (const mi of s.minutes) out.push(zoned(y, mo, d, h, mi, tz))
  }
  return out
}

/**
 * The most recent slot at or before now, or null if none in the lookback.
 * @param {Spec[]} specs @param {string} tz @param {number} now
 * @returns {number | null}
 */
export function lastDue(specs, tz, now) {
  for (let k = 0; k <= LOOKBACK; k++) {
    const past = slotsOn(specs, tz, now, -k).filter((t) => t <= now)
    if (past.length) return Math.max(...past)
  }
  return null
}

/**
 * The first slot after now, or null if none in the lookback.
 * @param {Spec[]} specs @param {string} tz @param {number} now
 * @returns {number | null}
 */
export function nextDue(specs, tz, now) {
  for (let k = 0; k <= LOOKBACK; k++) {
    const ahead = slotsOn(specs, tz, now, k).filter((t) => t > now)
    if (ahead.length) return Math.min(...ahead)
  }
  return null
}

// --- one task -----------------------------------------------------------------------------------------------------

/** @param {string | null | undefined} iso */
const at = (iso) => (iso ? Date.parse(iso) : null)
/** @param {Level} level @param {string} subject @param {string} text @returns {Omit<Finding, 'kind'>} */
const finding = (level, subject, text) => ({ level, subject, text })

/**
 * @typedef {object} TaskContext
 * @property {number} now
 * @property {string} timeZone
 * @property {string} [app] The app's name; the task's own name when the app can't be seen.
 * @property {HealthTask | null} [parent]
 * @property {string | null} [parentApp]
 * @property {Reload | null} [appReload] The app's newest reload.
 * @property {Reload | null} [parentReload] The parent app's newest reload.
 * @property {number} [grace]
 */

/** @param {string} timeZone */
const clockIn = (timeZone) => {
  const f = new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'short', hour: '2-digit', minute: '2-digit' })
  return (/** @type {number | null} */ ms) => (ms === null ? '?' : f.format(new Date(ms)).replace(',', ''))
}

/**
 * Did one task run when due and succeed? On a calendar, after a parent task, or neither (amber).
 * A failed run reads as recovered, not red, once the same app's newest reload succeeded after it started: a reload
 * outside the task never changes the task's last run, so without this the light stays red until the next slot.
 * @param {HealthTask} task
 * @param {TaskContext} ctx
 * @returns {Omit<Finding, 'kind'>}
 */
export function checkTask(task, ctx) {
  const when = clockIn(ctx.timeZone)
  const subject = ctx.app || task.name
  const run = task.lastRun
  if (!task.enabled) return finding('info', subject, 'task disabled')
  if (!run?.status || run.status === 'SUCCEEDED' || PENDING.has(run.status)) return keptSchedule(task, subject, ctx)
  const failed = `last run ${run.status.toLowerCase()} (${when(at(run.startedAt))})`
  const started = at(run.startedAt)
  const reloaded = at(ctx.appReload?.at)
  if (ctx.appReload?.status !== 'SUCCEEDED' || started === null || reloaded === null || reloaded <= started) {
    return finding('red', subject, failed)
  }
  // Recovered: the slots after the recovery still count, so a later missed slot is red as usual.
  const kept = keptSchedule(task, subject, ctx)
  return kept.level === 'ok' ? finding('ok', subject, `${failed}, recovered by a reload ${when(reloaded)}`) : kept
}

/**
 * @param {HealthTask} task @param {string} subject @param {TaskContext} ctx
 * @returns {Omit<Finding, 'kind'>}
 */
function keptSchedule(task, subject, ctx) {
  const { now, grace = GRACE } = ctx
  const when = clockIn(ctx.timeZone)
  if (task.recurrence) {
    const spec = rruleSpec(task.recurrence)
    if (!spec) return finding('amber', subject, `schedule not understood: ${task.recurrence}`)
    const due = lastDue([spec], task.timezone || ctx.timeZone, now)
    if (due === null) return finding('ok', subject, 'nothing due')
    // A task can't miss a slot that came before it existed.
    const created = at(task.createdAt)
    if (!task.lastRun && created !== null && due < created) {
      return finding('ok', subject, `new task, first run after ${when(created)}`)
    }
    return (
      slotRun(task, due, subject, ctx) ||
      (now < due + grace
        ? finding('ok', subject, `due ${when(due)}, waiting`)
        : finding('red', subject, `no run since due ${when(due)}`))
    )
  }
  if (task.parentId) {
    const { parent } = ctx
    if (!parent) return finding('amber', subject, 'runs after a task the check cannot see')
    const name = ctx.parentApp || 'its parent'
    // A disabled parent never starts the chain, and one that has never finished a run hasn't started it yet. A parent
    // still running is waiting; its own check turns red if it sticks.
    if (!parent.enabled) return finding('amber', subject, `runs after ${name}, whose task is disabled`)
    const p = parent.lastRun
    const ended = at(p?.endedAt)
    if (!p || ended === null) {
      return PENDING.has(p?.status ?? '')
        ? finding('ok', subject, `waiting for ${name} (running)`)
        : finding('amber', subject, `runs after ${name}, which has not finished a run`)
    }
    // The status the chain waits for: succeeded, failed, or any, which fires on whatever the parent's run ended with.
    const awaited = (task.parentStatus || 'succeeded').toUpperCase()
    if (awaited !== 'ANY' && p.status !== awaited) {
      // A parent that failed and was then put right by a reload of its app reads recovered, but the chain never fired,
      // so this task's app hasn't reloaded. It is due from the recovery: kept by its own run or a reload of its own app
      // since then, red once the grace passes. Otherwise the parent's own red carries it.
      const recovered = at(ctx.parentReload?.at)
      const parentStarted = at(p.startedAt) ?? ended
      if (
        awaited !== 'SUCCEEDED' ||
        ctx.parentReload?.status !== 'SUCCEEDED' ||
        recovered === null ||
        recovered <= parentStarted
      ) {
        return finding('ok', subject, `waiting for ${name}`)
      }
      const own = at(ctx.appReload?.at)
      if (ctx.appReload?.status === 'SUCCEEDED' && own !== null && own >= recovered) {
        return finding('ok', subject, `${name} recovered ${when(recovered)}, reloaded ${when(own)}`)
      }
      return (
        slotRun(task, recovered, subject, ctx) ||
        (now < recovered + grace
          ? finding('ok', subject, `due after ${name} was recovered, waiting`)
          : finding('red', subject, `did not run after ${name} was recovered (${when(recovered)})`))
      )
    }
    return (
      slotRun(task, ended, subject, ctx) ||
      (now < ended + grace
        ? finding('ok', subject, `due after ${name}, waiting`)
        : finding('red', subject, `did not run after ${name} (${when(ended)})`))
    )
  }
  return finding('amber', subject, 'starts on an event the check cannot read')
}

/**
 * A run that started at or after `since`: fine, still going, or stuck. Null when there is none.
 * @param {Run | null | undefined} run @param {number} since @param {string} subject @param {TaskContext} ctx
 */
function ranSince(run, since, subject, ctx) {
  const when = clockIn(ctx.timeZone)
  const started = at(run?.startedAt)
  if (!run || started === null || started < since - EARLY) return null
  if (PENDING.has(run.status ?? '')) {
    return ctx.now - started > RUN_LIMIT
      ? finding('red', subject, `still running since ${when(started)}`)
      : finding('ok', subject, `running since ${when(started)}`)
  }
  return finding('ok', subject, `ran ${when(started)}`)
}

/**
 * The run that answers a slot due at `since`, or null. A run started by hand doesn't keep the slot: the newest run the
 * schedule or chain started decides. If that one answered the slot, it was kept (and a failure since put right by hand
 * reads recovered, as for a reload). If not, the slot was missed and caught up by hand: amber, once the grace has passed.
 * @param {HealthTask} task @param {number} since @param {string} subject @param {TaskContext} ctx
 */
function slotRun(task, since, subject, ctx) {
  const { now, grace = GRACE } = ctx
  const when = clockIn(ctx.timeZone)
  const run = task.lastRun
  const own = ranSince(run, since, subject, ctx)
  if (!own || run?.triggeredBy !== 'manual' || own.level !== 'ok') return own
  const scheduled = task.lastScheduledRun
  const kept = scheduled ? ranSince(scheduled, since, subject, ctx) : null
  if (scheduled && kept) {
    const s = scheduled.status
    return s && s !== 'SUCCEEDED' && !PENDING.has(s)
      ? finding(
          'ok',
          subject,
          `run ${s.toLowerCase()} (${when(at(scheduled.startedAt))}), recovered by hand ${when(at(run.startedAt))}`,
        )
      : kept
  }
  if (now < since + grace) return null
  return finding('amber', subject, `missed, caught up by hand ${when(at(run.startedAt))}`)
}

// --- the tenant ---------------------------------------------------------------------------------------------------

/**
 * Every task's finding. Each task in the list is checked, so a task whose app isn't in the items list is never dropped:
 * it is checked under its own name and also read amber, because the read of apps may be short.
 * @param {HealthData} data
 * @param {{ now: number }} opts
 * @returns {Finding[]}
 */
export function evaluate({ tasks, apps, reloads, timeZone }, { now }) {
  const byId = new Map(tasks.map((t) => [t.id, t]))
  /** @param {HealthTask} t */
  const appName = (t) => (t.appId ? apps.get(t.appId) : undefined)
  /** @param {HealthTask} t */
  const reloadOf = (t) => (t.appId ? (reloads.get(t.appId) ?? null) : null)
  /** @type {Finding[]} */
  const out = []
  for (const task of tasks) {
    const parent = task.parentId ? (byId.get(task.parentId) ?? null) : null
    const app = appName(task)
    /** @type {TaskContext} */
    const ctx = { now, timeZone, appReload: reloadOf(task), parent }
    if (app) ctx.app = app
    if (parent) {
      ctx.parentApp = appName(parent) ?? parent.name
      ctx.parentReload = reloadOf(parent)
    }
    const f = checkTask(task, ctx)
    out.push(
      app || f.level !== 'ok'
        ? { kind: 'task', ...f }
        : { kind: 'task', level: 'amber', subject: f.subject, text: `${f.text}; its app is not in the apps list` },
    )
  }
  return out
}

/** @param {number} k @param {string} noun */
const count = (k, noun) => `${k} ${noun}${k === 1 ? '' : 's'}`

/**
 * The contract's status and the one line a person reads: error for any red, warn for amber with no red, ok otherwise.
 * The line counts and never names an app: a name can carry a client's. The names are in the detail file.
 * @param {Finding[]} findings
 * @returns {{ status: 'ok' | 'warn' | 'error', summary: string }}
 */
export function summarise(findings) {
  if (findings.some((f) => f.kind === 'read')) return { status: 'error', summary: 'cannot read Qlik' }
  /** @param {Level} level */
  const of = (level) => findings.filter((f) => f.level === level).length
  const [red, amber, info, ok] = [of('red'), of('amber'), of('info'), of('ok')]
  const tail = (amber ? ` · ${amber} to check` : '') + (info ? ` · ${info} disabled` : '')
  if (red) return { status: 'error', summary: `${red} of ${count(findings.length, 'task')} not current${tail}` }
  return { status: amber ? 'warn' : 'ok', summary: `${count(ok, 'task')} current${tail}` }
}

/**
 * The time the file stops being true: the first moment after now that a finding could change (a slot's grace runs out,
 * a run turns stuck, a chained task falls due), plus STALE_GRACE for the check to run again. At most MAX_PROMISE ahead.
 * @param {HealthData} data
 * @param {number} now
 */
export function staleAfter({ tasks, timeZone }, now) {
  const byId = new Map(tasks.map((t) => [t.id, t]))
  /** @type {number[]} */
  const points = []
  for (const t of tasks) {
    if (!t.enabled) continue
    const started = at(t.lastRun?.startedAt)
    if (started !== null && PENDING.has(t.lastRun?.status ?? '')) points.push(started + RUN_LIMIT)
    const spec = t.recurrence ? rruleSpec(t.recurrence) : null
    if (spec) {
      const tz = t.timezone || timeZone
      for (const slot of [lastDue([spec], tz, now), nextDue([spec], tz, now)])
        if (slot !== null) points.push(slot + GRACE)
    }
    const ended = at(byId.get(t.parentId ?? '')?.lastRun?.endedAt)
    if (ended !== null) points.push(ended + GRACE)
  }
  const first = Math.min(now + MAX_PROMISE, ...points.filter((p) => p > now))
  return first + STALE_GRACE
}

/** @param {number} ms */
const iso = (ms) => new Date(ms).toISOString()

/**
 * The status file (status file contract v1) and its detail file, for one check.
 * @param {{ findings: Finding[], tasks: number }} result
 * @param {{ lastRun: number, writtenAt: number, staleAfter: number }} times
 */
export function statusFiles({ findings, tasks }, { lastRun, writtenAt, staleAfter }) {
  const head = {
    schema: 1,
    ...summarise(findings),
    last_run: iso(lastRun),
    written_at: iso(writtenAt),
    stale_after: iso(staleAfter),
  }
  return { status: { ...head, detail: 'detail.json' }, detail: { ...head, tasks, findings } }
}

/**
 * One check: read Qlik (retrying a failed read once), then take the time, because the read can take a while, then
 * evaluate. A read that fails is error, never ok (contract rule 2).
 * @param {{ read: () => HealthData | Promise<HealthData>, clock?: () => number, retryMs?: number }} opts
 */
export async function check({ read, clock = Date.now, retryMs = 30e3 }) {
  /** @type {HealthData} */
  let data
  try {
    try {
      data = await read()
    } catch {
      await new Promise((r) => setTimeout(r, retryMs))
      data = await read()
    }
  } catch (e) {
    const now = clock()
    const text = String(/** @type {Error} */ (e).message).split('\n')[0] ?? ''
    /** @type {Finding[]} */
    const findings = [{ kind: 'read', level: 'red', subject: 'Qlik', text: `cannot read Qlik: ${text}` }]
    return { data: null, ...statusFiles({ findings, tasks: 0 }, times(now, clock(), now + FAILED_PROMISE)) }
  }
  const now = clock()
  const findings = evaluate(data, { now })
  return {
    data,
    ...statusFiles({ findings, tasks: data.tasks.length }, times(now, clock(), staleAfter(data, now))),
  }
}

/**
 * The same files stamped at `real`, for a check judged on a fixed clock (`QCT_NOW`, the demo): `last_run` and
 * `written_at` become `real`, and `stale_after` keeps the promised interval after it. A reader on the real clock then
 * judges the file by its status, not by the age of the fixed clock.
 * @param {{ status: any, detail: any }} files
 * @param {number} real
 */
export function restamp({ status, detail }, real) {
  const promise = Date.parse(status.stale_after) - Date.parse(status.last_run)
  const head = { last_run: iso(real), written_at: iso(real), stale_after: iso(real + promise) }
  return { status: { ...status, ...head }, detail: { ...detail, ...head } }
}

/** @param {number} lastRun @param {number} writtenAt @param {number} stale */
const times = (lastRun, writtenAt, stale) => ({ lastRun, writtenAt, staleAfter: stale })

/**
 * Writes detail.json, then status.json, each to a temporary file in the same folder renamed over the old one, so a
 * reader never sees half a file. Reporting never breaks the job: a failed write warns and returns false.
 * @param {string} dir
 * @param {{ status: object, detail: object }} files
 * @param {(line: string) => void} [warn]
 */
export function writeStatus(dir, { status, detail }, warn = (line) => console.error(line)) {
  const temps = []
  try {
    mkdirSync(dir, { recursive: true })
    for (const [name, body] of /** @type {const} */ ([
      ['detail.json', detail],
      ['status.json', status],
    ])) {
      const temp = join(dir, `.${name}.${process.pid}.tmp`)
      temps.push(temp)
      writeFileSync(temp, `${JSON.stringify(body, null, 2)}\n`)
      renameSync(temp, join(dir, name))
    }
    return true
  } catch (e) {
    for (const t of temps) rmSync(t, { force: true })
    warn(`health: could not write the status file: ${/** @type {Error} */ (e).message}`)
    return false
  }
}

// --- reading Qlik -------------------------------------------------------------------------------------------------

/** @param {any} run @returns {Run} */
const runOf = (run) => ({
  startedAt: run.startedAt ?? null,
  endedAt: run.endedAt ?? null,
  status: typeof run.status === 'string' ? run.status.toUpperCase() : null,
  triggeredBy: run.triggeredBy ?? null,
})

/**
 * A task's newest run its schedule or chain started, from its runs, newest first.
 * @param {any[]} runs
 * @returns {Run | null}
 */
export function lastScheduledRun(runs) {
  const r = runs.find((x) => x?.triggeredBy && x.triggeredBy !== 'manual')
  return r ? runOf(r) : null
}

/**
 * The newest reload of each app in appIds. pageOne is the tenant's newest reloads, newest first; an app missing from
 * it is asked for by itself, so a failed task's later recovery is never lost off page one.
 * @param {any[]} pageOne
 * @param {string[]} appIds
 * @param {(id: string) => any} byApp The app's newest reload, or null.
 * @returns {Map<string, Reload>}
 */
export function newestReloads(pageOne, appIds, byApp) {
  /** @type {Map<string, any>} */
  const raw = new Map()
  for (const r of pageOne) if (r?.appId && !raw.has(r.appId)) raw.set(r.appId, r)
  for (const id of appIds) {
    if (raw.has(id)) continue
    const r = byApp(id)
    if (r) raw.set(id, r)
  }
  return new Map(
    [...raw].map(([id, r]) => [
      id,
      { at: r.startTime ?? null, status: typeof r.status === 'string' ? r.status.toUpperCase() : null },
    ]),
  )
}

/**
 * One page of a list, for look-ups that need only the newest records.
 * @param {import('./qlik.mjs').Qlik} qlik @param {string} path @param {Record<string, string>} query
 * @returns {any[]}
 */
function firstPage(qlik, path, query) {
  return qlik.all(path, query, { pages: 1 })
}

/**
 * Reads what the check needs, read-only: every app and every task (every page of each), the newest reloads, and for a
 * task last run by hand its recent runs. No tasks at all means Qlik wasn't read, not that all is well, so it throws.
 * @param {import('./qlik.mjs').Qlik} qlik
 * @param {{ timeZone: string }} opts
 * @returns {HealthData}
 */
export function readTenant(qlik, { timeZone }) {
  const items = qlik.all('v1/items', { resourceType: 'app', limit: String(PAGE) })
  const raw = qlik.all('scheduling/tasks', { limit: String(PAGE) })
  if (!raw.length) throw new Error('no tasks read from Qlik')
  const apps = new Map(items.map((i) => [i.resourceAttributes?.id, i.name]))
  const appIds = [...new Set(raw.map((t) => t.resourceId).filter(Boolean))]
  const reloads = newestReloads(firstPage(qlik, 'v1/reloads', { limit: String(PAGE) }), appIds, (id) => {
    try {
      return firstPage(qlik, 'v1/reloads', { appId: id, limit: '1' })[0] ?? null
    } catch {
      return null // an app with no reload yet can answer 404; it then has no recovery to count
    }
  })
  const tasks = raw.map((t) => {
    const f = taskFacts(t)
    /** @type {HealthTask} */
    const task = { ...f, appId: t.resourceId ?? null, lastRun: f.lastRun ? runOf(f.lastRun) : null }
    if (task.lastRun?.triggeredBy === 'manual') {
      try {
        task.lastScheduledRun = lastScheduledRun(
          firstPage(qlik, `scheduling/tasks/${t.id}/runs`, { limit: String(RUNS) }),
        )
      } catch {
        task.lastScheduledRun = null // unknown: a missed slot caught up by hand then reads amber, never ok
      }
    }
    return task
  })
  return { tasks, apps, reloads, timeZone }
}

/**
 * The findings as lines, worst first, then the status. Colour only when asked, for a terminal.
 * @param {{ status: any, detail: any }} files
 * @param {{ tenant: string, timeZone: string, color?: boolean }} opts
 */
export function formatReport({ detail }, { tenant, timeZone, color = false }) {
  const order = { red: 0, amber: 1, info: 2, ok: 3 }
  const paint = /** @type {Record<string, string>} */ ({ red: '31', amber: '33', info: '90', ok: '' })
  /** @type {Finding[]} */
  const findings = [...detail.findings].sort(
    (/** @type {Finding} */ a, /** @type {Finding} */ b) =>
      order[a.level] - order[b.level] || a.subject.localeCompare(b.subject),
  )
  const width = Math.max(0, ...findings.map((f) => f.subject.length))
  const lines = findings.map((f) => {
    const line = `${f.level.padEnd(5)}  ${f.subject.padEnd(width)}  ${f.text}`
    const code = paint[f.level]
    return color && code ? `\x1b[${code}m${line}\x1b[0m` : line
  })
  const until = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
    .format(new Date(detail.stale_after))
    .replace(',', '')
  return [
    ...lines,
    '',
    `${tenant}: ${detail.status} · ${detail.summary}`,
    `Stale after ${until} unless checked again. Times ${timeZone}.`,
  ].join('\n')
}
