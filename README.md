<img src="https://github.com/user-attachments/assets/3175ff96-4d7a-4f8b-8699-5ec38a11612e" width="200" alt="libnutri" />

![vibecoded](https://img.shields.io/badge/vibecoded-545454)
[![open-source](https://img.shields.io/badge/open--source-545454)](LICENSE)
[![release](https://img.shields.io/badge/release-tag--v0.0.1-367d55)](https://github.com/hikariatama/libnutri/releases/tag/v0.0.1)
[![CI](https://github.com/hikariatama/libnutri/actions/workflows/ci.yml/badge.svg)](https://github.com/hikariatama/libnutri/actions/workflows/ci.yml)
[![AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-545454)](LICENSE)

> An iPhone nutrition tracker with text, voice and ChatGPT integration. Meals sync through a shared REST and MCP API.

<img src="https://github.com/user-attachments/assets/0582cb9c-76a3-464c-9a78-09f84c3efec9" width="100%" alt="libnutri screenshot" />

## Download

<table>
  <thead><tr><th>Platform</th><th>Download</th></tr></thead>
  <tbody>
    <tr><td>iPhone</td><td><a href="https://github.com/hikariatama/libnutri/releases/download/v0.0.1/libnutri-iphone-unsigned.ipa"><img alt="IPA Unsigned" src="https://img.shields.io/badge/IPA-Unsigned-367d55" /></a></td></tr>
    <tr><td>Server</td><td><a href="https://github.com/hikariatama/libnutri/releases/download/v0.0.1/libnutri-backend.tar.gz"><img alt="TAR.GZ Node 24" src="https://img.shields.io/badge/TAR.GZ-Node%2024-545454" /></a></td></tr>
  </tbody>
</table>

CI replaces the draft for this version on rebuild. Published versions are immutable: new binaries require a new version and manual publication of its draft. Before publication, maintainers can download it from [Releases](https://github.com/hikariatama/libnutri/releases). Checksums: `SHA256SUMS.txt`.

The IPA requires signing with your Apple account before installation.

## Prerequisites

- Node.js 24 and gitleaks.
- Xcode 27 and XcodeGen for the iOS 27 app.

## Development

```sh
npm ci --prefix backend
cp backend/.env.example backend/.env
# Configure backend/.env before starting the server.
npm --prefix backend run build
npm --prefix backend start
```

Open `app/NutritionTracker.xcodeproj` for the iPhone app. Set your signing team locally.

## Checks

```sh
npm run check
```

MCP endpoint: `https://libnutri.avx.so/mcp`. OAuth issuer: `https://libauth.avx.so`.
Each account uses its own OpenRouter key; analysis and transcription happen on the server.

Development, account-isolation and migration rules: [AGENTS.md](AGENTS.md). See [security](SECURITY.md) and [third-party licenses](THIRD_PARTY.md).

## Server rollback from schema v3

Changing only the image back to the v2 server is incompatible with v3 storage
triggers and cancellation columns. Restoring an older backup after accepting new
writes would lose those writes. The rollback command instead preserves the current
business rows and archives v3 metadata inside the same private SQLite database.

Stop the single writer and its workers first. Take a fresh consistent backup and
verify off-host restoration of both `nutri.sqlite` and `oauth/state.sqlite`,
ownership, decryption and spending totals. Keep
the writer stopped while running this command with the new image or a Node 24
backend build:

```sh
node backend/dist/rollback-cli.js \
  --database /data/nutri.sqlite \
  --oauth-database /data/oauth/state.sqlite \
  --writer-stopped \
  --verified-backup '<verified backup reference>' \
  --confirm rollback-v3-to-v2
```

`--writer-stopped` and `--verified-backup` are operator attestations. The flags
cannot stop another process or prove backup freshness, off-host storage or a
successful restoration. Supply a reference, never a credential. The command
prevalidates both databases before its first write and refuses unknown or partial
schemas. Each supported database step commits in its own transaction, comparing
all business rows without printing their contents. The two WAL databases do not
commit atomically together. If execution stops after the nutrition step, keep
every writer stopped and rerun the same command with the same backup reference;
the durable per-database archive identifies completed steps, which are not repeated.
Exact original v2 schemas are already compatible and need no downgrade step; this
also permits recovery when startup upgraded only one database before failing.

Before restarting the old server, verify the downgraded copy with the exact old
image. Keep `_nutri_rollback_v3` private and intact: it retains timestamp, storage
accounting and schema archives across rollback cycles. The updated server restores
archived cancellation timestamps for keys still present on reupgrade and
recalculates storage accounting from current business rows, including writes made
by the old server. It does not restore stale accounting or resurrect deleted rows.
OAuth keeps its own `_nutri_oauth_rollback_v3` archive of schema and family counters.
On reupgrade, counters for surviving families include issuances and refreshes made
by the old writer, derived from retained token rows. New old-writer families receive
their observed issuance counts. Refresh requests during rollback are counted
conservatively and can temporarily throttle refreshing for a minute on reupgrade.
Unexpected deletion of previously observed token rows causes refusal rather than
resetting budgets. Normal expiry and revocation cleanup still belongs to OAuth.
Neither archive is a backup. Before reopening writes, verify both database steps
and the exact old server's nutrition and OAuth behavior on isolated copies. A
failure between commits requires resuming the operation or restoring the verified
pair while writes remain stopped; never restart the application in a mixed state.

The rollback suite can also exercise an exact historical Store build by setting
`LIBNUTRI_ROLLBACK_OLD_DIST` to its directory containing `store.js`, `tenancy.js`
and `oauth.js`
when running the backend tests. Without that explicit fixture, the separate exact
historical Store/OAuth tests are skipped; the synthetic schema and v2 SQL roundtrip tests
still run.

## Web deployment

The root Dockerfile packages `landing/` with the Node backend. Forgejo CI tests,
builds and pins this one image in `deploy/`; infra owns the public route for
`libnutri.avx.so`. Browsers receive HTML at `/`, API clients keep the JSON response,
and REST, OAuth discovery and MCP use the same service. Static assets use an allowlist.
API request sizes remain bounded by the backend, including audio requests.

The separate `deploy/libnutri-landing` workload is retired. Roll out this image
before applying the infra tenant removal, then verify public HTML/assets, OAuth,
REST, MCP and audio. Preserve backend volumes, secrets, backups and both repositories.

Deploy the backend before updating the iOS client. Draft edits now require
`expectedVersion`; clients without it receive a conflict instead of overwriting
a newer draft. Other REST and MCP entry formats remain unchanged.
