// DDEX batch delivery: packages releases into a batch folder and writes the
// BatchComplete manifest last, so the recipient never picks up a partial batch.
//
// Layout:
//   <batchId>/                         batchId = yyyyMMddHHmmssSSS (UTC)
//     <UPC>/<UPC>.xml                  the ERN message
//     <UPC>/resources/<files>          audio + cover art (omitted for metadata-only)
//     BatchComplete_<batchId>.xml      written after everything else
import fs from 'node:fs'
import path from 'node:path'
import { ApprovalGate, FileApprovalStore } from '../approvals/index.js'
import { inspectAudioFile, checkAudioForDelivery, hashFile } from '../audio/index.js'
import {
  buildNewReleaseMessage,
  buildUpdateMessage,
  buildTakedownMessage,
  buildPurgeReleaseMessage,
  escapeXml
} from '../ern/release.js'
import { validateErnAgainstXsd } from '../ern/schema.js'

export class DeliveryBlockedError extends Error {
  constructor(upc, problems) {
    super(`Release ${upc} blocked: ${problems.join('; ')}`)
    this.name = 'DeliveryBlockedError'
    this.upc = upc
    this.problems = problems
  }
}

export const MESSAGE_KINDS = ['new', 'update', 'takedown', 'purge']

export function makeBatchId(date = new Date()) {
  const p = (n, w = 2) => String(n).padStart(w, '0')
  return `${date.getUTCFullYear()}${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}${p(date.getUTCHours())}${p(date.getUTCMinutes())}${p(date.getUTCSeconds())}${p(date.getUTCMilliseconds(), 3)}`
}

function readImageSize(filePath) {
  const buf = fs.readFileSync(filePath)
  if (buf[0] === 0x89 && buf.toString('ascii', 1, 4) === 'PNG') {
    return { codec: 'PNG', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
  }
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2
    while (offset + 9 < buf.length) {
      if (buf[offset] !== 0xff) { offset += 1; continue }
      const marker = buf[offset + 1]
      const length = buf.readUInt16BE(offset + 2)
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { codec: 'JPEG', height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7) }
      }
      offset += 2 + length
    }
  }
  throw new Error(`Cover art is not a readable JPEG or PNG: ${filePath}`)
}

export const COVER_RULES = { minSize: 1400, recommendedSize: 3000 }

/**
 * Inspects real files, fills technical details and hashes, builds the message
 * for `kind`, validates it against the DDEX XSD and checks the approval gate.
 * Throws DeliveryBlockedError if anything fails. Returns a package for writeBatch.
 *
 * files: { coverArt: '/path/cover.jpg', audio: { [isrc]: '/path/track.flac' } }
 */
export async function prepareRelease(release, { kind = 'new', files = {}, approvalFile = 'approvals-export.json' } = {}) {
  if (!MESSAGE_KINDS.includes(kind)) throw new Error(`Unknown message kind: ${kind}`)
  const upc = release?.upc
  const problems = []
  const warnings = []
  const copies = []
  const sendsFiles = kind === 'new' || (kind === 'update' && release.resendFiles === true)
  let model = release

  if (kind !== 'purge') {
    model = { ...release, tracks: release.tracks?.map((t) => ({ ...t, audio: { ...(t.audio || {}) } })) || [] }

    for (const [index, track] of model.tracks.entries()) {
      const source = files.audio?.[track.isrc]
      if (!source) {
        if (sendsFiles) problems.push(`track ${index + 1} (${track.isrc}): no audio file supplied`)
        continue
      }
      try {
        const info = inspectAudioFile(source)
        const check = checkAudioForDelivery(info)
        problems.push(...check.errors.map((e) => `track ${index + 1} (${track.isrc}): ${e}`))
        warnings.push(...check.warnings.map((w) => `track ${index + 1} (${track.isrc}): ${w}`))
        const ext = info.container === 'FLAC' ? 'flac' : 'wav'
        const name = `${upc}_01_${String(index + 1).padStart(3, '0')}.${ext}`
        track.audio = {
          ...track.audio,
          file: `resources/${name}`,
          container: info.container === 'WAV' ? 'WAV' : undefined,
          codec: info.codec || undefined,
          channels: info.channels,
          sampleRate: info.sampleRate,
          bitDepth: info.bitDepth,
          fileSize: info.fileSize,
          hash: { algorithm: 'MD5', value: await hashFile(source, 'md5') }
        }
        if (!track.duration && info.durationSeconds) track.duration = info.durationSeconds
        if (sendsFiles) copies.push({ source, target: name })
      } catch (error) {
        problems.push(`track ${index + 1} (${track.isrc}): ${error.message}`)
      }
    }

    if (files.coverArt) {
      try {
        const size = readImageSize(files.coverArt)
        if (size.width !== size.height) problems.push(`cover art must be square (is ${size.width}x${size.height})`)
        if (size.width < COVER_RULES.minSize) problems.push(`cover art is ${size.width}px; minimum is ${COVER_RULES.minSize}px`)
        else if (size.width < COVER_RULES.recommendedSize) warnings.push(`cover art is ${size.width}px; ${COVER_RULES.recommendedSize}px is recommended`)
        const name = `${upc}.${size.codec === 'PNG' ? 'png' : 'jpg'}`
        model.coverArt = {
          ...(model.coverArt || {}),
          file: `resources/${name}`,
          codec: size.codec,
          width: size.width,
          height: size.height,
          fileSize: fs.statSync(files.coverArt).size,
          hash: { algorithm: 'MD5', value: await hashFile(files.coverArt, 'md5') }
        }
        if (sendsFiles) copies.push({ source: files.coverArt, target: name })
      } catch (error) {
        problems.push(error.message)
      }
    } else if (sendsFiles) {
      problems.push('no cover art file supplied')
    }
  }

  let xml = null
  if (problems.length === 0) {
    try {
      const builders = { new: buildNewReleaseMessage, update: buildUpdateMessage, takedown: buildTakedownMessage, purge: buildPurgeReleaseMessage }
      xml = kind === 'update'
        ? buildUpdateMessage(model, { metadataOnly: !sendsFiles })
        : builders[kind](model)
      const schema = await validateErnAgainstXsd(xml)
      if (!schema.valid) problems.push(...schema.errors.slice(0, 10).map((e) => `DDEX schema line ${e.line}: ${e.message}`))
    } catch (error) {
      problems.push(...(error.problems || [error.message]))
    }
  }

  if (problems.length === 0) {
    const decision = new ApprovalGate(new FileApprovalStore(approvalFile)).canDeliver({ releaseId: upc })
    if (!decision.approved) problems.push(decision.reason)
  }

  if (problems.length) throw new DeliveryBlockedError(upc, problems)
  return { upc, kind, messageId: release.messageId, xml, copies, warnings }
}

/** Writes prepared releases into a new batch folder. BatchComplete is last. */
export async function writeBatch(packages, { outDir, batchId = makeBatchId(), senderPartyId, recipientPartyId } = {}) {
  if (!outDir) throw new Error('writeBatch needs outDir')
  if (!Array.isArray(packages) || packages.length === 0) throw new Error('writeBatch needs at least one prepared release')
  const upcs = new Set()
  for (const pkg of packages) {
    if (upcs.has(pkg.upc)) throw new Error(`UPC ${pkg.upc} appears twice in one batch`)
    upcs.add(pkg.upc)
  }

  const batchDir = path.resolve(outDir, batchId)
  if (fs.existsSync(batchDir)) throw new Error(`Batch folder already exists: ${batchDir}`)
  fs.mkdirSync(batchDir, { recursive: true })

  const entries = []
  for (const pkg of packages) {
    const releaseDir = path.join(batchDir, pkg.upc)
    fs.mkdirSync(path.join(releaseDir, 'resources'), { recursive: true })
    for (const copy of pkg.copies) fs.copyFileSync(copy.source, path.join(releaseDir, 'resources', copy.target))
    const xmlPath = path.join(releaseDir, `${pkg.upc}.xml`)
    fs.writeFileSync(xmlPath, pkg.xml, 'utf8')
    entries.push({ pkg, relative: `${pkg.upc}/${pkg.upc}.xml`, md5: await hashFile(xmlPath, 'md5') })
  }

  const manifest = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<BatchComplete BatchId="${batchId}" CreatedDateTime="${new Date().toISOString()}"${senderPartyId ? ` MessageSender="${escapeXml(senderPartyId)}"` : ''}${recipientPartyId ? ` MessageRecipient="${escapeXml(recipientPartyId)}"` : ''} NumberOfMessages="${entries.length}">`,
    ...entries.map((e) => `  <Message MessageId="${escapeXml(e.pkg.messageId)}" ICPN="${e.pkg.upc}" Kind="${e.pkg.kind}" URI="${e.relative}" MD5="${e.md5}" />`),
    '</BatchComplete>',
    ''
  ].join('\n')
  const manifestPath = path.join(batchDir, `BatchComplete_${batchId}.xml`)
  fs.writeFileSync(manifestPath, manifest, 'utf8')

  return { batchId, batchDir, manifestPath, messages: entries.map((e) => path.join(batchDir, e.relative)) }
}
