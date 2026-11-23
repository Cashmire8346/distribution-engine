// ERN 4.3 message builder (Audio release profile).
//
// Produces NewReleaseMessage (initial delivery, metadata update, takedown) and
// PurgeReleaseMessage. Every message this module produces is meant to pass
// validateErnAgainstXsd() before it is allowed into a delivery batch.
import { validateIsrc, validateUpc, validateIsni } from '../identifiers/index.js'

export class ErnBuildError extends Error {
  constructor(problems) {
    super(`Cannot build ERN: ${problems.join('; ')}`)
    this.name = 'ErnBuildError'
    this.problems = problems
  }
}

export const RELEASE_TYPES = ['Single', 'EP', 'Album', 'Compilation']
export const PARENTAL_WARNINGS = ['Explicit', 'NotExplicit', 'ExplicitContentEdited', 'NoAdviceAvailable']
export const DISPLAY_ARTIST_ROLES = ['MainArtist', 'FeaturedArtist']

// Friendly credit names -> DDEX ContributorRole (AVS 4.3). Any other value is
// passed through unchanged and checked by the XSD gate.
export const CREDIT_ROLE_MAP = {
  Producer: 'StudioProducer',
  CoProducer: 'CoProducer',
  ExecutiveProducer: 'ExecutiveProducer',
  Remixer: 'Remixer',
  Composer: 'Composer',
  Lyricist: 'Lyricist',
  Songwriter: 'ComposerLyricist',
  ComposerLyricist: 'ComposerLyricist',
  Arranger: 'Arranger',
  MixingEngineer: 'MixingEngineer',
  MasteringEngineer: 'MasteringEngineer',
  RecordingEngineer: 'RecordingEngineer'
}

const DEFAULT_COMMERCIAL_MODELS = ['SubscriptionModel', 'AdvertisementSupportedModel']
const DEFAULT_USE_TYPES = ['OnDemandStream', 'NonInteractiveStream']
const DPID_PATTERN = /^PADPIDA[0-9A-Z]{10,11}$/
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/
const DATETIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(Z|[+-]\d{2}:\d{2})$/
const TERRITORY_PATTERN = /^([A-Z]{2}|Worldwide)$/

export function escapeXml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

const text = (value) => typeof value === 'string' && value.trim().length > 0

export function toIsoDuration(value) {
  if (typeof value === 'string' && /^PT(\d+H)?(\d+M)?(\d+(\.\d+)?S)?$/.test(value) && value !== 'PT') return value
  const seconds = Number(value)
  if (!Number.isFinite(seconds) || seconds <= 0) return null
  const whole = Math.round(seconds)
  const h = Math.floor(whole / 3600)
  const m = Math.floor((whole % 3600) / 60)
  const s = whole % 60
  return `PT${h ? `${h}H` : ''}${m ? `${m}M` : ''}${s || (!h && !m) ? `${s}S` : ''}`
}

function sumDurations(tracks) {
  let total = 0
  for (const track of tracks) {
    const match = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/.exec(track.duration)
    total += Number(match[1] || 0) * 3600 + Number(match[2] || 0) * 60 + Number(match[3] || 0)
  }
  return toIsoDuration(total)
}

function displayArtistNameFor(artists, override) {
  if (text(override)) return override
  const mains = artists.filter((a) => a.role === 'MainArtist').map((a) => a.name)
  const featured = artists.filter((a) => a.role === 'FeaturedArtist').map((a) => a.name)
  return featured.length ? `${mains.join(', ')} feat. ${featured.join(', ')}` : mains.join(', ')
}

function checkArtists(artists, where, problems) {
  if (!Array.isArray(artists) || artists.length === 0) {
    problems.push(`${where}: at least one artist is required`)
    return
  }
  if (!artists.some((a) => a?.role === 'MainArtist')) problems.push(`${where}: a MainArtist is required`)
  artists.forEach((artist, i) => {
    if (!text(artist?.name)) problems.push(`${where}: artist ${i + 1} has no name`)
    if (!DISPLAY_ARTIST_ROLES.includes(artist?.role)) problems.push(`${where}: artist ${i + 1} role must be MainArtist or FeaturedArtist`)
    if (artist?.isni && !validateIsni(artist.isni)) problems.push(`${where}: artist ${artist.name} has an invalid ISNI`)
  })
}

function checkCredits(credits, where, problems) {
  if (credits === undefined) return
  if (!Array.isArray(credits)) {
    problems.push(`${where}: credits must be a list`)
    return
  }
  credits.forEach((credit, i) => {
    if (!text(credit?.name)) problems.push(`${where}: credit ${i + 1} has no name`)
    if (!text(credit?.role)) problems.push(`${where}: credit ${i + 1} has no role`)
  })
}

/** Returns a list of problems; empty means the release model is complete. */
export function checkReleaseModel(release, { kind = 'new' } = {}) {
  const problems = []
  if (!release || typeof release !== 'object') return ['release must be an object']

  if (!text(release.messageId)) problems.push('messageId is required')
  if (!DPID_PATTERN.test(release.sender?.partyId || '')) problems.push('sender.partyId must be your real DDEX Party ID (PADPIDA...)')
  if (!text(release.sender?.name)) problems.push('sender.name is required')
  if (!DPID_PATTERN.test(release.recipient?.partyId || '')) problems.push('recipient.partyId must be the DSP DDEX Party ID (PADPIDA...)')
  if (!text(release.recipient?.name)) problems.push('recipient.name is required')
  if (!validateUpc(release.upc)) problems.push('upc is missing or fails the check digit')
  if (kind === 'purge') return problems

  if (!RELEASE_TYPES.includes(release.releaseType)) problems.push(`releaseType must be one of ${RELEASE_TYPES.join(', ')}`)
  if (!text(release.title)) problems.push('title is required')
  if (!text(release.label)) problems.push('label is required')
  if (!text(release.genre)) problems.push('genre is required')
  if (!DATE_PATTERN.test(release.releaseDate || '')) problems.push('releaseDate must be YYYY-MM-DD')
  if (!PARENTAL_WARNINGS.includes(release.parentalWarning)) problems.push(`parentalWarning must be one of ${PARENTAL_WARNINGS.join(', ')}`)
  for (const line of ['pLine', 'cLine']) {
    if (!/^\d{4}$/.test(String(release[line]?.year || '')) || !text(release[line]?.text)) problems.push(`${line} needs a 4-digit year and text`)
  }
  checkArtists(release.artists, 'release', problems)
  checkCredits(release.credits, 'release', problems)

  if (!text(release.coverArt?.file)) problems.push('coverArt.file is required')

  if (!Array.isArray(release.tracks) || release.tracks.length === 0) {
    problems.push('at least one track is required')
  } else {
    const seen = new Set()
    release.tracks.forEach((track, i) => {
      const where = `track ${i + 1}`
      if (!validateIsrc(track?.isrc)) problems.push(`${where}: ISRC is missing or malformed`)
      else if (seen.has(track.isrc)) problems.push(`${where}: duplicate ISRC ${track.isrc}`)
      else seen.add(track.isrc)
      if (!text(track?.title)) problems.push(`${where}: title is required`)
      if (!toIsoDuration(track?.duration)) problems.push(`${where}: duration is required`)
      if (track?.parentalWarning && !PARENTAL_WARNINGS.includes(track.parentalWarning)) problems.push(`${where}: invalid parentalWarning`)
      if (!text(track?.audio?.file)) problems.push(`${where}: audio.file is required`)
      checkArtists(track?.artists || release.artists, where, problems)
      checkCredits(track?.credits, where, problems)
    })
    if (release.releaseType === 'Single' && release.tracks.length > 3) problems.push('a Single may hold at most 3 tracks')
  }

  const deals = release.deals || {}
  if (deals.territories && deals.excludedTerritories) problems.push('deals: use territories or excludedTerritories, not both')
  for (const code of [...(deals.territories || []), ...(deals.excludedTerritories || [])]) {
    if (!TERRITORY_PATTERN.test(code)) problems.push(`deals: invalid territory code ${code}`)
  }
  if (deals.startDateTime && !DATETIME_PATTERN.test(deals.startDateTime)) problems.push('deals.startDateTime must be ISO 8601 with a timezone, e.g. 2027-01-01T00:00:00-05:00')
  if (deals.startDate && !DATE_PATTERN.test(deals.startDate)) problems.push('deals.startDate must be YYYY-MM-DD')

  if (kind === 'takedown') {
    if (!DATE_PATTERN.test(release.takedownDate || '')) problems.push('takedownDate must be YYYY-MM-DD')
  }
  return problems
}

class PartyBook {
  #byKey = new Map()
  parties = []

  ref(name, ids = {}) {
    const key = `${name}|${ids.isni || ''}`
    if (this.#byKey.has(key)) return this.#byKey.get(key)
    const reference = `P${this.parties.length + 1}`
    this.#byKey.set(key, reference)
    this.parties.push({ reference, name, ...ids })
    return reference
  }
}

function partyXml(party) {
  const ids = []
  if (party.isni) ids.push(`<ISNI>${escapeXml(party.isni)}</ISNI>`)
  for (const pid of party.proprietaryIds || []) {
    ids.push(`<ProprietaryId Namespace="${escapeXml(pid.namespace)}">${escapeXml(pid.value)}</ProprietaryId>`)
  }
  return [
    '    <Party>',
    `      <PartyReference>${party.reference}</PartyReference>`,
    `      <PartyName><FullName>${escapeXml(party.name)}</FullName></PartyName>`,
    ids.length ? `      <PartyId>${ids.join('')}</PartyId>` : null,
    '    </Party>'
  ].filter(Boolean).join('\n')
}

function displayArtistsXml(artists, book, indent) {
  return artists.map((artist, i) => `${indent}<DisplayArtist SequenceNumber="${i + 1}"><ArtistPartyReference>${book.ref(artist.name, { isni: artist.isni, proprietaryIds: artist.proprietaryIds })}</ArtistPartyReference><DisplayArtistRole>${artist.role}</DisplayArtistRole></DisplayArtist>`)
}

// Release-level credits are carried on every track, because ERN 4.3 has no
// Contributor element on Release. Track credits come first; duplicates drop.
function mergeCredits(releaseCredits = [], trackCredits = []) {
  const seen = new Set()
  const merged = []
  for (const credit of [...trackCredits, ...releaseCredits]) {
    const role = CREDIT_ROLE_MAP[credit.role] || credit.role
    const key = `${credit.name}|${role}`
    if (seen.has(key)) continue
    seen.add(key)
    merged.push({ ...credit, role })
  }
  return merged
}

function hashXml(hash, indent) {
  if (!hash?.value) return null
  return `${indent}<HashSum><Algorithm>${escapeXml(hash.algorithm || 'MD5')}</Algorithm><HashSumValue>${escapeXml(hash.value)}</HashSumValue></HashSum>`
}

function soundRecordingXml(track, index, release, book, { metadataOnly }) {
  const ref = `A${index + 1}`
  const artists = track.artists || release.artists
  const credits = mergeCredits(release.credits, track.credits)
  const audio = track.audio
  const pLine = track.pLine || release.pLine
  const fileLines = [
    '                <File>',
    `                  <URI>${escapeXml(audio.file)}</URI>`,
    hashXml(audio.hash, '                  '),
    audio.fileSize ? `                  <FileSize>${Number(audio.fileSize)}</FileSize>` : null,
    '                </File>'
  ].filter(Boolean)

  const technical = [
    '            <TechnicalDetails>',
    `              <TechnicalResourceDetailsReference>T${index + 1}</TechnicalResourceDetailsReference>`,
    '              <DeliveryFile>',
    '                <Type>AudioFile</Type>',
    audio.container ? `                <ContainerFormat>${escapeXml(audio.container)}</ContainerFormat>` : null,
    audio.codec ? `                <AudioCodecType>${escapeXml(audio.codec)}</AudioCodecType>` : null,
    audio.channels ? `                <NumberOfChannels>${Number(audio.channels)}</NumberOfChannels>` : null,
    audio.sampleRate ? `                <SamplingRate UnitOfMeasure="Hz">${Number(audio.sampleRate)}</SamplingRate>` : null,
    audio.bitDepth ? `                <BitDepth>${Number(audio.bitDepth)}</BitDepth>` : null,
    ...fileLines,
    metadataOnly ? '                <IsProvidedInDelivery>false</IsProvidedInDelivery>' : null,
    '              </DeliveryFile>',
    track.previewStartSeconds !== undefined
      ? `              <ClipDetails><TechnicalResourceDetailsReference>T${index + 1}C</TechnicalResourceDetailsReference><ClipType>Preview</ClipType><Timing><StartPoint>${Number(track.previewStartSeconds)}</StartPoint></Timing><ExpressionType>Instructive</ExpressionType></ClipDetails>`
      : null,
    '            </TechnicalDetails>'
  ].filter(Boolean)

  const title = track.title
  return [
    '    <SoundRecording>',
    `      <ResourceReference>${ref}</ResourceReference>`,
    '      <Type>MusicalWorkSoundRecording</Type>',
    '      <SoundRecordingEdition>',
    `        <ResourceId><ISRC>${escapeXml(track.isrc)}</ISRC></ResourceId>`,
    `        <PLine><Year>${pLine.year}</Year><PLineText>${escapeXml(pLine.text)}</PLineText></PLine>`,
    ...technical.map((line) => line.replace(/^ {4}/, '')),
    '      </SoundRecordingEdition>',
    `      <DisplayTitleText>${escapeXml(title)}</DisplayTitleText>`,
    `      <DisplayTitle ApplicableTerritoryCode="Worldwide" IsDefault="true"><TitleText>${escapeXml(title)}</TitleText>${text(track.version) ? `<SubTitle SubTitleType="Version">${escapeXml(track.version)}</SubTitle>` : ''}</DisplayTitle>`,
    `      <DisplayArtistName ApplicableTerritoryCode="Worldwide" IsDefault="true">${escapeXml(displayArtistNameFor(artists, track.displayArtistName))}</DisplayArtistName>`,
    ...displayArtistsXml(artists, book, '      '),
    ...credits.map((credit, i) => `      <Contributor SequenceNumber="${i + 1}"><ContributorPartyReference>${book.ref(credit.name, { isni: credit.isni, proprietaryIds: credit.proprietaryIds })}</ContributorPartyReference><Role>${escapeXml(credit.role)}</Role></Contributor>`),
    `      <Duration>${toIsoDuration(track.duration)}</Duration>`,
    `      <ParentalWarningType>${track.parentalWarning || release.parentalWarning}</ParentalWarningType>`,
    track.isInstrumental !== undefined ? `      <IsInstrumental>${Boolean(track.isInstrumental)}</IsInstrumental>` : null,
    text(track.language) ? `      <LanguageOfPerformance>${escapeXml(track.language)}</LanguageOfPerformance>` : null,
    '    </SoundRecording>'
  ].filter(Boolean).join('\n')
}

function imageXml(release, imageRef, { metadataOnly }) {
  const art = release.coverArt
  return [
    '    <Image>',
    `      <ResourceReference>${imageRef}</ResourceReference>`,
    '      <Type>FrontCoverImage</Type>',
    `      <ResourceId><ProprietaryId Namespace="DPID:${release.sender.partyId}">COVER:${release.upc}</ProprietaryId></ResourceId>`,
    '      <TechnicalDetails>',
    `        <TechnicalResourceDetailsReference>T${imageRef.slice(1)}</TechnicalResourceDetailsReference>`,
    art.codec ? `        <ImageCodecType>${escapeXml(art.codec)}</ImageCodecType>` : null,
    art.height ? `        <ImageHeight UnitOfMeasure="Pixel">${Number(art.height)}</ImageHeight>` : null,
    art.width ? `        <ImageWidth UnitOfMeasure="Pixel">${Number(art.width)}</ImageWidth>` : null,
    '        <File>',
    `          <URI>${escapeXml(art.file)}</URI>`,
    hashXml(art.hash, '          '),
    art.fileSize ? `          <FileSize>${Number(art.fileSize)}</FileSize>` : null,
    '        </File>',
    metadataOnly ? '        <IsProvidedInDelivery>false</IsProvidedInDelivery>' : null,
    '      </TechnicalDetails>',
    '    </Image>'
  ].filter(Boolean).join('\n')
}

function dealTermsXml(deals, { endDate }) {
  const territories = deals.excludedTerritories
    ? deals.excludedTerritories.map((c) => `<ExcludedTerritoryCode>${c}</ExcludedTerritoryCode>`)
    : (deals.territories || ['Worldwide']).map((c) => `<TerritoryCode>${c}</TerritoryCode>`)
  let validity
  if (deals.startDateTime) {
    validity = `<ValidityPeriod><StartDateTime>${deals.startDateTime}</StartDateTime>${endDate ? `<EndDateTime>${endDate}T00:00:00Z</EndDateTime>` : ''}</ValidityPeriod>`
  } else {
    validity = `<ValidityPeriod><StartDate>${deals.startDate}</StartDate>${endDate ? `<EndDate>${endDate}</EndDate>` : ''}</ValidityPeriod>`
  }
  const models = (deals.commercialModels || DEFAULT_COMMERCIAL_MODELS).map((m) => `<CommercialModelType>${m}</CommercialModelType>`)
  const uses = (deals.useTypes || DEFAULT_USE_TYPES).map((u) => `<UseType>${u}</UseType>`)
  return `<Deal><DealTerms>${territories.join('')}${validity}${models.join('')}${uses.join('')}</DealTerms></Deal>`
}

function messageHeaderXml(release) {
  const created = release.createdAt || new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
  return [
    '  <MessageHeader>',
    `    <MessageThreadId>${escapeXml(release.threadId || release.messageId)}</MessageThreadId>`,
    `    <MessageId>${escapeXml(release.messageId)}</MessageId>`,
    `    <MessageSender><PartyId>${release.sender.partyId}</PartyId><PartyName><FullName>${escapeXml(release.sender.name)}</FullName></PartyName></MessageSender>`,
    `    <MessageRecipient><PartyId>${release.recipient.partyId}</PartyId><PartyName><FullName>${escapeXml(release.recipient.name)}</FullName></PartyName></MessageRecipient>`,
    `    <MessageCreatedDateTime>${created}</MessageCreatedDateTime>`,
    `    <MessageControlType>${release.testMessage ? 'TestMessage' : 'LiveMessage'}</MessageControlType>`,
    '  </MessageHeader>'
  ].join('\n')
}

function buildNewRelease(release, { kind, metadataOnly = false }) {
  const problems = checkReleaseModel(release, { kind })
  if (problems.length) throw new ErnBuildError(problems)

  const book = new PartyBook()
  const labelRef = book.ref(release.label)
  const tracks = release.tracks.map((t) => ({ ...t, duration: toIsoDuration(t.duration) }))
  const imageRef = `A${tracks.length + 1}`
  const isCompilation = release.releaseType === 'Compilation'
  const releaseType = isCompilation ? 'Album' : release.releaseType
  const dealsInput = { ...(release.deals || {}) }
  if (!dealsInput.startDate && !dealsInput.startDateTime) dealsInput.startDate = release.releaseDate

  const sounds = tracks.map((track, i) => soundRecordingXml(track, i, release, book, { metadataOnly }))
  const image = imageXml(release, imageRef, { metadataOnly })

  const contentItems = tracks.map((_, i) => `          <ResourceGroupContentItem><SequenceNumber>${i + 1}</SequenceNumber><ReleaseResourceReference>A${i + 1}</ReleaseResourceReference></ResourceGroupContentItem>`)
  const mainRelease = [
    '    <Release>',
    '      <ReleaseReference>R0</ReleaseReference>',
    `      <ReleaseType>${releaseType}</ReleaseType>`,
    `      <ReleaseId><ICPN>${release.upc}</ICPN>${text(release.catalogNumber) ? `<CatalogNumber Namespace="DPID:${release.sender.partyId}">${escapeXml(release.catalogNumber)}</CatalogNumber>` : ''}</ReleaseId>`,
    `      <DisplayTitleText>${escapeXml(release.title)}</DisplayTitleText>`,
    `      <DisplayTitle ApplicableTerritoryCode="Worldwide" IsDefault="true"><TitleText>${escapeXml(release.title)}</TitleText>${text(release.version) ? `<SubTitle SubTitleType="Version">${escapeXml(release.version)}</SubTitle>` : ''}</DisplayTitle>`,
    `      <DisplayArtistName ApplicableTerritoryCode="Worldwide" IsDefault="true">${escapeXml(displayArtistNameFor(release.artists, release.displayArtistName))}</DisplayArtistName>`,
    ...displayArtistsXml(release.artists, book, '      '),
    `      <ReleaseLabelReference ApplicableTerritoryCode="Worldwide">${labelRef}</ReleaseLabelReference>`,
    `      <PLine><Year>${release.pLine.year}</Year><PLineText>${escapeXml(release.pLine.text)}</PLineText></PLine>`,
    `      <CLine><Year>${release.cLine.year}</Year><CLineText>${escapeXml(release.cLine.text)}</CLineText></CLine>`,
    `      <Duration>${sumDurations(tracks)}</Duration>`,
    `      <Genre ApplicableTerritoryCode="Worldwide"><GenreText>${escapeXml(release.genre)}</GenreText>${text(release.subGenre) ? `<SubGenre>${escapeXml(release.subGenre)}</SubGenre>` : ''}</Genre>`,
    `      <ReleaseDate ApplicableTerritoryCode="Worldwide">${release.releaseDate}</ReleaseDate>`,
    DATE_PATTERN.test(release.originalReleaseDate || '') ? `      <OriginalReleaseDate ApplicableTerritoryCode="Worldwide">${release.originalReleaseDate}</OriginalReleaseDate>` : null,
    `      <ParentalWarningType>${release.parentalWarning}</ParentalWarningType>`,
    `      <IsMultiArtistCompilation>${isCompilation}</IsMultiArtistCompilation>`,
    '      <ResourceGroup>',
    ...contentItems,
    `        <LinkedReleaseResourceReference>${imageRef}</LinkedReleaseResourceReference>`,
    '      </ResourceGroup>',
    '    </Release>'
  ].filter(Boolean).join('\n')

  const trackReleases = tracks.map((track, i) => [
    '    <TrackRelease>',
    `      <ReleaseReference>R${i + 1}</ReleaseReference>`,
    `      <ReleaseId><ProprietaryId Namespace="DPID:${release.sender.partyId}">${release.upc}_${track.isrc}</ProprietaryId></ReleaseId>`,
    `      <ReleaseResourceReference>A${i + 1}</ReleaseResourceReference>`,
    `      <LinkedReleaseResourceReference>${imageRef}</LinkedReleaseResourceReference>`,
    `      <ReleaseLabelReference ApplicableTerritoryCode="Worldwide">${labelRef}</ReleaseLabelReference>`,
    `      <Genre ApplicableTerritoryCode="Worldwide"><GenreText>${escapeXml(track.genre || release.genre)}</GenreText></Genre>`,
    '    </TrackRelease>'
  ].join('\n'))

  // Track-level streaming switch: a track with streamingEnabled === false gets
  // no deal, so the DSP cannot offer it on its own.
  const endDate = kind === 'takedown' ? release.takedownDate : null
  const releaseRefs = ['R0', ...tracks.map((t, i) => (t.streamingEnabled === false ? null : `R${i + 1}`)).filter(Boolean)]
  const dealList = [
    '  <DealList>',
    `    <ReleaseDeal>${releaseRefs.map((r) => `<DealReleaseReference>${r}</DealReleaseReference>`).join('')}${dealTermsXml(dealsInput, { endDate })}</ReleaseDeal>`,
    '  </DealList>'
  ].join('\n')

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<ern:NewReleaseMessage xmlns:ern="http://ddex.net/xml/ern/43" ReleaseProfileVersionId="Audio" LanguageAndScriptCode="en" AvsVersionId="4">',
    messageHeaderXml(release),
    '  <PartyList>',
    ...book.parties.map(partyXml),
    '  </PartyList>',
    '  <ResourceList>',
    ...sounds,
    image,
    '  </ResourceList>',
    '  <ReleaseList>',
    mainRelease,
    ...trackReleases,
    '  </ReleaseList>',
    dealList,
    '</ern:NewReleaseMessage>',
    ''
  ].join('\n')
}

/** Initial delivery of a release (all resources included in the batch). */
export function buildNewReleaseMessage(release) {
  return buildNewRelease(release, { kind: 'new' })
}

/**
 * Update to a release already delivered. ERN 4 has no update flag: the
 * recipient replaces what it holds for this UPC with the newest message.
 * metadataOnly marks every file as not provided, so no audio or art is resent.
 */
export function buildUpdateMessage(release, { metadataOnly = true } = {}) {
  return buildNewRelease(release, { kind: 'update', metadataOnly })
}

/**
 * Takedown: re-sends the release with every deal ending on takedownDate.
 * The release stays in the DSP's catalog but stops being available.
 */
export function buildTakedownMessage(release) {
  return buildNewRelease(release, { kind: 'takedown', metadataOnly: true })
}

/** Full removal of a release from the recipient's systems. */
export function buildPurgeReleaseMessage(release) {
  const problems = checkReleaseModel(release, { kind: 'purge' })
  if (problems.length) throw new ErnBuildError(problems)
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<ern:PurgeReleaseMessage xmlns:ern="http://ddex.net/xml/ern/43" LanguageAndScriptCode="en" AvsVersionId="4">',
    messageHeaderXml(release),
    `  <PurgedRelease><ReleaseId><ICPN>${release.upc}</ICPN></ReleaseId>${text(release.title) ? `<Title><TitleText>${escapeXml(release.title)}</TitleText></Title>` : ''}</PurgedRelease>`,
    '</ern:PurgeReleaseMessage>',
    ''
  ].join('\n')
}
