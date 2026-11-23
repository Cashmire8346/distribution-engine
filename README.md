# DMF Distribution Engine

This is the first sequential layer of direct distribution: validate DMF-owned identifiers, generate an ERN 4.3-shaped XML package, and enforce a fail-closed approval gate before delivery is allowed.

## Production-ready pipeline

The project now includes the same production guard rails you want across the rest of DMF:

- CI workflow in `.github/workflows/ci.yml`
- explicit environment validation in `src/config.js`
- fail-closed approval gate in `src/approvals/index.js`
- a delivery boundary in `src/ern/deliver.js`
- no secrets committed via `.env.example` and `.gitignore`

## Run

```bash
npm install
npm test
npm start        # server on http://localhost:3000
npm run electron # desktop app
```

## Approval gate behavior

Delivery is denied by default unless a matching approved record exists in the approval export file.

The gate intentionally fails closed for:

- no approval file present
- missing matching approval record
- pending approval
- rejected approval
- expired approval

This gate is the single delivery boundary future sandbox or agent code must pass through.

## Direct DSP delivery (ERN 4.3)

`src/ern/release.js`, `src/ern/schema.js`, `src/audio/`, `src/batch/` hold the delivery path for direct DSP feeds such as Spotify.

| Piece | What it does |
| --- | --- |
| `buildNewReleaseMessage` | Multi-track ERN 4.3 NewReleaseMessage (Audio profile): parties, sound recordings with ISRC, P-line, file hashes, display artists, credits, cover art, main release + track releases, deals |
| `buildUpdateMessage` | Re-sends the release for the same UPC. Metadata-only by default (`IsProvidedInDelivery=false`, no files resent) |
| `buildTakedownMessage` | Re-sends the release with every deal ending on `takedownDate` |
| `buildPurgeReleaseMessage` | PurgeReleaseMessage: full removal |
| `validateErnAgainstXsd` | Checks a message against the official DDEX ERN 4.3 XSD in `schemas/ddex/ern43` |
| `inspectAudioFile` / `checkAudioForDelivery` | Reads real FLAC/WAV headers. FLAC preferred; plain PCM WAV allowed with a warning; float, extensible, RF64/BW64 WAV rejected; 16/24-bit, 44.1–192 kHz, stereo only |
| `prepareRelease` | Inspects files, hashes them (MD5), builds the message, runs the XSD gate and the approval gate. Throws `DeliveryBlockedError` listing every problem |
| `writeBatch` | Writes `<batchId>/<UPC>/<UPC>.xml` + `resources/`, then `BatchComplete_<batchId>.xml` last |
| `uploadBatch` | SFTP upload with SSH key (env `DMF_SFTP_*`), optional host-key pinning, BatchComplete uploaded last |

Release model notes:

- `releaseType`: `Single` (max 3 tracks), `EP`, `Album`, `Compilation`. ERN 4.3 has no Compilation type, so it is sent as `Album` with `IsMultiArtistCompilation=true`.
- Release-level `credits` (e.g. `{ name, role: 'Producer' }`) are written onto every track, because ERN 4.3 has no Contributor element on a Release. `Producer` maps to DDEX `StudioProducer`; any other DDEX ContributorRole may be used directly.
- `deals`: `territories` **or** `excludedTerritories`, `startDate` (defaults to `releaseDate`) or `startDateTime` for a timed release, optional `commercialModels` / `useTypes`. A track with `streamingEnabled: false` gets no deal.
- `sender.partyId` and `recipient.partyId` must be real DDEX Party IDs (`PADPIDA…`). Nothing is defaulted.

## Important limits

- DDEX schemas in `schemas/ddex/ern43` are © DDEX and used under the DDEX licence; a (free) DDEX Implementation Licence is needed for production use.
- The `BatchComplete` file lists the batch's messages with MD5s. Confirm the exact format each DSP expects during onboarding.
- `generateErn` / `deliverErn` (the original single-track builder) do not pass the DDEX XSD. Use `prepareRelease` for real deliveries.
- No identifier, artist, owner, or DSP party value is bundled. Delivery fails when any required real value is missing.
- Test fixtures exist only inside the automated tests and are never used by the delivery path.
- This package does not submit releases to DSPs, mint identifiers, or bypass approval. Those steps remain later stages.
