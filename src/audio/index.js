// Reads real FLAC/WAV headers and applies DSP delivery rules.
// FLAC is the preferred delivery format. WAV is accepted only as plain PCM
// (format tag 1) in a RIFF container; float, extensible, RF64/BW64 and other
// variants are rejected.
import fs from 'node:fs'
import crypto from 'node:crypto'

export class AudioInspectionError extends Error {
  constructor(message) {
    super(message)
    this.name = 'AudioInspectionError'
  }
}

const WAVE_FORMAT_PCM = 0x0001
const WAVE_FORMAT_IEEE_FLOAT = 0x0003
const WAVE_FORMAT_EXTENSIBLE = 0xfffe

function readHead(filePath, bytes) {
  const fd = fs.openSync(filePath, 'r')
  try {
    const buffer = Buffer.alloc(bytes)
    const read = fs.readSync(fd, buffer, 0, bytes, 0)
    return buffer.subarray(0, read)
  } finally {
    fs.closeSync(fd)
  }
}

function inspectFlac(buf) {
  // "fLaC" then metadata blocks; STREAMINFO must be first.
  const blockType = buf[4] & 0x7f
  if (blockType !== 0) throw new AudioInspectionError('FLAC file does not start with a STREAMINFO block')
  const si = buf.subarray(8, 8 + 34)
  if (si.length < 34) throw new AudioInspectionError('FLAC STREAMINFO block is truncated')
  const sampleRate = (si[10] << 12) | (si[11] << 4) | (si[12] >> 4)
  const channels = ((si[12] >> 1) & 0x07) + 1
  const bitDepth = (((si[12] & 0x01) << 4) | (si[13] >> 4)) + 1
  const totalSamples = (si[13] & 0x0f) * 2 ** 32 + si.readUInt32BE(14)
  return {
    container: 'FLAC',
    codec: 'FLAC',
    variant: 'flac',
    sampleRate,
    channels,
    bitDepth,
    durationSeconds: sampleRate && totalSamples ? totalSamples / sampleRate : null
  }
}

function inspectWav(buf, fileSize) {
  const riff = buf.toString('ascii', 0, 4)
  if (riff === 'RF64' || riff === 'BW64') {
    return { container: 'WAV', codec: null, variant: riff.toLowerCase(), sampleRate: null, channels: null, bitDepth: null, durationSeconds: null }
  }
  let offset = 12
  let fmt = null
  let dataSize = null
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4)
    const size = buf.readUInt32LE(offset + 4)
    const body = offset + 8
    if (id === 'fmt ') {
      if (body + 16 > buf.length) throw new AudioInspectionError('WAV fmt chunk is truncated')
      fmt = {
        formatTag: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        byteRate: buf.readUInt32LE(body + 8),
        bitDepth: buf.readUInt16LE(body + 14)
      }
    } else if (id === 'data') {
      dataSize = Math.min(size, fileSize - body)
      break
    }
    offset = body + size + (size % 2)
  }
  if (!fmt) throw new AudioInspectionError('WAV file has no fmt chunk in its header')
  const variant = fmt.formatTag === WAVE_FORMAT_PCM ? 'pcm'
    : fmt.formatTag === WAVE_FORMAT_IEEE_FLOAT ? 'float'
    : fmt.formatTag === WAVE_FORMAT_EXTENSIBLE ? 'extensible'
    : `format-0x${fmt.formatTag.toString(16)}`
  return {
    container: 'WAV',
    codec: fmt.formatTag === WAVE_FORMAT_PCM ? 'PCM' : null,
    variant,
    sampleRate: fmt.sampleRate,
    channels: fmt.channels,
    bitDepth: fmt.bitDepth,
    durationSeconds: dataSize !== null && fmt.byteRate ? dataSize / fmt.byteRate : null
  }
}

/** Reads the header of a real audio file on disk. */
export function inspectAudioFile(filePath) {
  if (!fs.existsSync(filePath)) throw new AudioInspectionError(`Audio file not found: ${filePath}`)
  const fileSize = fs.statSync(filePath).size
  const buf = readHead(filePath, 64 * 1024)
  const magic = buf.toString('ascii', 0, 4)
  let info
  if (magic === 'fLaC') info = inspectFlac(buf)
  else if ((magic === 'RIFF' || magic === 'RF64' || magic === 'BW64') && buf.toString('ascii', 8, 12) === 'WAVE') info = inspectWav(buf, fileSize)
  else throw new AudioInspectionError(`Unsupported audio format (not FLAC or WAV): ${filePath}`)
  return { ...info, fileSize }
}

export const AUDIO_RULES = {
  allowedBitDepths: [16, 24],
  minSampleRate: 44100,
  maxSampleRate: 192000,
  channels: 2
}

/** Applies delivery rules. errors block delivery; warnings do not. */
export function checkAudioForDelivery(info, rules = AUDIO_RULES) {
  const errors = []
  const warnings = []
  if (info.container === 'WAV') {
    if (info.variant !== 'pcm') errors.push(`WAV variant "${info.variant}" is not accepted; deliver FLAC or plain PCM WAV`)
    else warnings.push('WAV accepted, but FLAC is the preferred delivery format')
  }
  if (info.bitDepth !== null && !rules.allowedBitDepths.includes(info.bitDepth)) errors.push(`bit depth ${info.bitDepth} is not allowed (16 or 24 only)`)
  if (info.sampleRate !== null && (info.sampleRate < rules.minSampleRate || info.sampleRate > rules.maxSampleRate)) errors.push(`sample rate ${info.sampleRate} Hz is out of range`)
  if (info.channels !== null && info.channels !== rules.channels) errors.push(`${info.channels} channel(s); stereo is required`)
  if (info.durationSeconds !== null && info.durationSeconds < 1) errors.push('audio is shorter than 1 second')
  return { ok: errors.length === 0, errors, warnings }
}

export function hashFile(filePath, algorithm = 'md5') {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash(algorithm)
    fs.createReadStream(filePath)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')))
  })
}
