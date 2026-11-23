// Uploads a written batch folder to a DSP's SFTP drop with SSH key auth.
// Every file is uploaded first; BatchComplete_<batchId>.xml goes last so the
// DSP only starts ingesting once the whole batch is on its server.
import fs from 'node:fs'
import path from 'node:path'
import SftpClient from 'ssh2-sftp-client'

export class SftpConfigError extends Error {
  constructor(missing) {
    super(`SFTP delivery is not configured: missing ${missing.join(', ')}`)
    this.name = 'SftpConfigError'
    this.missing = missing
  }
}

/** Reads SFTP settings from the environment. No defaults for host or user. */
export function sftpConfigFromEnv(env = process.env) {
  const config = {
    host: env.DMF_SFTP_HOST,
    port: Number(env.DMF_SFTP_PORT || 22),
    username: env.DMF_SFTP_USER,
    privateKeyPath: env.DMF_SFTP_PRIVATE_KEY_PATH,
    passphrase: env.DMF_SFTP_KEY_PASSPHRASE || undefined,
    remoteDir: env.DMF_SFTP_REMOTE_DIR || '.',
    hostFingerprint: env.DMF_SFTP_HOST_SHA256 || undefined
  }
  const missing = [
    ['DMF_SFTP_HOST', config.host],
    ['DMF_SFTP_USER', config.username],
    ['DMF_SFTP_PRIVATE_KEY_PATH', config.privateKeyPath]
  ].filter(([, v]) => !v).map(([k]) => k)
  if (missing.length) throw new SftpConfigError(missing)
  return config
}

function listFiles(dir, base = dir) {
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listFiles(full, base))
    else out.push(path.relative(base, full).split(path.sep).join('/'))
  }
  return out.sort()
}

/** Order of upload: everything except BatchComplete, then BatchComplete. */
export function uploadPlan(batchDir) {
  const batchId = path.basename(batchDir)
  const complete = `BatchComplete_${batchId}.xml`
  const files = listFiles(batchDir)
  if (!files.includes(complete)) throw new Error(`Batch is not finished: ${complete} is missing`)
  return [...files.filter((f) => f !== complete), complete]
}

/**
 * client: optional object with connect/mkdir/fastPut/end (defaults to a real
 * ssh2-sftp-client). The host key is checked when DMF_SFTP_HOST_SHA256 is set.
 */
export async function uploadBatch(batchDir, config, { client = new SftpClient(), onProgress } = {}) {
  const batchId = path.basename(batchDir)
  const plan = uploadPlan(batchDir)
  const remoteRoot = path.posix.join(config.remoteDir || '.', batchId)
  const connectOptions = {
    host: config.host,
    port: config.port || 22,
    username: config.username,
    privateKey: fs.readFileSync(config.privateKeyPath),
    passphrase: config.passphrase,
    readyTimeout: 30000
  }
  if (config.hostFingerprint) {
    connectOptions.hostHash = 'sha256'
    connectOptions.hostVerifier = (hash) => hash === config.hostFingerprint
  }

  await client.connect(connectOptions)
  const uploaded = []
  try {
    const made = new Set()
    for (const relative of plan) {
      const remoteDir = path.posix.join(remoteRoot, path.posix.dirname(relative))
      if (!made.has(remoteDir)) {
        await client.mkdir(remoteDir, true)
        made.add(remoteDir)
      }
      await client.fastPut(path.join(batchDir, relative), path.posix.join(remoteRoot, relative))
      uploaded.push(relative)
      onProgress?.({ file: relative, done: uploaded.length, total: plan.length })
    }
  } finally {
    await client.end()
  }
  return { batchId, remoteRoot, uploaded }
}
