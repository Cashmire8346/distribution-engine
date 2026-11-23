import crypto from 'node:crypto'
import {
  validateIsrc,
  validateUpc,
  validateIsni,
  validateGrid,
  validateOwnershipSplit,
  validateReleaseIdentifiers
} from './identifiers/index.js'

export {
  validateIsrc,
  validateUpc,
  validateIsni,
  validateGrid,
  validateOwnershipSplit,
  validateReleaseIdentifiers
}

export { generateErn, validateErnXml } from './ern/index.js'
export { FileApprovalStore, ApprovalGate } from './approvals/index.js'
export { deliverErn } from './ern/deliver.js'

// DDEX ERN 4.3 builder, schema gate, audio rules and batch delivery.
export {
  buildNewReleaseMessage,
  buildUpdateMessage,
  buildTakedownMessage,
  buildPurgeReleaseMessage,
  checkReleaseModel,
  toIsoDuration,
  ErnBuildError,
  RELEASE_TYPES,
  CREDIT_ROLE_MAP
} from './ern/release.js'
export { validateErnAgainstXsd, ERN43_SCHEMA_DIR } from './ern/schema.js'
export { inspectAudioFile, checkAudioForDelivery, hashFile, AudioInspectionError, AUDIO_RULES } from './audio/index.js'
export { prepareRelease, writeBatch, makeBatchId, DeliveryBlockedError, MESSAGE_KINDS, COVER_RULES } from './batch/index.js'
export { uploadBatch, uploadPlan, sftpConfigFromEnv, SftpConfigError } from './batch/sftp.js'

export {
  Roster,
  RosterError,
  ROSTER_SEED,
  ROSTER_ROLES,
  ROSTER_METRIC_SOURCES,
  parseSpotifyArtistUrl,
  validateMetric
} from './roster/index.js'

export {
  StudioStore,
  StudioError,
  SESSION_STATUSES,
  TRACK_KINDS,
  createSession,
  normaliseTrack,
  processAudio
} from './studio/index.js'

export { WorkshopStore, WorkshopError, WORKSHOP_STATUSES, createWorkshopItem } from './workshop/index.js'

export {
  RenderQueue,
  VideoError,
  STYLE_PRESETS,
  JOB_STATES,
  planCuts,
  buildScenes,
  createVideoProject,
  renderFrames
} from './video/index.js'

// Da'Riyah provider adapters - the boundary between this engine and an
// external video model.
export {
  ProviderRegistry,
  ProviderNotConfiguredError,
  PROVIDER_CONTRACT,
  buildClipRequest,
  validateProvider,
  stubProvider
} from './video/providers.js'

// Da'Riyah engine divisions and their real status.
export {
  DIVISIONS,
  DIVISION_STATUS,
  DariyahError,
  listDivisions,
  getDivision,
  engineStatus
} from './dariyah/index.js'

// Da'Riyah Engineering - the gate a generated migration must pass.
export {
  MigrationGate,
  MigrationApprovalStore,
  MigrationGateError,
  MIGRATION_KINDS,
  analyseMigration,
  createMigration,
  digestSql
} from './dariyah/migrations.js'

// Da'Riyah Engineering - code-model adapter contract.
export {
  CodeProviderRegistry,
  CodeProviderError,
  CodeModelNotConfiguredError,
  CODE_PROVIDER_CONTRACT,
  CODE_LANGUAGES,
  buildCodeRequest,
  wrapProposal,
  validateCodeProvider,
  stubCodeProvider
} from './dariyah/code.js'

// Da'Riyah App Builder - sandbox contract for running generated code.
export {
  SandboxRunner,
  SandboxError,
  NoSandboxAvailableError,
  SANDBOX_CONTRACT,
  SANDBOX_LIMITS,
  buildRunSpec,
  validateSandbox,
  NoSandbox
} from './dariyah/sandbox.js'

// Da'Riyah - append-only audit log for generated artefacts.
export { AuditLog, AuditError, AUDIT_EVENTS } from './dariyah/audit.js'

export class InMemoryIdentifierStore {
  #releases = new Map()
  #isrcs = new Map()

  create(release) {
    if (!release || typeof release !== 'object' || !validateReleaseIdentifiers(release)) {
      throw new Error('Release identifiers are invalid')
    }

    const upc = String(release.upc)
    const isrc = String(release.isrc)

    if (this.#releases.has(upc)) {
      throw new Error(`A release with UPC ${upc} is already registered`)
    }
    if (this.#isrcs.has(isrc)) {
      throw new Error(`A release with ISRC ${isrc} is already registered`)
    }

    const record = { ...release, id: crypto.randomUUID(), createdAt: new Date().toISOString() }
    this.#releases.set(upc, record)
    this.#isrcs.set(isrc, record)
    return record
  }

  get(upc) {
    return this.#releases.get(String(upc))
  }
}
