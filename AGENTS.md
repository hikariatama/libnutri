# Working on libnutri

## Build and check

- `backend/` is Node.js 24/TypeScript/SQLite with shared REST and MCP behavior; `app/` is the iOS app and shared Swift package; `landing/` is served by the backend.
- Install with `npm ci --prefix backend`; run `npm run check` at the root. It checks formatting, types, backend tests, Swift tests where available, and secrets.
- Format TypeScript/frontend files with Prettier and Swift with `swift format`. Use mocked AI/providers and isolated temporary data in tests; never spend real provider credit.
- Generate the Xcode project from `app/project.yml`. Supply the signing team locally. Preserve the bundle ID, OAuth scheme and account audiences.
- Keep native, backend, physical-device and deployed acceptance evidence separate. Do not install applications or deploy as part of ordinary checks.

## Accounts, operations and storage

- Derive identity only from verified audience/scope-bound authentication. Scope all storage, workers, operation IDs and long-poll state to the authenticated account; foreign IDs return not found.
- Sign-out cancels pending requests and rejects late responses. Failed local cleanup must persist a marker that blocks restoration/new sign-in until cleanup succeeds; revocation is best effort.
- Each account owns its encrypted provider key, meals, settings and lifetime spending. Preserve master keys, authenticated encryption context and exact decimal billing.
- Reuse operation/entry identifiers for retries, require expected versions for edits and keep prior results on failure. Save-only retries must not start another paid provider call.
- Cancellation and deletion are durable/idempotent across late completions and restarts. Explicit nutrition must not invoke AI; reanalysis is an explicit paid operation.
- Keep admission, request, audio, storage and history limits enforced transactionally across REST/MCP. Reject overload before consuming upstream resources; never silently discard meals or lifetime spending.
- Migrations are transactional, repeatable and fail closed. An incorrect owner or master key must not create an empty replacement database or cross-account mapping.
- Before stateful production changes, verify an off-host online backup and restoration, including ownership, decryption, counts and spending. Rollback pairs schema-compatible code/data and must not overwrite newer writes.
- Delete import archives only after acknowledged import; failed deletion remains visible and retryable. Exclude private archives from device backups and version control.
- Production data, credentials, keys, actual host inventories and recovery reports belong outside the repository. Retain manual deployment, persistent storage and the previous rollback image/configuration.

## Repository and releases

- Keep current development instructions in this file; do not add a documentation archive or a `docs/` directory.
- Keep README files concise and user-facing. Preserve licenses, third-party notices and asset attribution.
- Use synthetic fixtures. Never commit credentials, account data, private profiles, databases, local diagnostics, dependencies or build products.
- Keep one commit per version on `main`, named `vX.Y.Z`, with the matching version tag. Do not invent versions for repository maintenance.
- Published history, tags and assets may be replaced only with explicit owner authorization. Report source checks, builds, publication and deployed behavior separately.
- Keep deployment mirrors on the same reviewed source commit. A Git push does not authorize deployment or installation.
