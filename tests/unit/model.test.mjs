import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  andList,
  checkApps,
  checkModel,
  exitCode,
  formatReport,
  keyRegex,
  listApps,
  modelFromMetadata,
  overall,
  parseDesign,
  parseModel,
  pickApps,
  readModel,
} from '../../src/model.mjs'

/** A model from `{ table: [fields] }`, with invented row counts. */
const model = (tables, extra = {}) => ({
  app: 'app-1',
  name: 'Sales',
  tables: Object.entries(tables).map(([table, fields]) => ({ table, rows: 10, fields, ...(extra[table] ?? {}) })),
})
const byLevel = (a, b) =>
  ['error', 'warn', 'info'].indexOf(a.split(' ')[0]) - ['error', 'warn', 'info'].indexOf(b.split(' ')[0])
const kinds = (r) => r.findings.map((f) => `${f.level} ${f.kind}`)

describe('modelFromMetadata', () => {
  it('drops system tables and fields and keeps row counts and loose tables', () => {
    const m = modelFromMetadata(
      {
        tables: [
          { name: 'Orders', no_of_rows: 5 },
          { name: 'Customers', no_of_rows: 2, is_loose: true },
          { name: '$$SysTable 1', is_system: true },
        ],
        fields: [
          { name: 'CustomerID', src_tables: ['Orders', 'Customers'] },
          { name: 'Amount', src_tables: ['Orders'] },
          { name: '$Field', src_tables: ['$$SysTable 1'], is_system: true },
          { name: 'Stray', src_tables: ['NotATable'] },
        ],
      },
      { app: 'a', name: 'A' },
    )
    assert.deepEqual(m, {
      app: 'a',
      name: 'A',
      tables: [
        { table: 'Orders', rows: 5, fields: ['CustomerID', 'Amount'] },
        { table: 'Customers', rows: 2, fields: ['CustomerID'], loose: true },
      ],
    })
  })
  it('puts the fields of a synthetic key table back into the tables that share them', () => {
    const m = modelFromMetadata(
      {
        tables: [{ name: 'Sales' }, { name: 'Budget' }, { name: '$Syn 1 Table' }],
        fields: [
          { name: 'Region', src_tables: ['$Syn 1 Table'] },
          { name: 'Month', src_tables: ['$Syn 1 Table'] },
          { name: '$Syn 1', src_tables: ['Sales', 'Budget', '$Syn 1 Table'], is_system: true },
          { name: 'Revenue', src_tables: ['Sales'] },
        ],
      },
      { app: 'a', name: 'A' },
    )
    assert.deepEqual(
      m.tables.map((t) => `${t.table}: ${t.fields.join(', ')}`),
      ['Sales: Revenue, Region, Month', 'Budget: Region, Month'],
    )
    assert.equal(checkModel(m).findings[0].kind, 'synthetic')
  })
  it('reads missing lists as an empty model, and refuses a non-object', () => {
    assert.deepEqual(modelFromMetadata({}, { app: 'a', name: 'A' }).tables, [])
    assert.throws(() => modelFromMetadata(null, { app: 'a', name: 'A' }), /not an object/)
    assert.equal(
      modelFromMetadata({ tables: [{ name: 'T', no_of_rows: 'x' }] }, { app: 'a', name: 'A' }).tables[0].rows,
      0,
    )
  })
})

describe('checkModel', () => {
  it('a star schema is ok: every join listed, nothing wrong', () => {
    const r = checkModel(
      model({
        Orders: ['OrderID', 'CustomerID', 'ProductID'],
        Customers: ['CustomerID', 'Name'],
        Products: ['ProductID'],
      }),
    )
    assert.equal(r.status, 'ok')
    assert.deepEqual(r.joins, [
      { field: 'CustomerID', tables: ['Orders', 'Customers'] },
      { field: 'ProductID', tables: ['Orders', 'Products'] },
    ])
    assert.equal(r.summary, '3 tables · 2 joins')
  })
  it('a synthetic key names every table holding all the shared fields', () => {
    const r = checkModel(
      model({ Sales: ['Region', 'Month', 'Revenue'], Budget: ['Region', 'Month'], Plan: ['Month', 'Region'] }),
    )
    assert.deepEqual(kinds(r), ['error synthetic'])
    assert.equal(
      r.findings[0].text,
      'Synthetic key: Sales, Budget and Plan share Month and Region. Keep one join and rename or drop the rest.',
    )
    assert.equal(r.summary, '3 tables · 2 joins · 1 synthetic key')
  })
  it('a synthetic key alone is not a circular reference, and a table joining the key is not either', () => {
    const r = checkModel(model({ Sales: ['Region', 'Month'], Budget: ['Region', 'Month'], Regions: ['Region'] }))
    assert.deepEqual(kinds(r), ['error synthetic'])
  })
  it('nested synthetic keys: a larger set first, then the smaller one through it', () => {
    const r = checkModel(model({ A: ['x', 'y', 'z'], B: ['x', 'y', 'z'], C: ['x', 'y'] }))
    assert.deepEqual(
      r.findings.map((f) => f.fields.join('+')),
      ['x+y+z', 'x+y'],
    )
    assert.equal(r.findings.filter((f) => f.kind === 'circular').length, 0)
  })
  it('a loop of four tables is one circular reference, with the table Qlik made loose', () => {
    const r = checkModel(
      model(
        {
          Stock: ['ProductID', 'WarehouseID'],
          Products: ['ProductID', 'SupplierID'],
          Warehouses: ['WarehouseID', 'Region'],
          Suppliers: ['SupplierID', 'Region'],
        },
        { Suppliers: { loose: true } },
      ),
    )
    assert.deepEqual(kinds(r), ['error circular'])
    assert.match(
      r.findings[0].text,
      /^Circular reference: Region joins Warehouses and Suppliers, already joined another way\. Qlik made Suppliers loosely coupled\.$/,
    )
  })
  it('a field three tables share, two of them already joined, is circular', () => {
    const r = checkModel(model({ A: ['k', 'd'], B: ['k'], C: ['d'], D: ['d'] }))
    assert.deepEqual(kinds(r), [])
    const loop = checkModel(model({ A: ['k', 'j'], B: ['k', 'd'], C: ['j', 'd'] }))
    assert.deepEqual(kinds(loop), ['error circular'])
  })
  it('a loop through a synthetic key names the key', () => {
    const r = checkModel(model({ A: ['x', 'y'], B: ['x', 'y', 'b'], C: ['b', 'a'], D: ['a', 'x2'], E: ['x2'] }))
    assert.deepEqual(kinds(r), ['error synthetic'])
    const loop = checkModel(model({ A: ['x', 'y', 'c'], B: ['x', 'y', 'b'], C: ['b', 'c'] }))
    assert.deepEqual(kinds(loop), ['error synthetic', 'error circular'])
  })
  it('a loose table with no loop found still says so', () => {
    const r = checkModel(model({ A: ['k'], B: ['k'] }, { B: { loose: true } }))
    assert.deepEqual(kinds(r), ['error circular'])
    assert.match(r.findings[0].text, /Qlik made B loosely coupled/)
  })
  it('a table that joins nothing is info, and a one-table model has no island', () => {
    const r = checkModel(model({ A: ['k'], B: ['k'], Notes: ['n'] }))
    assert.deepEqual(kinds(r), ['info island'])
    assert.equal(r.status, 'ok')
    assert.deepEqual(kinds(checkModel(model({ Only: ['n'] }))), [])
  })
  it('no tables reads as no data model, not as a problem', () => {
    const r = checkModel(model({}))
    assert.equal(r.status, 'empty')
    assert.equal(r.summary, 'no data model')
    assert.equal(exitCode([r]), 0)
  })
  it('a key pattern flags shared fields not named like a key', () => {
    const r = checkModel(model({ A: ['CustomerID', 'Name'], B: ['CustomerID', 'Name'] }), { keyPattern: 'ID$' })
    assert.deepEqual(kinds(r), ['error unintended', 'error synthetic'])
    assert.equal(
      r.findings[0].text,
      'A and B join on Name, which is not named like a key. Rename it if the join is not meant.',
    )
  })
  describe('with a design', () => {
    const base = () => model({ Sales: ['OrderID', 'CustomerID', 'Amount'], Customers: ['CustomerID', 'Name'] })
    it('a new table that joins only where it says is ok', () => {
      const design = parseDesign({ new: [{ table: 'Returns', fields: ['OrderID', 'Reason'], joins: ['OrderID'] }] })
      const r = checkModel(base(), { design })
      assert.equal(r.status, 'ok')
      assert.equal(r.tables, 3)
    })
    it('a new field that meets an existing name is an unintended join, and its key counts as declared', () => {
      const keyed = checkModel(base(), {
        design: { new: [{ table: 'Returns', fields: ['OrderID', 'Reason'], key: 'OrderID' }] },
      })
      assert.equal(keyed.status, 'ok')
      const design = { new: [{ table: 'Returns', fields: ['ReturnID', 'Name'], key: 'ReturnID' }] }
      const r = checkModel(base(), { design })
      assert.deepEqual(kinds(r), ['error unintended'])
      assert.equal(
        r.findings[0].text,
        'Returns.Name joins Customers, and the design does not declare that join. Rename the field, or add it to "joins".',
      )
    })
    it('problems already in the model are warnings; ones the design causes are errors', () => {
      const m = model({ Sales: ['Region', 'Month', 'Amount'], Budget: ['Region', 'Month'] })
      const design = {
        extend: [{ table: 'Sales', fields: ['Week'], joins: ['Week'] }],
        new: [{ table: 'Weeks', fields: ['Week', 'Year'], joins: ['Week'] }],
      }
      const r = checkModel(m, { design })
      assert.deepEqual(kinds(r), ['warn synthetic'])
      assert.equal(r.status, 'warn')
      const worse = checkModel(m, {
        design: { new: [{ table: 'Weeks', fields: ['Week', 'Amount', 'Region'], joins: ['Amount', 'Region'] }] },
      })
      assert.deepEqual(kinds(worse), ['error synthetic', 'warn synthetic', 'error circular'].sort(byLevel))
      const clean = checkModel(m, { design: { new: [{ table: 'Notes', fields: ['Note'] }] } })
      assert.equal(clean.status, 'warn')
      assert.deepEqual(kinds(clean), ['warn synthetic', 'info island'])
    })
    it('a loop the design closes is blamed on the new table', () => {
      const m = model({ A: ['a', 'b'], B: ['b', 'c'], C: ['c'] })
      const r = checkModel(m, { design: { new: [{ table: 'N', fields: ['a', 'c'], joins: ['a', 'c'] }] } })
      assert.deepEqual(kinds(r), ['error circular'])
      assert.match(r.findings[0].text, /^Circular reference: (a|c) joins/)
      assert.ok(r.findings[0].tables.includes('N'))
    })
    it('a key pattern in the design applies, as a warning for existing joins', () => {
      const r = checkModel(base(), { design: { keyPattern: '^%', new: [{ table: 'N', fields: ['n'] }] } })
      assert.deepEqual(kinds(r), ['warn unintended', 'info island'])
    })
    it('refuses to extend a table the model lacks, or add one it has', () => {
      assert.throws(
        () => checkModel(base(), { design: { extend: [{ table: 'Nope', fields: ['x'] }] } }),
        /extend names Nope/,
      )
      assert.throws(
        () => checkModel(base(), { design: { new: [{ table: 'Sales', fields: ['x'] }] } }),
        /already in the model/,
      )
    })
  })
})

describe('parseDesign and keyRegex', () => {
  it('accepts a good design and names the field at fault in a bad one', () => {
    assert.deepEqual(parseDesign({}), {})
    assert.throws(() => parseDesign([]), /JSON object/)
    assert.throws(() => parseDesign({ new: {} }), /design.new must be a list/)
    assert.throws(() => parseDesign({ new: [{ fields: ['a'] }] }), /design.new\[0\].table/)
    assert.throws(() => parseDesign({ extend: [{ table: 'T', fields: [] }] }), /design.extend\[0\].fields/)
    assert.throws(() => parseDesign({ new: [{ table: 'T', fields: ['a'], joins: 'a' }] }), /joins must list/)
    assert.throws(() => parseDesign({ keyPattern: '(' }), /not a regular expression/)
  })
  it('keyRegex refuses an empty pattern', () => {
    assert.throws(() => keyRegex(''), /must be a regular expression/)
    assert.equal(keyRegex('^%').test('%Key'), true)
  })
})

describe('parseModel', () => {
  it('reads a saved model and Qlik metadata alike', () => {
    const saved = parseModel(
      { app: 'a', name: 'A', tables: [{ table: 'T', rows: 3, fields: ['x'], loose: true }] },
      'f',
    )
    assert.deepEqual(saved, { app: 'a', name: 'A', tables: [{ table: 'T', rows: 3, fields: ['x'], loose: true }] })
    const meta = parseModel({ tables: [{ name: 'T' }], fields: [{ name: 'x', src_tables: ['T'] }] }, 'file')
    assert.deepEqual(meta, { app: 'file', name: 'file', tables: [{ table: 'T', rows: 0, fields: ['x'] }] })
    assert.equal(parseModel({ tables: [] }, 'f').name, 'f')
  })
  it('refuses a file without tables, or a table without fields', () => {
    assert.throws(() => parseModel({}, 'f'), /"tables" list/)
    assert.throws(() => parseModel({ tables: [{ table: 'T' }] }, 'f'), /tables\[0\]/)
  })
})

describe('apps', () => {
  const apps = [
    { id: 'a1', name: 'Sales' },
    { id: 'a2', name: 'Stock' },
    { id: 'a3', name: 'Stock' },
  ]
  it('picks by ID or exact name', () => {
    assert.deepEqual(pickApps(apps, ['a2', 'Sales']), [apps[1], apps[0]])
  })
  it('refuses an ambiguous name and an unknown one', () => {
    assert.throws(() => pickApps(apps, ['Stock']), /2 apps are called "Stock"; use an ID: a2, a3/)
    assert.throws(() => pickApps(apps, ['sales']), /no app "sales"/)
  })
  it('lists apps from items, reads a model through qlik-cli, and skips items with no ID', () => {
    const calls = []
    const qlik = /** @type {any} */ ({
      all: (path, query) => {
        calls.push([path, query])
        return [
          { name: 'Sales', resourceAttributes: { id: 'a 1' } },
          { name: 'Old', resourceId: 'a2' },
          { name: 'None' },
        ]
      },
      json: (...args) => {
        calls.push(args)
        return { tables: [{ name: 'T' }], fields: [] }
      },
    })
    const listed = listApps(qlik)
    assert.deepEqual(listed, [
      { id: 'a 1', name: 'Sales' },
      { id: 'a2', name: 'Old' },
    ])
    assert.deepEqual(readModel(qlik, listed[0]).tables, [{ table: 'T', rows: 0, fields: [] }])
    assert.deepEqual(calls[1], ['raw', 'get', 'v1/apps/a%201/data/metadata', '--raw'])
  })
})

describe('report', () => {
  const ok = checkModel(model({ A: ['k'], B: ['k'] }))
  const bad = checkModel({ ...model({ A: ['x', 'y'], B: ['x', 'y'] }), app: 'app-2', name: 'Margin' })
  const empty = checkModel({ ...model({}), app: 'app-3', name: '' })
  const unread = checkApps([{ id: 'app-4', name: 'Rota' }], () => {
    throw new Error('qlik raw get v1/apps/app-4/data/metadata --raw failed: Error: 404')
  })[0]
  it('checkApps turns a failed read into an error result and goes on', () => {
    const rs = checkApps(
      [
        { id: 'x', name: 'X' },
        { id: 'y', name: 'Y' },
      ],
      (app) => {
        if (app.id === 'x') throw new Error('nope')
        return { app: 'y', name: 'Y', tables: [] }
      },
    )
    assert.deepEqual(
      rs.map((r) => `${r.status} ${r.summary}`),
      ['error cannot read', 'empty no data model'],
    )
    assert.equal(rs[0].findings[0].text, 'cannot read its data model: nope')
  })
  it('one app: its findings, then its own line', () => {
    assert.equal(
      formatReport([ok], { tenant: 't' }),
      'ok     Sales  2 tables · 1 join, no problems\n\nSales: ok · 2 tables · 1 join',
    )
    assert.equal(overall([empty], 't'), 'app-3: ok · no data model')
  })
  it('many apps: worst first, then counts only', () => {
    const text = formatReport([ok, bad, empty, unread], { tenant: 'demo' })
    const lines = text.split('\n')
    assert.match(lines[0], /^error {2}Margin {2}Synthetic key/)
    assert.match(lines[1], /^error {2}Rota {4}cannot read its data model: 404$/)
    assert.match(lines[2], /^info {3}app-3 {3}no data model/)
    assert.equal(lines.at(-1), 'demo: error · 4 apps · 1 with problems · 1 not read · 1 with no model')
    assert.equal(overall([ok, ok], 'demo'), 'demo: ok · 2 apps · 0 with problems')
    assert.equal(exitCode([ok, bad]), 1)
  })
  it('a warning makes the run warn, and colour paints the lines', () => {
    const warn = checkModel(model({ A: ['x', 'y'], B: ['x', 'y'] }), {
      design: { new: [{ table: 'N', fields: ['n'] }] },
    })
    assert.equal(overall([ok, warn], 'demo'), 'demo: warn · 2 apps · 1 with problems')
    assert.ok(formatReport([warn], { tenant: 't', color: true }).startsWith('\x1b[33mwarn'))
  })
  it('andList joins names in English', () => {
    assert.equal(andList([]), '')
    assert.equal(andList(['A']), 'A')
    assert.equal(andList(['A', 'B', 'C']), 'A, B and C')
  })
})
