import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const template = readFileSync(resolve(here, 'client.template.js'), 'utf8')
const lake = readFileSync(resolve(root, 'plugin/lake.js'), 'utf8')

const encoded = JSON.stringify(lake)
  .replace(/</g, '\\u003c')
  .replace(/\u2028/g, '\\u2028')
  .replace(/\u2029/g, '\\u2029')

if (!template.includes('__LAKE_SRC__')) throw new Error('template placeholder missing')
const out = template.replace('__LAKE_SRC__', () => encoded)
writeFileSync(resolve(root, 'plugin/client.js'), out)
console.log(`wrote plugin/client.js (${out.length} chars, lake ${lake.length} chars)`)
