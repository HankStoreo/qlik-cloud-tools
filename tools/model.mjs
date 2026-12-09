#!/usr/bin/env node
// @ts-check
// How do an app's tables join? Synthetic keys, circular references and joins nobody meant, for one app or every app
// in a tenant, optionally with a design of new tables checked against the model before anyone builds it. Read-only.
import { readFileSync, writeFileSync } from 'node:fs'
import { basename } from 'node:path'
import { parseArgs } from 'node:util'
import { loadConfig, tenantOf } from '../src/config.mjs'
import {
  checkApps,
  exitCode,
  formatReport,
  keyRegex,
  listApps,
  parseDesign,
  parseModel,
  pickApps,
  readModel,
} from '../src/model.mjs'
import { createQlik } from '../src/qlik.mjs'

const USAGE = `Usage: node tools/model.mjs (--app <id or name>... | --all | --model <file>) [options]

  --app          an app by ID or exact name; repeat for more than one
  --all          every app in the tenant
  --model        check a model file instead of a tenant: one saved with --save-model, or Qlik's metadata JSON
  --design       a design file of new tables (and fields added to existing ones) to check against the model
  --key-pattern  a regular expression key fields match, e.g. '^%' or 'Key$'; any other shared field is a join nobody meant
  --save-model   write the model read for one app to this file, to check offline later
  --tenant       a tenant named in the config (default: its defaultTenant)
  --config       config file (default: $QCT_CONFIG, else ./qlik-cloud-tools.config.json)
  --json         print each app's result (status, joins, findings) as JSON

Exit status: 0 when no app has an error, 1 when one does (including an app that could not be read), 2 for bad options.`

const OPTIONS = /** @type {const} */ ({
  app: { type: 'string', multiple: true },
  all: { type: 'boolean', default: false },
  model: { type: 'string' },
  design: { type: 'string' },
  'key-pattern': { type: 'string' },
  'save-model': { type: 'string' },
  tenant: { type: 'string' },
  config: { type: 'string' },
  json: { type: 'boolean', default: false },
  help: { type: 'boolean', short: 'h', default: false },
})

/** @param {string} file */
const readJson = (file) => {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    throw new Error(`cannot read ${file}`)
  }
  try {
    return JSON.parse(text)
  } catch (e) {
    throw new Error(`${file} is not valid JSON: ${/** @type {Error} */ (e).message}`)
  }
}

/** @param {string[]} argv */
function main(argv) {
  let values
  try {
    values = parseArgs({ args: argv, options: OPTIONS }).values
  } catch (e) {
    console.error(`model: ${/** @type {Error} */ (e).message}\n\n${USAGE}`)
    return 2
  }
  if (values.help) {
    console.log(USAGE)
    return 0
  }
  const apps = values.app ?? []
  const sources = [apps.length > 0, values.all, values.model !== undefined].filter(Boolean).length
  /** @param {string} why */
  const bad = (why) => {
    console.error(`model: ${why}\n\n${USAGE}`)
    return 2
  }
  if (sources !== 1) return bad('give one of --app, --all or --model')
  if (values['save-model'] && (values.model || values.all || apps.length !== 1)) {
    return bad('--save-model needs exactly one --app')
  }
  if (values.design && (values.all || apps.length > 1)) return bad('--design checks one app: give one --app or --model')
  let design
  try {
    if (values['key-pattern'] !== undefined) keyRegex(values['key-pattern'])
    if (values.design) design = parseDesign(readJson(values.design))
  } catch (e) {
    return bad(/** @type {Error} */ (e).message)
  }
  const opts = { design, keyPattern: values['key-pattern'] ?? design?.keyPattern }

  let results
  let tenantName = 'model'
  try {
    if (values.model) {
      const file = values.model
      const model = parseModel(readJson(file), basename(file, '.json'))
      results = checkApps([{ id: model.app, name: model.name }], () => model, opts)
    } else {
      const config = loadConfig({ path: values.config })
      const t = tenantOf(config, values.tenant)
      tenantName = t.name
      const qlik = createQlik({ context: t.context, bin: config.qlikBin })
      const listed = listApps(qlik)
      const chosen = values.all ? listed : pickApps(listed, apps)
      const save = values['save-model']
      results = checkApps(
        chosen,
        (app) => {
          const model = readModel(qlik, app)
          if (save) writeFileSync(save, `${JSON.stringify(model, null, 1)}\n`)
          return model
        },
        opts,
      )
    }
  } catch (e) {
    console.error(`model: ${/** @type {Error} */ (e).message}`)
    return 1
  }
  console.log(
    values.json
      ? JSON.stringify(results, null, 2)
      : formatReport(results, { tenant: tenantName, color: !!process.stdout.isTTY }),
  )
  return exitCode(results)
}

process.exitCode = main(process.argv.slice(2))
