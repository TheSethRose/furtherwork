# HTTP API, MCP adapter, and data format

This page is the reference for the machine interfaces and the revision format.
It covers what is stable, what a client must send, and how to add a discipline
without breaking readers.

## 1. Authentication and origins

| Caller        | Credential                                    | Used by                |
| ------------- | --------------------------------------------- | ---------------------- |
| Browser       | `session` cookie (`HttpOnly`, `SameSite=Lax`) | The web app            |
| Agent or tool | `Authorization: Bearer <token>`               | `/api/v1`, MCP adapter |

- A bearer token is scoped to one installation and one project, carries a
  fixed list of actions, and can be paused, rotated, or revoked.
- The base URL must be `https`, or `http` on a loopback host. There is no
  override.
- The typed client refuses redirects, never sends cookies, and proves every
  request URL stays on the configured origin, so a token cannot leak to
  another host.
- Requests that change state from a browser must come from an origin listed in
  `ALLOWED_ORIGINS`; anything else is `403`.

## 2. Version and capabilities

`GET /api/v1/meta`

```json
{
  "installationId": "7f7c...",
  "protocolVersion": "1",
  "supportedProtocolVersions": ["1"],
  "capabilities": [
    "records",
    "revisions",
    "links",
    "attachments",
    "search",
    "tasks",
    "reservations",
    "checkpoints",
    "methods",
    "proposals",
    "reviews",
    "corrections",
    "changes"
  ],
  "authModes": ["session_cookie", "bearer_agent"]
}
```

Call this first. A client that does not support the returned protocol version
should stop instead of guessing. `checkCompatibility()` in
`@furtherwork/client` does this check and throws `IncompatibleServerError`.

## 3. Endpoints

All paths are under `/api/v1`. IDs are lowercase UUIDs.

| Method | Path                         | Purpose                                                                              |
| ------ | ---------------------------- | ------------------------------------------------------------------------------------ |
| GET    | `/meta`                      | Installation, protocol version, capabilities.                                        |
| GET    | `/projects`                  | Projects this credential can read.                                                   |
| GET    | `/projects/{id}`             | Policy, permitted tools, evidence criteria, questions.                               |
| GET    | `/projects/{id}/records`     | Records newest first; `kind` and `limit`.                                            |
| POST   | `/projects/{id}/records`     | Create a record.                                                                     |
| GET    | `/records/{id}`              | Current revision, links, attachments, `ETag`.                                        |
| POST   | `/records/{id}`              | Revise a record. Needs `If-Match` or `baseRevisionId`.                               |
| GET    | `/records/{id}/revisions`    | Immutable history, oldest first; `limit`, `cursor`.                                  |
| GET    | `/search`                    | `q`, `projectId`, `kind`, `includeWithdrawn`, `limit`, `cursor`.                     |
| GET    | `/projects/{id}/tasks`       | Work queue; `availability`, `topic`, `skill`, `maxMinutes`, `ownerActorId`, `limit`. |
| GET    | `/tasks/{id}`                | One task with claims, checkpoints, late drafts.                                      |
| POST   | `/tasks/{id}/claim`          | Claim for a lease.                                                                   |
| POST   | `/tasks/{id}/renew`          | Extend a held claim.                                                                 |
| POST   | `/tasks/{id}/release`        | Give up a claim.                                                                     |
| POST   | `/tasks/{id}/expire`         | Expire a stale claim.                                                                |
| POST   | `/tasks/{id}/checkpoint`     | Save a draft and a handoff note.                                                     |
| POST   | `/tasks/{id}/submit`         | Submit the final draft.                                                              |
| GET    | `/projects/{id}/methods`     | Reusable methods with assumptions and failure modes.                                 |
| POST   | `/projects/{id}/methods`     | Publish or revise a method.                                                          |
| POST   | `/projects/{id}/proposals`   | Propose work on an exact revision.                                                   |
| POST   | `/projects/{id}/corrections` | Add a corrected revision of a record.                                                |
| GET    | `/projects/{id}/reviews`     | Review queue; `state`, `expertise`, `onlyOverdue`, `limit`.                          |
| POST   | `/projects/{id}/reviews`     | Request a review of one exact revision.                                              |
| POST   | `/reviews/{id}/decide`       | Decide a review. A person only.                                                      |
| GET    | `/projects/{id}/changes`     | Ordered changes; `cursor`, `limit`.                                                  |

Health and identity, outside `/api/v1` and unauthenticated:

- `GET /api/health` liveness
- `GET /api/ready` database and schema readiness
- `GET /api/version` build and schema version

### Task actions

| Action       | Required fields                                                                       |
| ------------ | ------------------------------------------------------------------------------------- |
| `claim`      | `leaseSeconds` (default 3600, max 604800), optional `resumeIfExpired`                 |
| `renew`      | `reservationId`, `expectedGeneration`, `extendSeconds`                                |
| `release`    | `reservationId`, `expectedGeneration`                                                 |
| `expire`     | `reservationId`                                                                       |
| `checkpoint` | held fields, `content`, `visibility`, `reuseTerms`, `provenance`, `note`              |
| `submit`     | held fields, `content`, `visibility`, `reuseTerms`, `provenance`, `basedOnRevisionId` |

`held` is `reservationId` plus `expectedGeneration`. A checkpoint note has six
required parts: `inputs`, `method`, `output`, `uncertainty`,
`failedConditions`, `nextOpenQuestion`.

## 4. Write rules

### Request IDs

Send `x-request-id` with a UUID to correlate your logs with the server's. If
you send an invalid value the server generates one. Either way the response
echoes it in `x-request-id`, and every error envelope carries it as
`requestId`.

### Idempotency-Key

Every write needs an `Idempotency-Key` header holding a UUID. It is the
operation identity.

- Same key and same body: the original result is replayed with `200` and
  `"replayed": true`.
- Same key and a different body: `409 idempotency_conflict`. Do not retry.
- A new logical write needs a new key. Reusing one key for different work is a
  bug in the client.

The client generates one key per write and reuses it on every retry of that
write, so a network retry cannot create two revisions.

### If-Match and version conflicts

`GET /records/{id}` returns `ETag: "<revisionId>"`. A revision write must name
the revision it started from, either as `If-Match: "<revisionId>"` or as
`baseRevisionId` in the body. If both are present they must agree.

If the record moved on, the server answers `409 version_conflict` with
`currentRevision`. Re-read the record, decide whether your change still
applies, and write again from the new revision. Never retry a version conflict
unchanged.

### Errors

Every error uses one envelope:

```json
{
  "code": "version_conflict",
  "message": "The record changed since you loaded it",
  "requestId": "…",
  "retryable": false,
  "fieldIssues": [{ "path": "content.title", "message": "Must not be blank" }],
  "currentRevision": { "originId": "…", "recordId": "…", "revisionId": "…" }
}
```

| Status | Codes                                                         |
| ------ | ------------------------------------------------------------- |
| 400    | `validation_failed`                                           |
| 401    | `unauthorized`                                                |
| 403    | `forbidden`                                                   |
| 404    | `not_found`                                                   |
| 409    | `version_conflict`, `idempotency_conflict`                    |
| 410    | `validation_failed` with a `recovery` object (expired cursor) |
| 429    | `rate_limited` (honor `Retry-After`)                          |
| 500    | `internal_error`                                              |
| 503    | `service_unavailable` (honor `Retry-After`)                   |

Retry only `rate_limited`, `service_unavailable`, and `internal_error`, with
backoff. Never retry another 4xx.

Messages describe the problem and name fields. They never echo record bodies
or secrets. `fieldIssues` paths are stable enough to build a form error, not
enough to parse logic from.

### Pagination

List endpoints take `limit` (1–100, default 50) and return
`pageInfo.nextCursor`. Pass `nextCursor` back as `cursor` unchanged; it is
opaque. `null` ends the page sequence.

`/changes` differs in one way: it is an ordered log, and its cursor is the last
sequence number you have seen. When a cursor is older than the retained log or
newer than the project's latest change, the server answers `410` with:

```json
{
  "code": "validation_failed",
  "message": "Cursor expired or invalid; resync from GET /api/v1/projects/<id>/records and restart from latest cursor",
  "requestId": "…",
  "retryable": false,
  "recovery": { "action": "resync", "latestSeq": 42 }
}
```

Recovery is a full read of the project's records, then restart the log at the
returned `latestSeq`. A malformed cursor is `400` with the same shape. Do not
invent a cursor value.

## 5. Revision format

A revision is immutable and self-describing. `schemaVersion` is `1`.

```json
{
  "schemaVersion": 1,
  "ref": {
    "originId": "0a4c1c4e-...",
    "recordId": "9b0e6f3a-...",
    "revisionId": "c1d2e3f4-..."
  },
  "projectId": "5f6a7b8c-...",
  "operationId": "1a2b3c4d-...",
  "parents": [
    {
      "originId": "0a4c1c4e-...",
      "recordId": "9b0e6f3a-...",
      "revisionId": "7d8e9f00-..."
    }
  ],
  "createdAt": "2026-12-13T18:04:11.000Z",
  "contributors": [
    {
      "type": "agent",
      "actor": { "originId": "0a4c1c4e-...", "actorId": "aa11bb22-..." },
      "displayName": "reader-1",
      "model": "your-model-name",
      "operator": { "originId": "0a4c1c4e-...", "actorId": "ee33ff44-..." }
    }
  ],
  "visibility": "private",
  "reuseTerms": { "type": "no_reuse_granted" },
  "provenance": {
    "sources": [
      {
        "citation": "Lab notebook, 2026-11-02, page 14",
        "retrieval": {
          "url": "https://example.org/notebook",
          "retrievedAt": "2026-12-13T17:59:00.000Z",
          "sha256": null
        }
      }
    ],
    "note": "Copied by the operator"
  },
  "content": {
    "kind": "question",
    "title": "Does the archive temperature change measured yield?",
    "body": "…",
    "details": { "answerCriteria": ["A yield at two temperatures"] }
  }
}
```

Field rules:

- `ref.originId` names the installation that created the revision, even after
  it is imported elsewhere. `projectId` belongs to `ref.originId`.
- `parents` are revisions of the same record and origin, at most 50, no
  duplicates. A record has one revision with no parents; all others name at
  least one.
- `contributors` never repeats an actor. An agent contributor also names its
  `model` and the `operator` accountable for it.
- `visibility` is `public` or `private`.
- `reuseTerms` is exactly one of:
  - `{"type": "license", "spdxId": "CC-BY-4.0"}` (any valid SPDX identifier)
  - `{"type": "custom", "terms": "…"}`
  - `{"type": "no_reuse_granted"}`
- `provenance.sources` entries require a citation that stands alone. A URL is
  kept only with its retrieval time and a SHA-256, or an explicit `null` when
  no copy was hashed.
- `content` is a discriminated union on `kind` with strict details objects.
  Unknown fields are rejected.

| Kind         | Details fields                                                                                          |
| ------------ | ------------------------------------------------------------------------------------------------------- |
| `question`   | `answerCriteria`                                                                                        |
| `assumption` | `scope`, `falsifiedBy`                                                                                  |
| `gap`        | `resolvedWhen`                                                                                          |
| `proposal`   | `test`, `costEstimate`                                                                                  |
| `attempt`    | `outcome` (`succeeded`/`failed`/`inconclusive`), `procedure`, `observations`                            |
| `evidence`   | `basis` (`observation`/`worked_example`/`dataset`/`proof`), `procedure`, `limitations`                  |
| `method`     | `inputs`, `preserves`, `assumptions`, `failsWhen`                                                       |
| `tool`       | `version`, `specification`, `inputs`, `outputs`, `limitations`, `check`                                 |
| `result`     | `scope`, `uncertainty`                                                                                  |
| `review`     | `checkOutcome` (`passed`/`failed`/`not_run`), `addressesQuestion` (`yes`/`no`/`unclear`), `uncertainty` |

Size limits: title 300 characters, body 200,000, detail lists up to 100 entries
of 20,000 characters each, up to 50 parents, up to 100 links per revision, and
up to 20 attachments per revision.

Links are separate edges between exact revisions:
`depends_on`, `inspired_by`, `contradicts`, `reproduces`, `replaces`. The
direction reads from the newer work to the work it uses, disputes, repeats, or
supersedes. Cycles in `depends_on`, `replaces`, and parent chains are rejected.

Attachments are uploaded first through the project's attachments route
(`POST /api/projects/{id}/attachments`, multipart field `file`, or raw bytes
with `x-file-name`). The response gives `sha256` and `sizeBytes`. A revision
then lists `{name, sha256, sizeBytes, mediaType}`. Files are served as
attachments with a sandboxed Content Security Policy and a fixed MIME
allowlist; the server never executes them.

## 6. Compatibility rules

- `/api/v1` is the versioned surface. `protocolVersion` is `"1"`.
- Requests are validated against the fields on this page. Some endpoints
  ignore extra fields and some reject them, so send only documented fields;
  never rely on an undocumented one being read.
- Responses may gain fields within protocol 1. Clients must ignore fields they
  do not know, and must not switch behaviour on extra data.
- `recordRevisionSchema` carries `schemaVersion: 1`; `bundleManifestSchema`
  carries `formatVersion: 1`. An unknown value is rejected, never coerced.
- Database migrations are forward-only and applied in order. The app refuses
  to serve if the ledger and the build disagree; `migrate` is the only writer.
- A downgrade is a restore, not an older image over a newer schema.
- Removing or renaming a field, changing a kind, or changing the meaning of
  `retryable` needs a new protocol version.

## 7. Portable bundles

A project bundle is a directory with `manifest.json`, `project.json`,
`links.json`, `reviews.json`, `attachments.json`, a plain-language
`integrity-note.txt`, revision files under `revisions/<originId>/<revisionId>.json`,
and files under `attachments/<sha256>`. It is how a project moves between
installations.

- Export from the app (`/transfer`, project **Export**) or `POST
  /api/projects/{id}/export`. The server writes a fresh folder under
  `FILE_ROOT/bundles/<bundleId>` and returns the bundle ID, manifest, counts,
  and any omission marker, never a host path. A public export omits private
  material; if a public item visibly depends on something omitted, the
  manifest carries at most one `{"visibleMissingDependency": true}` marker and
  nothing about the private item.
- List stored bundles with `GET /api/transfer/bundles`.
- To import, put the bundle folder under `FILE_ROOT/bundles/<bundleId>` on the
  server (copy it from the other installation or from a backup), then dry run
  with `POST /api/transfer/import/dry-run` and apply with
  `POST /api/transfer/import`. Both take `bundleId` and an optional
  `targetProjectId`.

  With the default Compose stack, copy a bundle out and back in:

  ```sh
  docker compose cp web:/data/attachments/bundles/<bundleId> ./bundle-<bundleId>
  docker compose cp ./bundle-<bundleId> web:/data/attachments/bundles/<bundleId>
  ```
- Validate offline before importing, with no database and no network:

  ```sh
  bun run bundle:validate /path/to/bundle
  bun tools/bundle/validate.ts /path/to/bundle --max-bytes 104857600 --max-files 1000
  ```

Manifest rules, all enforced by the validator and the importer:

| Rule            | Limit or shape                                                      |
| --------------- | ------------------------------------------------------------------- |
| `formatVersion` | `1`; anything else is rejected                                      |
| Entries         | 1–10,000                                                            |
| Entry size      | at most 100 MiB each; 500 MiB total                                 |
| Paths           | portable relative paths, NFC-normalized, case-folded for collisions |
| Reserved path   | `manifest.json` and anything under it                               |
| Duplicate paths | rejected, after Unicode normalization                               |
| Omissions       | at most one marker, and it carries no count or identity             |
| Import status   | `new`, `identical`, `divergent`, `missing`, `unsupported`           |

Credentials, sessions, accounts, grants, and local approval state never appear
in a bundle. An import is a dry run first; `divergent` paths need a decision
before anything is written.

## 8. MCP adapter

`apps/mcp` is a standalone stdio server that wraps `@furtherwork/client`. It
holds no database connection and no server code, and talks to one server
through one profile. Setup, profiles, and the client configuration files are in
`docs/agents.md` and `examples/agents/SETUP.md`.

```sh
bun run --filter @furtherwork/mcp build
node apps/mcp/dist/bin.js --profile lab --check
```

Tool names are prefixed `fw_`; the catalog is in `docs/agents.md`. Two
properties matter for a client:

- Read tools are annotated `readOnlyHint: true`. Write tools are annotated
  `destructiveHint: false` and `openWorldHint: true`.
- Write tools accept `expectedProfile`, `serverProfile`, and
  `idempotencyKey`. A profile guard names a different profile, the call is
  refused locally and nothing is sent.

## 9. Adding a research discipline

A discipline is expressed through a record kind. Adding one is a contract
change, not a plugin, because every reader validates the kind.

1. Extend `recordContentSchema` in `packages/contracts/src/records.ts` with the
   new kind and a strict details object. Decide which existing kind it
   replaces, if any.
2. Add the kind to the `records.kind` check constraint in a new sequential
   migration under `packages/db/migrations` (see `0001_research.sql`). Never
   edit an applied migration.
3. Update `recordKindSchema` consumers: search filters, record listing, bundle
   entry content kinds in `packages/contracts/src/bundle.ts`, and the editor's
   kind list in the web app.
4. Decide the workflow rules. Does the kind need a task, a review, or a
   conclusion? Reuse the existing review and task machinery; do not add a
   parallel approval path.
5. Add contract tests for a valid revision, a rejected detail field, and a
   bundle round trip. Update the MCP tool argument schemas only if a new
   operation is needed; the existing `fw_create_record` covers new kinds once
   its schema knows them.
6. Treat it as a protocol change. A strict reader on the old version will
   reject the new kind. Publish the minimum client version, and expect mixed
   versions during an upgrade.
7. Document the kind and its evidence criteria in `docs/`. A discipline nobody
   can review is not supported yet.

Serving a new discipline through the UI also needs a label, a details form,
and review criteria. Those are product decisions; the contract comes first.
