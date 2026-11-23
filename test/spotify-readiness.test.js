import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import {
  buildNewReleaseMessage,
  buildUpdateMessage,
  buildTakedownMessage,
  buildPurgeReleaseMessage,
  checkReleaseModel,
  toIsoDuration,
  ErnBuildError
} from '../src/ern/release.js'
import { validateErnAgainstXsd } from '../src/ern/schema.js'
import { generateErn } from '../src/ern/index.js'
import { inspectAudioFile, checkAudioForDelivery } from '../src/audio/index.js'
import { prepareRelease, writeBatch, makeBatchId, DeliveryBlockedError } from '../src/batch/index.js'
import { uploadPlan, uploadBatch, sftpConfigFromEnv, SftpConfigError } from '../src/batch/sftp.js'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'dmf-spotify-'))

// ---- test-only fixtures (never used by the delivery path) -------------------
function fixtureRelease(overrides = {}) {
  return {
    messageId: 'TEST-MSG-1',
    sender: { partyId: 'PADPIDA0000000001', name: 'Test Label' },
    recipient: { partyId: 'PADPIDA0000000002', name: 'Test DSP' },
    testMessage: true,
    createdAt: '2026-11-23T08:00:00Z',
    upc: '012345678905',
    releaseType: 'EP',
    title: 'Fixture EP',
    label: 'Test Label',
    genre: 'Hip-Hop/Rap',
    releaseDate: '2027-01-15',
    parentalWarning: 'Explicit',
    pLine: { year: 2027, text: '2027 Test Label' },
    cLine: { year: 2027, text: '2027 Test Label' },
    artists: [{ name: 'Fixture Artist', role: 'MainArtist' }],
    credits: [{ name: 'Fixture Producer', role: 'Producer' }, { name: 'Fixture Remixer', role: 'Remixer' }],
    coverArt: { file: 'resources/012345678905.jpg' },
    tracks: [
      { isrc: 'QZTST2600001', title: 'One', duration: 201, audio: { file: 'resources/a.flac' }, credits: [{ name: 'Fixture Writer', role: 'Composer' }] },
      { isrc: 'QZTST2600002', title: 'Two', duration: 'PT3M5S', audio: { file: 'resources/b.flac' }, artists: [{ name: 'Fixture Artist', role: 'MainArtist' }, { name: 'Fixture Guest', role: 'FeaturedArtist' }] }
    ],
    ...overrides
  }
}

function wavBytes({ formatTag = 1, channels = 2, sampleRate = 44100, bitDepth = 16, seconds = 2, riff = 'RIFF' } = {}) {
  const blockAlign = channels * (bitDepth / 8)
  const dataSize = sampleRate * blockAlign * seconds
  const buf = Buffer.alloc(44 + dataSize)
  buf.write(riff, 0, 'ascii'); buf.writeUInt32LE(36 + dataSize, 4); buf.write('WAVE', 8, 'ascii')
  buf.write('fmt ', 12, 'ascii'); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(formatTag, 20)
  buf.writeUInt16LE(channels, 22); buf.writeUInt32LE(sampleRate, 24); buf.writeUInt32LE(sampleRate * blockAlign, 28)
  buf.writeUInt16LE(blockAlign, 32); buf.writeUInt16LE(bitDepth, 34)
  buf.write('data', 36, 'ascii'); buf.writeUInt32LE(dataSize, 40)
  crypto.randomFillSync(buf, 44)
  return buf
}

function flacBytes({ sampleRate = 44100, channels = 2, bitDepth = 24, seconds = 3 } = {}) {
  const si = Buffer.alloc(34)
  const total = sampleRate * seconds
  si[10] = (sampleRate >> 12) & 0xff
  si[11] = (sampleRate >> 4) & 0xff
  si[12] = ((sampleRate & 0x0f) << 4) | (((channels - 1) & 0x07) << 1) | (((bitDepth - 1) >> 4) & 0x01)
  si[13] = (((bitDepth - 1) & 0x0f) << 4) | (Math.floor(total / 2 ** 32) & 0x0f)
  si.writeUInt32BE(total >>> 0, 14)
  const header = Buffer.from([0x66, 0x4c, 0x61, 0x43, 0x80, 0x00, 0x00, 0x22])
  return Buffer.concat([header, si, crypto.randomBytes(4096)])
}

function jpegBytes(width, height) {
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), Buffer.alloc(14),
    Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03]), Buffer.alloc(9),
    Buffer.from([0xff, 0xd9])
  ])
}

function writeFixture(name, bytes) {
  const file = path.join(scratch, name)
  fs.writeFileSync(file, bytes)
  return file
}

function approve(upc) {
  const file = path.join(scratch, `approvals-${upc}-${crypto.randomUUID()}.json`)
  fs.writeFileSync(file, JSON.stringify({ approvals: [{ releaseId: upc, status: 'approved' }] }))
  return file
}

// ---- schema gate -------------------------------------------------------------
test('every message kind passes the official DDEX ERN 4.3 schema', async () => {
  const messages = {
    new: buildNewReleaseMessage(fixtureRelease()),
    compilation: buildNewReleaseMessage(fixtureRelease({ releaseType: 'Compilation' })),
    update: buildUpdateMessage(fixtureRelease()),
    takedown: buildTakedownMessage(fixtureRelease({ takedownDate: '2027-06-01' })),
    timedRelease: buildNewReleaseMessage(fixtureRelease({ deals: { startDateTime: '2027-01-15T00:00:00-05:00', excludedTerritories: ['CN', 'RU'] } })),
    territories: buildNewReleaseMessage(fixtureRelease({ deals: { territories: ['US', 'CA', 'GB'] } })),
    purge: buildPurgeReleaseMessage(fixtureRelease())
  }
  for (const [kind, xml] of Object.entries(messages)) {
    const result = await validateErnAgainstXsd(xml)
    assert.equal(result.valid, true, `${kind}: ${JSON.stringify(result.errors.slice(0, 3))}`)
  }
})

test('schema gate rejects invalid values and the legacy builder output', async () => {
  const badRole = buildNewReleaseMessage(fixtureRelease({ credits: [{ name: 'X', role: 'NotARealRole' }] }))
  assert.equal((await validateErnAgainstXsd(badRole)).valid, false)

  const legacy = generateErn({ messageId: 'M', senderPartyId: 'PADPIDA0000000001', senderName: 'L', title: 'T', artist: 'A', isrc: 'QZTST2600001', upc: '012345678905', duration: 'PT3M', owners: [{ name: 'O', share: 100 }] })
  assert.equal((await validateErnAgainstXsd(legacy)).valid, false)
  assert.equal((await validateErnAgainstXsd('')).valid, false)
})

// ---- release model -----------------------------------------------------------
test('rejects placeholder party IDs and broken release data', () => {
  const problems = checkReleaseModel(fixtureRelease({ sender: { partyId: 'PLACEHOLDER', name: 'L' }, upc: '012345678901' }))
  assert.ok(problems.some((p) => p.includes('sender.partyId')))
  assert.ok(problems.some((p) => p.includes('upc')))

  const dupes = fixtureRelease()
  dupes.tracks[1].isrc = dupes.tracks[0].isrc
  assert.throws(() => buildNewReleaseMessage(dupes), (e) => e instanceof ErnBuildError && e.problems.some((p) => p.includes('duplicate ISRC')))

  const bigSingle = fixtureRelease({ releaseType: 'Single' })
  bigSingle.tracks = [0, 1, 2, 3].map((i) => ({ ...bigSingle.tracks[0], isrc: `QZTST260000${i + 3}` }))
  assert.throws(() => buildNewReleaseMessage(bigSingle), /at most 3 tracks/)

  assert.throws(() => buildTakedownMessage(fixtureRelease()), /takedownDate/)
  assert.throws(() => buildNewReleaseMessage(fixtureRelease({ deals: { territories: ['US'], excludedTerritories: ['CN'] } })), /not both/)
})

test('compilation becomes an Album with IsMultiArtistCompilation', () => {
  const xml = buildNewReleaseMessage(fixtureRelease({ releaseType: 'Compilation' }))
  assert.match(xml, /<ReleaseType>Album<\/ReleaseType>/)
  assert.match(xml, /<IsMultiArtistCompilation>true<\/IsMultiArtistCompilation>/)
  assert.match(buildNewReleaseMessage(fixtureRelease()), /<IsMultiArtistCompilation>false<\/IsMultiArtistCompilation>/)
})

test('release-level producer and remixer credits land on every track', () => {
  const xml = buildNewReleaseMessage(fixtureRelease())
  const recordings = xml.split('<SoundRecording>').slice(1)
  assert.equal(recordings.length, 2)
  for (const sr of recordings) {
    assert.match(sr, /<Role>StudioProducer<\/Role>/)
    assert.match(sr, /<Role>Remixer<\/Role>/)
  }
  assert.match(recordings[0], /<Role>Composer<\/Role>/)
  assert.doesNotMatch(recordings[1], /<Role>Composer<\/Role>/)
  assert.match(recordings[1], /Fixture Artist feat\. Fixture Guest/)
  assert.match(recordings[1], /<DisplayArtistRole>FeaturedArtist<\/DisplayArtistRole>/)
  // one Party per person, even when credited on several tracks
  assert.equal((xml.match(/<FullName>Fixture Producer<\/FullName>/g) || []).length, 1)
})

test('deals: streaming switch per track, takedown end date, timed start', () => {
  const r = fixtureRelease()
  r.tracks[1].streamingEnabled = false
  const xml = buildNewReleaseMessage(r)
  assert.match(xml, /<DealReleaseReference>R1<\/DealReleaseReference>/)
  assert.doesNotMatch(xml, /<DealReleaseReference>R2<\/DealReleaseReference>/)

  assert.match(buildTakedownMessage(fixtureRelease({ takedownDate: '2027-06-01' })), /<EndDate>2027-06-01<\/EndDate>/)
  assert.match(buildNewReleaseMessage(fixtureRelease({ deals: { startDateTime: '2027-01-15T00:00:00-05:00' } })), /<StartDateTime>2027-01-15T00:00:00-05:00<\/StartDateTime>/)
  assert.match(buildUpdateMessage(fixtureRelease()), /<IsProvidedInDelivery>false<\/IsProvidedInDelivery>/)
  assert.match(buildPurgeReleaseMessage(fixtureRelease()), /<ern:PurgeReleaseMessage[\s\S]*<ICPN>012345678905<\/ICPN>/)
})

test('durations normalise to ISO 8601', () => {
  assert.equal(toIsoDuration(201), 'PT3M21S')
  assert.equal(toIsoDuration(3600), 'PT1H')
  assert.equal(toIsoDuration('PT2M'), 'PT2M')
  assert.equal(toIsoDuration(0), null)
})

// ---- audio rules ---------------------------------------------------------------
test('audio: FLAC preferred, plain PCM WAV allowed, other WAV variants rejected', () => {
  const flac = inspectAudioFile(writeFixture('ok.flac', flacBytes()))
  assert.deepEqual([flac.container, flac.sampleRate, flac.channels, flac.bitDepth, flac.durationSeconds], ['FLAC', 44100, 2, 24, 3])
  assert.deepEqual(checkAudioForDelivery(flac), { ok: true, errors: [], warnings: [] })

  const pcm = checkAudioForDelivery(inspectAudioFile(writeFixture('ok.wav', wavBytes())))
  assert.equal(pcm.ok, true)
  assert.match(pcm.warnings[0], /FLAC is the preferred/)

  for (const [name, opts, pattern] of [
    ['float.wav', { formatTag: 3, bitDepth: 32 }, /"float"/],
    ['ext.wav', { formatTag: 0xfffe, bitDepth: 24 }, /"extensible"/],
    ['rf64.wav', { riff: 'RF64' }, /"rf64"/],
    ['mono.wav', { channels: 1 }, /stereo is required/],
    ['lowrate.wav', { sampleRate: 22050 }, /sample rate/]
  ]) {
    const check = checkAudioForDelivery(inspectAudioFile(writeFixture(name, wavBytes(opts))))
    assert.equal(check.ok, false, name)
    assert.ok(check.errors.some((e) => pattern.test(e)), `${name}: ${check.errors}`)
  }
  assert.equal(checkAudioForDelivery(inspectAudioFile(writeFixture('32.flac', flacBytes({ bitDepth: 32 })))).ok, false)
  assert.throws(() => inspectAudioFile(writeFixture('x.mp3', Buffer.from('ID3....'))), /Unsupported/)
})

// ---- batch packaging + delivery ---------------------------------------------------
async function preparedFixture(overrides = {}, { approvalFile, audio, cover } = {}) {
  const release = fixtureRelease(overrides)
  const files = {
    coverArt: cover || writeFixture(`cover-${release.upc}.jpg`, jpegBytes(3000, 3000)),
    audio: audio || {
      QZTST2600001: writeFixture(`t1-${release.upc}.flac`, flacBytes()),
      QZTST2600002: writeFixture(`t2-${release.upc}.wav`, wavBytes({ bitDepth: 24 }))
    }
  }
  return prepareRelease(release, { files, approvalFile: approvalFile || approve(release.upc) })
}

test('prepareRelease + writeBatch produce a DDEX batch with BatchComplete last', async () => {
  const pkg = await preparedFixture()
  assert.ok(pkg.warnings.some((w) => /FLAC is the preferred/.test(w)))
  assert.match(pkg.xml, /<URI>resources\/012345678905_01_001\.flac<\/URI>/)
  assert.match(pkg.xml, /<ContainerFormat>WAV<\/ContainerFormat>/)
  assert.match(pkg.xml, /<ImageHeight UnitOfMeasure="Pixel">3000<\/ImageHeight>/)

  const batchId = makeBatchId(new Date('2026-11-23T08:09:10.123Z'))
  assert.equal(batchId, '20261123080910123')
  const result = await writeBatch([pkg], { outDir: path.join(scratch, 'out'), batchId, senderPartyId: 'PADPIDA0000000001' })
  const releaseDir = path.join(result.batchDir, '012345678905')
  assert.ok(fs.existsSync(path.join(releaseDir, '012345678905.xml')))
  assert.ok(fs.existsSync(path.join(releaseDir, 'resources', '012345678905_01_001.flac')))
  assert.ok(fs.existsSync(path.join(releaseDir, 'resources', '012345678905_01_002.wav')))
  assert.ok(fs.existsSync(path.join(releaseDir, 'resources', '012345678905.jpg')))

  // the hash in the message matches the file actually in the batch
  const delivered = fs.readFileSync(path.join(releaseDir, 'resources', '012345678905_01_001.flac'))
  const md5 = crypto.createHash('md5').update(delivered).digest('hex')
  assert.ok(pkg.xml.includes(`<HashSumValue>${md5}</HashSumValue>`))

  const manifest = fs.readFileSync(result.manifestPath, 'utf8')
  assert.match(manifest, /NumberOfMessages="1"/)
  assert.match(manifest, /URI="012345678905\/012345678905\.xml"/)

  const plan = uploadPlan(result.batchDir)
  assert.equal(plan.at(-1), `BatchComplete_${batchId}.xml`)
  await assert.rejects(writeBatch([pkg], { outDir: path.join(scratch, 'out'), batchId }), /already exists/)
  await assert.rejects(writeBatch([pkg, pkg], { outDir: path.join(scratch, 'out2') }), /twice/)
})

test('delivery is blocked without approval, with bad audio, or bad cover art', async () => {
  const denied = path.join(scratch, 'no-approvals.json')
  await assert.rejects(preparedFixture({}, { approvalFile: denied }), (e) => e instanceof DeliveryBlockedError && /approval/i.test(e.message))

  await assert.rejects(
    preparedFixture({}, { audio: { QZTST2600001: writeFixture('bad1.wav', wavBytes({ formatTag: 3, bitDepth: 32 })), QZTST2600002: writeFixture('ok2.flac', flacBytes()) } }),
    (e) => e instanceof DeliveryBlockedError && e.problems.some((p) => /"float"/.test(p))
  )
  await assert.rejects(
    preparedFixture({}, { audio: { QZTST2600001: writeFixture('only.flac', flacBytes()) } }),
    /no audio file supplied/
  )
  await assert.rejects(preparedFixture({}, { cover: writeFixture('wide.jpg', jpegBytes(3000, 2000)) }), /square/)
  await assert.rejects(preparedFixture({}, { cover: writeFixture('tiny.jpg', jpegBytes(600, 600)) }), /minimum/)
})

test('metadata-only update and takedown send no files', async () => {
  const release = fixtureRelease({ upc: '036000291452', takedownDate: '2027-06-01' })
  const files = { audio: { QZTST2600001: writeFixture('u1.flac', flacBytes()), QZTST2600002: writeFixture('u2.flac', flacBytes()) }, coverArt: writeFixture('u.jpg', jpegBytes(3000, 3000)) }
  const approvalFile = approve(release.upc)
  for (const kind of ['update', 'takedown']) {
    const pkg = await prepareRelease(release, { kind, files, approvalFile })
    assert.equal(pkg.copies.length, 0, kind)
    assert.match(pkg.xml, /<IsProvidedInDelivery>false<\/IsProvidedInDelivery>/)
  }
  const purge = await prepareRelease(release, { kind: 'purge', approvalFile })
  assert.match(purge.xml, /PurgeReleaseMessage/)
})

test('SFTP: config comes from env and BatchComplete is uploaded last', async () => {
  assert.throws(() => sftpConfigFromEnv({}), (e) => e instanceof SftpConfigError && e.missing.includes('DMF_SFTP_HOST'))

  const pkg = await preparedFixture({ upc: '042100005264' })
  const result = await writeBatch([pkg], { outDir: path.join(scratch, 'sftp') })
  const keyPath = writeFixture('id_test', 'not-a-real-key')
  const calls = []
  const client = {
    connect: async (opts) => calls.push(['connect', opts.host, opts.username, opts.privateKey.toString()]),
    mkdir: async (dir) => calls.push(['mkdir', dir]),
    fastPut: async (_local, remote) => calls.push(['put', remote]),
    end: async () => calls.push(['end'])
  }
  const config = sftpConfigFromEnv({ DMF_SFTP_HOST: 'sftp.example.test', DMF_SFTP_USER: 'dmf', DMF_SFTP_PRIVATE_KEY_PATH: keyPath, DMF_SFTP_REMOTE_DIR: '/inbox' })
  const out = await uploadBatch(result.batchDir, config, { client })
  assert.deepEqual(calls[0], ['connect', 'sftp.example.test', 'dmf', 'not-a-real-key'])
  const puts = calls.filter((c) => c[0] === 'put').map((c) => c[1])
  assert.equal(puts.at(-1), `/inbox/${result.batchId}/BatchComplete_${result.batchId}.xml`)
  assert.equal(puts.length, out.uploaded.length)
  assert.deepEqual(calls.at(-1), ['end'])
})
