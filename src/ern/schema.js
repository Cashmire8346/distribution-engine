// Validates ERN 4.3 messages against the official DDEX XML Schema
// (schemas/ddex/ern43). Covers NewReleaseMessage and PurgeReleaseMessage.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { validateXML } from 'xmllint-wasm'

const here = path.dirname(fileURLToPath(import.meta.url))
export const ERN43_SCHEMA_DIR = path.resolve(here, '../../schemas/ddex/ern43')

let cached = null

function loadSchemas(schemaDir = ERN43_SCHEMA_DIR) {
  if (cached && cached.dir === schemaDir) return cached
  const main = path.join(schemaDir, 'release-notification.xsd')
  const avs = path.join(schemaDir, 'avs43.xsd')
  for (const file of [main, avs]) {
    if (!fs.existsSync(file)) throw new Error(`DDEX schema file missing: ${file}`)
  }
  cached = {
    dir: schemaDir,
    schema: [{ fileName: 'release-notification.xsd', contents: fs.readFileSync(main, 'utf8') }],
    preload: [{ fileName: 'avs43.xsd', contents: fs.readFileSync(avs, 'utf8') }]
  }
  return cached
}

/**
 * @returns {Promise<{ valid: boolean, errors: { line: number|null, message: string }[] }>}
 */
export async function validateErnAgainstXsd(xml, { schemaDir } = {}) {
  if (typeof xml !== 'string' || xml.trim().length === 0) {
    return { valid: false, errors: [{ line: null, message: 'Empty XML document' }] }
  }
  const { schema, preload } = loadSchemas(schemaDir)
  const result = await validateXML({
    xml: [{ fileName: 'message.xml', contents: xml }],
    schema,
    preload
  })
  return {
    valid: result.valid,
    errors: result.errors.map((error) => ({
      line: error.loc?.lineNumber ?? null,
      message: error.message || error.rawMessage
    }))
  }
}
