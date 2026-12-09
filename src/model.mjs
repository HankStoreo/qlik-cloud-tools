// @ts-check
// Model check: how an app's tables join. In Qlik every field name two tables share is a join, so the check lists
// every shared name and finds what goes wrong with them: synthetic keys (tables sharing more than one field),
// circular references (tables joined two ways), and joins nobody meant (a shared field not declared in a design, or
// not named like a key). Read-only: the model comes from the app's data model metadata through qlik-cli.
import { PAGE } from './schedules.mjs'

/**
 * One table of a model, after system tables and fields are dropped and synthetic keys are undone.
 * @typedef {object} Table
 * @property {string} table
 * @property {number} rows
 * @property {string[]} fields
 * @property {boolean} [loose] Qlik made the table loosely coupled, which it does to break a circular reference.
 */

/**
 * @typedef {object} Model
 * @property {string} app The app's ID.
 * @property {string} name The app's name.
 * @property {Table[]} tables
 */

/**
 * Proposed data: new tables, and fields added to existing ones, each saying which shared fields it means to join on.
 * @typedef {object} Design
 * @property {{ table: string, fields: string[], joins?: string[], key?: string, rows?: number }[]} [new]
 * @property {{ table: string, fields: string[], joins?: string[] }[]} [extend]
 * @property {string} [keyPattern]
 */

/**
 * @typedef {object} Finding
 * @property {'unintended' | 'synthetic' | 'circular' | 'island' | 'empty' | 'read'} kind
 * @property {'error' | 'warn' | 'info'} level
 * @property {string[]} tables
 * @property {string[]} fields
 * @property {string} text
 */

/**
 * @typedef {object} Result
 * @property {string} app
 * @property {string} name
 * @property {'ok' | 'warn' | 'error' | 'empty'} status
 * @property {number} tables
 * @property {{ field: string, tables: string[] }[]} joins
 * @property {Finding[]} findings
 * @property {string} summary
 */

const SYN_TABLE = /^\$Syn \d+ Table$/
const SYN_FIELD = /^\$Syn \d+$/

/** @param {unknown} v @returns {any[]} */
const arr = (v) => (Array.isArray(v) ? v : [])

/** @param {string[]} xs */
export const andList = (xs) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`)

/**
 * The model from `GET /api/v1/apps/{id}/data/metadata`. Qlik lists a synthetic key as a `$Syn n Table` holding the
 * shared fields, with a `$Syn n` field linking it to the tables that share them; this puts the shared fields back in
 * those tables, so a model reads the same whichever way the key was stored.
 * @param {unknown} meta
 * @param {{ app: string, name: string }} who
 * @returns {Model}
 */
export function modelFromMetadata(meta, { app, name }) {
  if (typeof meta !== 'object' || meta === null) throw new Error('the data model metadata is not an object')
  const m = /** @type {any} */ (meta)
  /** @type {Map<string, Table>} */
  const tables = new Map()
  for (const t of arr(m.tables)) {
    if (t?.is_system || typeof t?.name !== 'string' || SYN_TABLE.test(t.name)) continue
    tables.set(t.name, {
      table: t.name,
      rows: Number(t.no_of_rows) || 0,
      fields: [],
      ...(t.is_loose ? { loose: true } : {}),
    })
  }
  /** @type {Map<string, string[]>} fields held by each synthetic key table */
  const synFields = new Map()
  // A $Syn link field is kept even if marked as a system field, or the fields it carries would be lost.
  const fields = arr(m.fields).filter((f) => typeof f?.name === 'string' && (!f.is_system || SYN_FIELD.test(f.name)))
  for (const f of fields) {
    if (SYN_FIELD.test(f.name)) continue
    for (const src of arr(f.src_tables)) {
      if (SYN_TABLE.test(src)) synFields.set(src, [...(synFields.get(src) ?? []), f.name])
      else tables.get(src)?.fields.push(f.name)
    }
  }
  for (const f of fields.filter((x) => SYN_FIELD.test(x.name))) {
    const src = arr(f.src_tables)
    const held = synFields.get(src.find((s) => SYN_TABLE.test(s))) ?? []
    for (const s of src) tables.get(s)?.fields.push(...held)
  }
  return { app, name, tables: [...tables.values()] }
}

/**
 * A model from a file: one saved by `--save-model`, or the metadata JSON as Qlik returns it.
 * @param {unknown} raw
 * @param {string} fallbackName Used when the file names no app.
 * @returns {Model}
 */
export function parseModel(raw, fallbackName) {
  const m = /** @type {any} */ (raw)
  if (typeof m !== 'object' || m === null || !Array.isArray(m.tables))
    throw new Error('a model file needs a "tables" list')
  if (Array.isArray(m.fields)) return modelFromMetadata(m, { app: fallbackName, name: fallbackName })
  const tables = m.tables.map((/** @type {any} */ t, /** @type {number} */ i) => {
    if (typeof t?.table !== 'string' || !Array.isArray(t.fields))
      throw new Error(`tables[${i}] needs "table" and "fields"`)
    return {
      table: t.table,
      rows: Number(t.rows) || 0,
      fields: t.fields.map(String),
      ...(t.loose ? { loose: true } : {}),
    }
  })
  return { app: String(m.app ?? fallbackName), name: String(m.name ?? m.app ?? fallbackName), tables }
}

/**
 * @typedef {Table & { status: 'existing' | 'extended' | 'new', added: string[], joins: string[], key?: string }} Placed
 */

/**
 * @param {Table[]} model
 * @param {Design | undefined} design
 * @returns {Placed[]}
 */
function place(model, design) {
  /** @type {Placed[]} */
  const tables = model.map((t) => ({ ...t, fields: [...t.fields], status: 'existing', added: [], joins: [] }))
  for (const x of design?.extend ?? []) {
    const t = tables.find((e) => e.table === x.table)
    if (!t) throw new Error(`design: extend names ${x.table}, which is not in the model`)
    Object.assign(t, { status: 'extended', added: x.fields, joins: x.joins ?? [], fields: [...t.fields, ...x.fields] })
  }
  for (const n of design?.new ?? []) {
    if (tables.some((e) => e.table === n.table)) throw new Error(`design: new table ${n.table} is already in the model`)
    tables.push({
      table: n.table,
      rows: n.rows ?? 0,
      fields: n.fields,
      status: 'new',
      added: n.fields,
      joins: n.joins ?? [],
      ...(n.key ? { key: n.key } : {}),
    })
  }
  return tables
}

/**
 * Checks a design file's shape, so a typo fails loudly instead of checking nothing.
 * @param {unknown} raw
 * @returns {Design}
 */
export function parseDesign(raw) {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('design must be a JSON object')
  const d = /** @type {any} */ (raw)
  const strings = (/** @type {unknown} */ v) => Array.isArray(v) && v.every((s) => typeof s === 'string' && s !== '')
  for (const part of ['new', 'extend']) {
    if (d[part] === undefined) continue
    if (!Array.isArray(d[part])) throw new Error(`design.${part} must be a list of tables`)
    d[part].forEach((/** @type {any} */ t, /** @type {number} */ i) => {
      const at = `design.${part}[${i}]`
      if (typeof t?.table !== 'string' || t.table === '') throw new Error(`${at}.table must name a table`)
      if (!strings(t.fields) || t.fields.length === 0) throw new Error(`${at}.fields must list field names`)
      if (t.joins !== undefined && !strings(t.joins)) throw new Error(`${at}.joins must list field names`)
    })
  }
  if (d.keyPattern !== undefined) keyRegex(d.keyPattern)
  return d
}

/**
 * @param {unknown} pattern
 * @returns {RegExp}
 */
export function keyRegex(pattern) {
  if (typeof pattern !== 'string' || pattern === '') throw new Error('the key pattern must be a regular expression')
  try {
    return new RegExp(pattern)
  } catch {
    throw new Error(`the key pattern is not a regular expression: ${pattern}`)
  }
}

const RANK = { error: 0, warn: 1, info: 2 }

/**
 * Every join in the model and what is wrong with them. With a design, problems that involve a new or extended
 * table are errors and the rest are warnings (already in the model, not caused by the design); without one, every
 * synthetic key, circular reference or unintended join is an error.
 * @param {Model} model
 * @param {{ design?: Design | undefined, keyPattern?: string | undefined }} [opts]
 * @returns {Result}
 */
export function checkModel(model, { design, keyPattern = design?.keyPattern } = {}) {
  const tables = place(model.tables, design)
  if (tables.length === 0) {
    return {
      app: model.app,
      name: model.name,
      status: 'empty',
      tables: 0,
      joins: [],
      findings: [
        {
          kind: 'empty',
          level: 'info',
          tables: [],
          fields: [],
          text: 'no data model: the app has not been reloaded, or Qlik keeps no model for it',
        },
      ],
      summary: 'no data model',
    }
  }
  const isNew = (/** @type {Placed} */ t) => t.status !== 'existing'
  // A problem is the design's when it runs through a field the design adds (every field of a new table is added).
  const touches = (/** @type {Placed[]} */ ts, /** @type {string[]} */ fs) =>
    ts.some((t) => fs.some((f) => t.added.includes(f)))
  /** @param {string} f */
  const fieldsOf = (f) => (f.startsWith('\u0000syn') ? /** @type {string[]} */ (synthetic[Number(f.slice(4))]) : [f])
  /** @param {boolean} touchesNew @returns {'error' | 'warn'} */
  const level = (touchesNew) => (design && !touchesNew ? 'warn' : 'error')
  /** @type {Map<string, Placed[]>} */
  const byField = new Map()
  for (const t of tables) for (const f of new Set(t.fields)) byField.set(f, [...(byField.get(f) ?? []), t])
  const shared = [...byField].filter(([, ts]) => ts.length > 1)
  /** @type {Finding[]} */
  const findings = []

  // Joins nobody meant: a new field that meets an existing name, or a shared field not named like a key.
  const flagged = new Set()
  for (const t of tables.filter(isNew)) {
    for (const f of t.added) {
      const others = /** @type {Placed[]} */ (byField.get(f)).filter((o) => o !== t)
      if (!others.length || t.joins.includes(f) || t.key === f) continue
      flagged.add(f)
      findings.push({
        kind: 'unintended',
        level: 'error',
        tables: [t.table, ...others.map((o) => o.table)],
        fields: [f],
        text: `${t.table}.${f} joins ${andList(others.map((o) => o.table))}, and the design does not declare that join. Rename the field, or add it to "joins".`,
      })
    }
  }
  if (keyPattern) {
    const re = keyRegex(keyPattern)
    for (const [f, ts] of shared) {
      if (re.test(f) || flagged.has(f)) continue
      findings.push({
        kind: 'unintended',
        level: level(touches(ts, [f])),
        tables: ts.map((t) => t.table),
        fields: [f],
        text: `${andList(ts.map((t) => t.table))} join on ${f}, which is not named like a key. Rename it if the join is not meant.`,
      })
    }
  }

  // Synthetic keys: each set of two or more fields that tables share, with every table that holds all of them.
  /** @type {Map<string, string[]>} */
  const groups = new Map()
  for (let i = 0; i < tables.length; i++) {
    for (let j = i + 1; j < tables.length; j++) {
      const a = /** @type {Placed} */ (tables[i])
      const s = [...new Set(a.fields)].filter((f) => /** @type {Placed} */ (tables[j]).fields.includes(f))
      if (s.length > 1) groups.set([...s].sort().join('\n'), [...s].sort())
    }
  }
  const synthetic = [...groups.values()].sort((a, b) => b.length - a.length || a.join().localeCompare(b.join()))
  for (const fs of synthetic) {
    const ts = tables.filter((t) => fs.every((f) => t.fields.includes(f)))
    findings.push({
      kind: 'synthetic',
      level: level(touches(ts, fs)),
      tables: ts.map((t) => t.table),
      fields: fs,
      text: `Synthetic key: ${andList(ts.map((t) => t.table))} share ${andList(fs)}. Keep one join and rename or drop the rest.`,
    })
  }

  // Circular references: each synthetic key becomes one link, as Qlik builds it; then any shared field that joins
  // tables already joined another way closes a loop. Links touching new tables come last, so a loop is blamed on them.
  /** @type {{ name: string, fields: Set<string>, from: Placed[] }[]} */
  const nodes = tables.map((t) => ({ name: t.table, fields: new Set(t.fields), from: [t] }))
  synthetic.forEach((fs, i) => {
    const members = nodes.filter((n) => fs.every((f) => n.fields.has(f)))
    if (members.length < 2) return
    const link = `\u0000syn${i}`
    for (const n of members) {
      for (const f of fs) n.fields.delete(f)
      n.fields.add(link)
    }
    nodes.push({ name: link, fields: new Set([...fs, link]), from: members.flatMap((n) => n.from) })
  })
  const label = (/** @type {string} */ f) => {
    const i = Number(f.slice(4))
    return f.startsWith('\u0000syn') ? `the synthetic key on ${andList(/** @type {string[]} */ (synthetic[i]))}` : f
  }
  /** @type {Map<string, typeof nodes>} */
  const holders = new Map()
  for (const n of nodes) for (const f of n.fields) holders.set(f, [...(holders.get(f) ?? []), n])
  const links = [...holders]
    .filter(([, ns]) => ns.length > 1)
    .map(([f, ns]) => ({
      f,
      ns,
      isNew: touches(
        ns.flatMap((n) => n.from),
        fieldsOf(f),
      ),
    }))
    .sort((a, b) => Number(a.isNew) - Number(b.isNew))
  const parent = new Map(nodes.map((n) => [n, n]))
  /** @param {(typeof nodes)[number]} n @returns {(typeof nodes)[number]} */
  const find = (n) => (parent.get(n) === n ? n : find(/** @type {any} */ (parent.get(n))))
  const inLoop = new Set()
  for (const { f, ns, isNew: touchesNew } of links) {
    const roots = ns.map(find)
    if (new Set(roots).size < roots.length) {
      const ts = [...new Set(ns.flatMap((n) => n.from))]
      for (const t of ts) inLoop.add(t.table)
      const loose = ts.filter((t) => t.loose).map((t) => t.table)
      findings.push({
        kind: 'circular',
        level: level(touchesNew),
        tables: ts.map((t) => t.table),
        fields: fieldsOf(f),
        text: `Circular reference: ${label(f)} joins ${andList(ts.map((t) => t.table))}, already joined another way.${loose.length ? ` Qlik made ${andList(loose)} loosely coupled.` : ''}`,
      })
    }
    for (const r of roots) parent.set(r, /** @type {any} */ (roots[0]))
  }
  for (const t of tables.filter((x) => x.loose && !inLoop.has(x.table))) {
    findings.push({
      kind: 'circular',
      level: level(false),
      tables: [t.table],
      fields: [],
      text: `Qlik made ${t.table} loosely coupled, which it does to break a circular reference.`,
    })
  }
  if (tables.length > 1) {
    for (const t of tables.filter((x) => !x.fields.some((f) => /** @type {Placed[]} */ (byField.get(f)).length > 1))) {
      findings.push({
        kind: 'island',
        level: 'info',
        tables: [t.table],
        fields: [],
        text: `${t.table} joins nothing.`,
      })
    }
  }

  findings.sort((a, b) => RANK[a.level] - RANK[b.level])
  const status = findings.some((f) => f.level === 'error')
    ? 'error'
    : findings.some((f) => f.level === 'warn')
      ? 'warn'
      : 'ok'
  const joins = shared.map(([field, ts]) => ({ field, tables: ts.map((t) => t.table) }))
  return {
    app: model.app,
    name: model.name,
    status,
    tables: tables.length,
    joins,
    findings,
    summary: summarise(tables.length, joins.length, findings),
  }
}

/**
 * @param {number} n
 * @param {string} one
 * @param {string} [many]
 */
const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/**
 * @param {number} tables
 * @param {number} joins
 * @param {Finding[]} findings
 */
function summarise(tables, joins, findings) {
  const n = (/** @type {Finding['kind']} */ k) => findings.filter((f) => f.kind === k && f.level !== 'info').length
  return [
    count(tables, 'table'),
    count(joins, 'join'),
    n('synthetic') && count(n('synthetic'), 'synthetic key'),
    n('circular') && count(n('circular'), 'circular reference'),
    n('unintended') && count(n('unintended'), 'unintended join'),
  ]
    .filter(Boolean)
    .join(' · ')
}

/**
 * Every app in the tenant, as `{ id, name }`.
 * @param {import('./qlik.mjs').Qlik} qlik
 * @returns {{ id: string, name: string }[]}
 */
export function listApps(qlik) {
  return qlik
    .all('v1/items', { resourceType: 'app', limit: String(PAGE) })
    .map((i) => ({ id: String(i.resourceAttributes?.id ?? i.resourceId ?? ''), name: String(i.name ?? '') }))
    .filter((a) => a.id)
}

/**
 * The apps asked for, each by ID or by exact name.
 * @param {{ id: string, name: string }[]} apps
 * @param {string[]} wanted
 */
export function pickApps(apps, wanted) {
  return wanted.map((w) => {
    const byId = apps.find((a) => a.id === w)
    if (byId) return byId
    const named = apps.filter((a) => a.name === w)
    if (named.length === 1) return /** @type {{ id: string, name: string }} */ (named[0])
    if (named.length > 1)
      throw new Error(`${named.length} apps are called "${w}"; use an ID: ${named.map((a) => a.id).join(', ')}`)
    throw new Error(`no app "${w}" in the tenant (by ID or exact name)`)
  })
}

/**
 * One app's model, read through qlik-cli.
 * @param {import('./qlik.mjs').Qlik} qlik
 * @param {{ id: string, name: string }} app
 * @returns {Model}
 */
export function readModel(qlik, app) {
  const meta = qlik.json('raw', 'get', `v1/apps/${encodeURIComponent(app.id)}/data/metadata`, '--raw')
  return modelFromMetadata(meta, { app: app.id, name: app.name })
}

/**
 * Reads and checks each app; an app that can't be read is an error result, and the rest still run.
 * @param {{ id: string, name: string }[]} apps
 * @param {(app: { id: string, name: string }) => Model} read
 * @param {{ design?: Design | undefined, keyPattern?: string | undefined }} [opts]
 * @returns {Result[]}
 */
export function checkApps(apps, read, opts = {}) {
  return apps.map((app) => {
    let model
    try {
      model = read(app)
    } catch (e) {
      return {
        app: app.id,
        name: app.name,
        status: 'error',
        tables: 0,
        joins: [],
        findings: [
          {
            kind: 'read',
            level: 'error',
            tables: [],
            fields: [],
            // The wrapper's message repeats the qlik-cli command; the reason after it is what a reader needs.
            text: `cannot read its data model: ${/** @type {Error} */ (e).message.replace(/^qlik .* failed: (Error: )?/, '')}`,
          },
        ],
        summary: 'cannot read',
      }
    }
    return checkModel(model, opts)
  })
}

/**
 * Findings first, worst first, one line each; apps with nothing to say get one `ok` line; then one line for the run.
 * The last line counts apps and never names one when more than one was checked, because a name can carry a client's.
 * @param {Result[]} results
 * @param {{ tenant: string, color?: boolean }} opts
 */
export function formatReport(results, { tenant, color = false }) {
  const paint = /** @type {Record<string, string>} */ ({ error: '31', warn: '33', info: '90', ok: '' })
  /** @type {{ level: string, subject: string, text: string }[]} */
  const rows = results.flatMap((r) =>
    r.findings.length
      ? r.findings.map((f) => ({ level: f.level, subject: r.name || r.app, text: f.text }))
      : [{ level: 'ok', subject: r.name || r.app, text: `${r.summary}, no problems` }],
  )
  const order = /** @type {Record<string, number>} */ ({ error: 0, warn: 1, info: 2, ok: 3 })
  rows.sort((a, b) => (order[a.level] ?? 0) - (order[b.level] ?? 0) || a.subject.localeCompare(b.subject))
  const width = Math.max(0, ...rows.map((r) => r.subject.length))
  const lines = rows.map((r) => {
    const line = `${r.level.padEnd(5)}  ${r.subject.padEnd(width)}  ${r.text}`
    const code = paint[r.level]
    return color && code ? `\x1b[${code}m${line}\x1b[0m` : line
  })
  return [...lines, '', overall(results, tenant)].join('\n')
}

/**
 * @param {Result[]} results
 * @param {string} tenant
 */
export function overall(results, tenant) {
  const status = results.some((r) => r.status === 'error')
    ? 'error'
    : results.some((r) => r.status === 'warn')
      ? 'warn'
      : 'ok'
  if (results.length === 1) {
    const r = /** @type {Result} */ (results[0])
    return `${r.name || r.app}: ${r.status === 'empty' ? 'ok' : r.status} · ${r.summary}`
  }
  const n = (/** @type {(r: Result) => boolean} */ p) => results.filter(p).length
  const problems = n((r) => (r.status === 'error' || r.status === 'warn') && r.summary !== 'cannot read')
  return [
    `${tenant}: ${status}`,
    count(results.length, 'app'),
    `${problems} with problems`,
    n((r) => r.summary === 'cannot read') && `${n((r) => r.summary === 'cannot read')} not read`,
    n((r) => r.status === 'empty') && `${n((r) => r.status === 'empty')} with no model`,
  ]
    .filter(Boolean)
    .join(' · ')
}

/**
 * The exit status for a run: 1 when any app has an error (including one that could not be read), else 0.
 * @param {Result[]} results
 */
export const exitCode = (results) => (results.some((r) => r.status === 'error') ? 1 : 0)
