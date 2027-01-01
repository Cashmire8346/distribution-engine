# DMF Distribution Engine

This is the first sequential layer of direct distribution: validate DMF-owned identifiers, generate an ERN 4.3-shaped XML package, and enforce a fail-closed approval gate before delivery is allowed.

## Development pipeline

The project now includes the same production guard rails you want across the rest of DMF:

- CI workflow in `.github/workflows/ci.yml`
- explicit environment validation in `src/config.js`
- fail-closed approval gate in `src/approvals/index.js`
- a delivery boundary in `src/ern/deliver.js`
- no secrets committed via `.env.example` and `.gitignore`

## Run

```bash
npm ci
npm test
npm run build
npm start        # local prototype API at http://127.0.0.1:3000
# In a separate terminal, optional local API smoke test:
npm run smoke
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

## Important limits

- This main-branch version has no production authentication. The React dashboard fails closed instead of accepting demo credentials or showing fabricated metrics; the public deployment must wait for the real authentication integration. The prototype HTTP API and Vite servers bind to loopback only.
- The historical Windows installer template requires a separately verified desktop packaging configuration; no desktop release is claimed by this fix.

- The ERN output is structurally validated by the local checks; it has not been validated against the official DDEX XSD.
- No identifier, artist, owner, or DSP party value is bundled. Delivery fails when any required real value is missing.
- Test fixtures exist only inside the automated tests and are never used by the delivery path.
- This package does not submit releases to DSPs, mint identifiers, or bypass approval. Those steps remain later stages.
