# Versioning and release policy

This document fixes what each version number means, which upgrades this project
supports, which configurations it refuses, and who owns the names and rights
around a release. TODO 21.01, 21.02, and 21.07 are answered here.

## Five independent versions

| What                   | Where it lives                                                     | Current                               | Rule                                                                                         |
| ---------------------- | ------------------------------------------------------------------ | ------------------------------------- | -------------------------------------------------------------------------------------------- |
| Application            | `package.json` (`furtherwork`)                                     | `0.1.1`                               | SemVer. One version per release candidate and image tag.                                     |
| HTTP API protocol      | `/api/v1`, `protocolVersion` in `GET /api/v1/meta`                 | `"1"`                                 | Integers. A new protocol is a new path (`/api/v2`), never a silent change to `v1`.           |
| MCP adapter            | `apps/mcp/package.json` (`@furtherwork/mcp`)                       | `0.0.0`, shipped with the application | Versioned with the application in a release; speaks one protocol version per server profile. |
| Database schema        | `packages/db/migrations/0001`–`0008`                               | `8` migrations                        | Sequential, forward-only. Never edit a shipped migration.                                    |
| Portable bundle format | `manifest.json` `formatVersion`, `schemaVersion` in metadata files | `1`                                   | An importer accepts the versions it names and rejects anything newer.                        |

These numbers move independently. A patch release may add a migration; a
protocol bump never happens inside `/api/v1`; a bundle written by a newer
installation is refused rather than half-imported.

### Application version (`0.1.1`)

SemVer, with the usual pre-1.0 caveat: while the major version is `0`, a minor
bump may include a breaking change. It is called out in the release notes.
`1.0.0` is the first version that promises backward compatibility across minor
releases. Pre-release identifiers (`0.2.0-rc.1`) are allowed for candidates and
are never published as `latest`.

The running installation reports its version from `FURTHERWORK_VERSION`, which
Compose passes to every container. `compose.yaml` and the image tag are built
from the same value so a mismatch is visible in `docker compose config`.

### HTTP API protocol version

`GET /api/v1/meta` returns `protocolVersion: "1"` and
`supportedProtocolVersions: ["1"]`. Clients and agents must read that field and
stop when it is not in their supported set. Additive fields inside `v1` are
allowed; removing, renaming, or re-typing a field requires a new protocol path.
`packages/client` enforces the check, so an old client fails loudly instead of
misreading a response.

### MCP adapter version

The adapter (`@furtherwork/mcp`) is built from the same revision as the server
and ships as a standalone bundle, `furtherwork-mcp-<version>.js`. It is not
independently releasable: a release publishes exactly one adapter build. The
adapter refuses a server whose `protocolVersion` it does not support.

### Database schema version

Migrations are numbered files, `0001_research.sql` through
`0008_search_and_agents.sql`, applied in order and recorded with a checksum.
Rules:

- Applied history must remain an exact, unchanged prefix of the known
  migrations. Editing a shipped migration is a data-corruption bug.
- `scripts/admin/upgrade.ts` takes a full installation backup before applying
  anything, and refuses to run when free space is below 64 MiB.
- `scripts/admin/restore.ts` restores that backup. There is no downgrade path
  in the other direction.
- Compose runs `migrate` as a one-shot gate; `web` and `worker` do not start
  until it succeeds.

### Portable bundle format version

`manifest.json` carries `formatVersion: 1`; `project.json`, `links.json`,
`reviews.json`, and `attachments.json` carry `schemaVersion: 1`. A bundle is
self-verifying: every entry lists its size and SHA-256, and
`integrity-note.txt` states that hashes prove bytes, not trust. Validation is
offline and is what import runs before any write. Use:

```
bun run bundle:validate <bundle-dir>
```

A release candidate ships the same validator as
`furtherwork-bundle-validate-<version>.js`, which needs only Node, no install.

## Supported upgrade paths

| From                                                        | To             | Supported | How                                                                                               |
| ----------------------------------------------------------- | -------------- | --------- | ------------------------------------------------------------------------------------------------- |
| Same application version, new container                     | Same version   | Yes       | `docker compose up -d`; the migrate gate is a no-op.                                              |
| Any `0.x` to a later `0.y`                                  | Later version  | Yes       | Backup, then `upgrade.ts`, then start the new image. Read the release notes for breaking changes. |
| Later `0.y` to an earlier `0.x`                             | Downgrade      | No        | Restore the pre-upgrade backup and run the previous image.                                        |
| Earlier app against a newer database                        | Mixed          | No        | Refused: `upgrade.ts` reports `databaseNewerThanCode` and stops.                                  |
| `protocolVersion: "1"` client against protocol `"2"` server | Cross-protocol | No        | The client fails the version check; upgrade the client.                                           |
| Bundle `formatVersion: 1` into any `1` importer             | Same format    | Yes       | Import validates offline first.                                                                   |
| Bundle `formatVersion: 2` into a `1` importer               | Newer format   | No        | Refused as an unsupported format version.                                                         |
| Restore a full installation backup into the same version    | Same version   | Yes       | `scripts/admin/restore.ts`.                                                                       |
| Restore a backup into an older image                        | Downgrade      | No        | Restore the matching version first, then upgrade forward.                                         |

Pre-upgrade backup is mandatory, not advisory: `upgrade.ts` writes one under
the configured backup directory and copies `.env` (mode 0600) into it.

## Rollback

1. `docker compose down` — keep volumes.
2. Restore the pre-upgrade backup with `bun scripts/admin/restore.ts`.
3. Start the previous image with `FURTHERWORK_IMAGE=<previous tag>`.
4. Wait for `/api/health` to report ready before reopening access.

Rollback restores data, not code paths: a database already migrated forward
will not run under the older image, so step 2 comes before step 3.

## Unsupported configurations

These are refused or warned about explicitly; a bug report that uses one is out
of scope until the configuration changes:

- `web` and `worker` running different image versions.
- Publishing the database port, or running the database outside the internal
  Compose network.
- A reverse proxy without `TRUST_PROXY=true`, or a public listener without TLS.
- Running the container as root, or dropping `no-new-privileges`.
- Applying migrations by hand instead of through the `migrate` gate.
- Editing a shipped migration or rewriting applied history.
- Bundles larger than the portability limits, bundles with symlinks, or
  bundles carrying paths that escape the bundle root.
- Any outbound telemetry or third-party hosted service: the product makes no
  network calls except to the operator's own installation.
- PostgreSQL versions other than the pinned `postgres:17.5-alpine` image.
- Node or Bun versions other than the pinned `24.22.1` / `1.4.4` toolchain.

Every skipped or failed check in a candidate run is recorded in the release
notes or the pull request that produced the candidate. A check is never left
unclassified.

## Names, packages, and rights (TODO 21.01)

- Repository and application name: `furtherwork`. The root `package.json` is
  `private` and named `furtherwork`; it is not published to a registry.
- Workspace packages use the `@furtherwork/*` scope: `client`, `contracts`,
  `core`, `db`, `mcp`, `web`, `worker`. All are `private: true` today, so no
  name is claimed on a public registry. Before publishing any of them, confirm
  the scope is available and owned by the project.
- The `furtherwork` binary name is used by the MCP adapter. Check that the name
  is free in the distribution channel before advertising an install command.
- Software license: Apache-2.0 (`LICENSE`), covering the code in this
  repository.
- Per-revision reuse terms are separate from the software license: each
  revision records `reuseTerms` as `license` (an SPDX identifier), `custom`
  (free text), or `no_reuse_granted`. A bundle export carries those terms with
  the work; importing a bundle never grants rights beyond them.
- Trademark and logo use are not granted by the software license. Do not imply
  endorsement when redistributing a modified build.

Re-check this section against a trademark search and the registry entries
before the first public announcement.

## Release candidate verification

Build and verify locally; nothing is published by these commands:

```
bun scripts/release/build-rc.ts --out dist/release-candidate --version 0.1.1 --sign
bun scripts/release/verify-rc.ts dist/release-candidate
```

The verifier recomputes every SHA-256, rejects missing and unlisted files,
checks the local Ed25519 test signature when present, runs the candidate's own
bundle validator against `example-bundle`, and confirms the required artifacts
exist and are not empty. `.github/workflows/release.yml` runs the same steps,
keeps the build job read-only, and gates every registry or repository write
behind the `release-approval` environment.
