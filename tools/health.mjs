#!/usr/bin/env node
// @ts-check
// Did every scheduled task in a tenant run when due and succeed? One line and a status file a menu bar can read. Read-only.
import { parseArgs } from 'node:util'
import { loadConfig, tenantOf } from '../src/config.mjs'
import { check, formatReport, readTenant, restamp, writeStatus } from '../src/health.mjs'
import { createQlik } from '../src/qlik.mjs'

const USAGE = `Usage: node tools/health.mjs [--tenant <name>] [--config <file>] [--out <dir>] [--json] [--retry <seconds>]

  --tenant   a tenant named in the config (default: its defaultTenant)
  --config   config file (default: $QCT_CONFIG, else ./qlik-cloud-tools.config.json)
  --out      write status.json (status file contract v1) and detail.json into this folder
  --json     print the detail (status, summary, times and every finding) as JSON
  --retry    seconds to wait before the one retry of a failed read (default 30; 0 retries at once)

Exit status: 0 for ok or warn, 1 for error (a task not current, or Qlik could not be read), 2 for bad options.`

const OPTIONS = /** @type {const} */ ({
  tenant: { type: 'string' },
  config: { type: 'string' },
  out: { type: 'string' },
  json: { type: 'boolean', default: false },
  retry: { type: 'string', default: '30' },
  help: { type: 'boolean', short: 'h', default: false },
})

/** @param {string | undefined} v */
function clockFrom(v) {
  if (!v) return Date.now
  const t = Date.parse(v)
  if (Number.isNaN(t)) throw new Error(`QCT_NOW is not a time: ${v}`)
  return () => t
}

/** @param {string[]} argv */
async function main(argv) {
  let values
  try {
    values = parseArgs({ args: argv, options: OPTIONS }).values
  } catch (e) {
    console.error(`health: ${/** @type {Error} */ (e).message}\n\n${USAGE}`)
    return 2
  }
  if (values.help) {
    console.log(USAGE)
    return 0
  }
  let clock
  try {
    clock = clockFrom(process.env.QCT_NOW)
  } catch (e) {
    console.error(`health: ${/** @type {Error} */ (e).message}`)
    return 2
  }
  const retry = Number(values.retry)
  if (!Number.isFinite(retry) || retry < 0) {
    console.error(`health: --retry must be a number of seconds, not "${values.retry}"`)
    return 2
  }
  // The config is read inside the check, so a bad config is a failed read: error, never a file left saying ok.
  let tenant = { name: values.tenant ?? 'tenant', timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }
  const read = () => {
    const config = loadConfig({ path: values.config })
    const t = tenantOf(config, values.tenant)
    tenant = t
    return readTenant(createQlik({ context: t.context, bin: config.qlikBin }), { timeZone: t.timeZone })
  }
  const files = await check({ read, clock, retryMs: retry * 1000 })
  // On a fixed clock (QCT_NOW), the files are still stamped on the real one, or every reader would see them as old.
  if (values.out) writeStatus(values.out, process.env.QCT_NOW ? restamp(files, Date.now()) : files)
  console.log(
    values.json
      ? JSON.stringify(files.detail, null, 2)
      : formatReport(files, { tenant: tenant.name, timeZone: tenant.timeZone, color: !!process.stdout.isTTY }),
  )
  return files.status.status === 'error' ? 1 : 0
}

process.exitCode = await main(process.argv.slice(2))
