import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../../tools/model.mjs', import.meta.url))
const fake = fileURLToPath(new URL('../fixtures/fake-qlik.mjs', import.meta.url))
const design = fileURLToPath(new URL('../../examples/revenue-design.json', import.meta.url))
const dir = mkdtempSync(join(tmpdir(), 'qct-model-cli-'))
const tenants = { demo: { context: 'demo' }, broken: { context: 'broken' } }
writeFileSync(join(dir, 'qlik-cloud-tools.config.json'), JSON.stringify({ timeZone: 'UTC', tenants }))
const env = { ...process.env, QCT_QLIK_BIN: fake }
delete env.QCT_CONFIG
const run = (args) => spawnSync(process.execPath, [cli, ...args], { cwd: dir, env, encoding: 'utf8' })

describe('tools/model.mjs against a fake qlik-cli', () => {
  it('--all: every app on every page, worst first, one line of counts; exit 1', () => {
    const r = run(['--all'])
    assert.equal(r.status, 1)
    const lines = r.stdout.trim().split('\n')
    assert.deepEqual(
      lines.map((l) => l.slice(0, 15).trimEnd()),
      [
        'error  Margin',
        'error  Sandbox',
        'error  Stock',
        'info   Orphan',
        'info   Rota',
        'ok     Revenue',
        '',
        'demo: error · 6',
      ],
    )
    assert.equal(lines.at(-1), 'demo: error · 6 apps · 2 with problems · 1 not read · 1 with no model')
    assert.match(r.stdout, /Sandbox +cannot read its data model: 404 - Not Found \(empty response\)$/m)
  })
  it('--app by name: a clean model exits 0', () => {
    const r = run(['--app', 'Revenue'])
    assert.equal(r.status, 0)
    assert.equal(r.stdout, 'ok     Revenue  4 tables · 3 joins, no problems\n\nRevenue: ok · 4 tables · 3 joins\n')
  })
  it('--key-pattern flags a shared field not named like a key', () => {
    const r = run(['--app', 'app-stk', '--key-pattern', 'ID$'])
    assert.equal(r.status, 1)
    assert.match(r.stdout, /Warehouses and Suppliers join on Region, which is not named like a key/)
  })
  it('--design: the unintended join and the synthetic key it makes', () => {
    const r = run(['--app', 'Revenue', '--design', design, '--json'])
    assert.equal(r.status, 1)
    const [result] = JSON.parse(r.stdout)
    assert.deepEqual(
      result.findings.map((f) => `${f.level} ${f.kind} ${f.fields.join('+')}`),
      ['error unintended Amount', 'error synthetic Amount+OrderID'],
    )
  })
  it('--save-model then --model checks the same model offline', () => {
    const file = join(dir, 'margin.json')
    const live = run(['--app', 'Margin', '--save-model', file])
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(saved.name, 'Margin')
    const offline = run(['--model', file])
    assert.equal(offline.status, 1)
    assert.equal(offline.stdout, live.stdout)
  })
  it('a tenant qlik-cli cannot read, or an unknown app, exits 1 with the reason', () => {
    const r = run(['--all', '--tenant', 'broken'])
    assert.equal(r.status, 1)
    assert.match(r.stderr, /context broken has no API key/)
    const missing = run(['--app', 'Nope'])
    assert.equal(missing.status, 1)
    assert.match(missing.stderr, /no app "Nope"/)
    const nofile = run(['--model', 'nope.json'])
    assert.equal(nofile.status, 1)
    assert.match(nofile.stderr, /cannot read nope\.json/)
  })
  it('a model file that is not JSON exits 1', () => {
    const file = join(dir, 'bad.json')
    writeFileSync(file, '{')
    assert.match(run(['--model', file]).stderr, /not valid JSON/)
  })
  it('rejects bad options with exit 2', () => {
    assert.equal(run([]).status, 2)
    assert.equal(run(['--all', '--app', 'Revenue']).status, 2)
    assert.equal(run(['--all', '--save-model', 'x.json']).status, 2)
    assert.equal(run(['--all', '--design', design]).status, 2)
    assert.equal(run(['--all', '--key-pattern', '(']).status, 2)
    assert.equal(run(['--all', '--nope']).status, 2)
    const badDesign = join(dir, 'design.json')
    writeFileSync(badDesign, JSON.stringify({ new: [{ table: 'T' }] }))
    assert.match(run(['--app', 'Revenue', '--design', badDesign]).stderr, /design.new\[0\].fields/)
  })
  it('prints usage for --help', () => {
    const r = run(['--help'])
    assert.equal(r.status, 0)
    assert.match(r.stdout, /^Usage: node tools\/model\.mjs/)
  })
})
