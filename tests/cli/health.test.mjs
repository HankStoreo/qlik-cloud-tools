import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../../tools/health.mjs', import.meta.url))
const fake = fileURLToPath(new URL('../fixtures/fake-qlik.mjs', import.meta.url))
const dir = mkdtempSync(join(tmpdir(), 'qct-health-cli-'))
const tenants = Object.fromEntries(
  ['demo-ok', 'demo-warn', 'demo-error', 'broken', 'truncated'].map((name) => [name, { context: name }]),
)
writeFileSync(join(dir, 'qlik-cloud-tools.config.json'), JSON.stringify({ timeZone: 'UTC', tenants }))
// The demo tenants are set on Monday 2 March 2026; the clock is fixed so the cases never drift.
const env = { ...process.env, QCT_QLIK_BIN: fake, QCT_NOW: '2026-03-02T09:00:00Z' }
delete env.QCT_CONFIG
const run = (args, extra = {}) =>
  spawnSync(process.execPath, [cli, ...args], { cwd: dir, env: { ...env, ...extra }, encoding: 'utf8' })
const read = (out, name) => JSON.parse(readFileSync(join(out, name), 'utf8'))

describe('tools/health.mjs against a fake qlik-cli', () => {
  it('ok: every task current; writes status.json (contract v1) and detail.json', () => {
    const out = join(dir, 'ok')
    const r = run(['--tenant', 'demo-ok', '--out', out])
    assert.equal(r.status, 0)
    assert.match(r.stdout, /demo-ok: ok · 4 tasks current · 1 disabled/)
    const { last_run, written_at, stale_after, ...rest } = read(out, 'status.json')
    assert.deepEqual(rest, { schema: 1, status: 'ok', summary: '4 tasks current · 1 disabled', detail: 'detail.json' })
    assert.ok(last_run && written_at && stale_after)
    assert.equal(read(out, 'detail.json').findings.length, 5)
    assert.deepEqual(readdirSync(out).sort(), ['detail.json', 'status.json'])
  })
  it('with QCT_NOW, judges on that clock but stamps the files on the real clock, keeping the interval', () => {
    for (const [tenant, hours] of [
      ['demo-ok', 4],
      ['demo-error', 4],
    ]) {
      const out = join(dir, `real-${tenant}`)
      const before = Date.now()
      const r = run(['--tenant', tenant, '--out', out])
      const after = Date.now()
      // The report on screen stays on the demo clock, so the demo prints the same every time.
      assert.match(r.stdout, /Stale after Mon 2 Mar 13:00 unless checked again/)
      for (const file of ['status.json', 'detail.json']) {
        const f = read(out, file)
        for (const t of [f.last_run, f.written_at]) {
          assert.ok(Date.parse(t) >= before - 1000 && Date.parse(t) <= after + 1000, `${file} ${t} is real time`)
        }
        assert.equal(Date.parse(f.stale_after) - Date.parse(f.last_run), hours * 3600e3, `${file} keeps the interval`)
      }
    }
  })
  it('warn: a missed slot caught up by hand', () => {
    const r = run(['--tenant', 'demo-warn'])
    assert.equal(r.status, 0)
    assert.match(r.stdout, /^amber {2}Costs +missed, caught up by hand Mon 08:40$/m)
    assert.match(r.stdout, /demo-warn: warn · 3 tasks current · 1 to check · 1 disabled/)
  })
  it('error: a chain not run after its parent was recovered, and a missed slot; exit 1', () => {
    const r = run(['--tenant', 'demo-error', '--json'])
    assert.equal(r.status, 1)
    const detail = JSON.parse(r.stdout)
    assert.equal(detail.summary, '2 of 5 tasks not current · 1 to check · 1 disabled')
    assert.deepEqual(
      detail.findings.filter((f) => f.level === 'red').map((f) => `${f.subject}: ${f.text}`),
      ['Margin: did not run after Revenue was recovered (Mon 06:00)', 'Stock: no run since due Mon 06:15'],
    )
  })
  it('a tenant qlik-cli cannot read writes error, never ok', () => {
    const out = join(dir, 'broken')
    const r = run(['--tenant', 'broken', '--out', out, '--retry', '0'])
    assert.equal(r.status, 1)
    const status = read(out, 'status.json')
    assert.equal(status.status, 'error')
    assert.equal(status.summary, 'cannot read Qlik')
    assert.equal(
      Date.parse(status.stale_after) - Date.parse(status.last_run),
      30 * 60e3,
      'a failed read promises 30 min',
    )
    assert.ok(Math.abs(Date.parse(status.written_at) - Date.now()) < 10e3, 'stamped on the real clock')
    assert.match(read(out, 'detail.json').findings[0].text, /context broken has no API key/)
  })
  it('a read cut short on the second page of tasks is error', () => {
    const r = run(['--tenant', 'truncated', '--retry', '0', '--json'])
    assert.equal(r.status, 1)
    assert.match(JSON.parse(r.stdout).findings[0].text, /scheduling\/tasks.*unexpected end of JSON input/)
  })
  it('a missing config is a failed read too, so the file says error', () => {
    const out = join(dir, 'noconfig')
    const r = run(['--config', 'nope.json', '--out', out, '--retry', '0'])
    assert.equal(r.status, 1)
    assert.match(read(out, 'detail.json').findings[0].text, /no config at/)
  })
  it('rejects bad options and a bad clock with exit 2', () => {
    assert.equal(run(['--retry', 'soon']).status, 2)
    assert.equal(run(['--nope']).status, 2)
    assert.equal(run([], { QCT_NOW: 'teatime' }).status, 2)
  })
  it('prints usage for --help', () => {
    const r = run(['--help'])
    assert.equal(r.status, 0)
    assert.match(r.stdout, /^Usage: node tools\/health\.mjs/)
  })
})
