# Operations

Operator procedures for one self-hosted installation. These commands read or
rewrite the whole server; they are not user features.

Run them from the repository root on the host that serves the database. Inside
Compose, the `web` service has the database URL, the attachment volume, and the
app code; that is why the examples use it. `db` is not published, so a script
run directly on the host cannot reach the database.

Every JSON report below is written to standard output. Redirect it into the
backup directory or your monitoring log.

## 1. What to back up

| Artifact                 | Contains                                                             | Restored by                  |
| ------------------------ | -------------------------------------------------------------------- | ---------------------------- |
| Full installation backup | Every table, attachment files, installation identity, schema version | An operator, on the host     |
| Project bundle           | One project's portable export, with `reuseTerms` intact              | A project member, in the app |
| `.env`                   | Database password, session secret, public URL, proxy flags           | The operator, by hand        |

A project bundle is not disaster recovery; a full backup is not shareable data.
The manifest records `backupType`, and `restore` refuses anything that is not
`full_installation_backup`.

Store backups encrypted and off the host. One copy must be immutable
(object lock or append-only bucket) so a compromised server cannot destroy its
own history. The retention schedule and key-splitting procedure are in
`deploy/ops/RUNBOOK.md`.

## 2. Take a backup

Create a host directory the container user can write. On Linux, give it to the
image's user once:

```sh
mkdir -p backups && chmod 700 backups
sudo chown -R 10001:10001 backups   # Linux only; Docker Desktop handles this
```

Then run the backup with a bind mount, so the artifact survives the container:

```sh
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
docker compose run --rm -T --no-deps --entrypoint bun \
  -v "$PWD/backups:/backup" \
  -e BACKUP_OUT_DIR="/backup/full-$STAMP" \
  web scripts/admin/backup.ts
```

The command prints the manifest: artifact paths, SHA-256 digests, byte counts,
revision and attachment counts, and `backupType: "full_installation_backup"`.
It exits non-zero on failure.

`ENV_FILE` is optional. When it names a file the container user can read, the
`.env` is copied into the artifact as `secrets.env` with mode `0600`. Otherwise
copy `.env` into your encrypted archive yourself; it is a small file and rarely
changes, and without it you cannot rebuild the host configuration.

Verify before you move on:

1. `backup-manifest.json` exists and every listed digest is present.
2. The revision and attachment counts in the report are nonzero for a
   populated installation, and zero only if you really have no data.
3. The artifact fits in the space you keep free for two copies.
4. A restore drill (section 3, into an isolated clone) reaches
   `verified: true`. A backup that has never been restored is a guess.

## 3. Restore

Restore always targets a clean installation: the target database must have no
rows in any table, and the attachment root must be empty or absent. Migrations
may have created empty tables; that is still clean. A restore replaces
everything, so never point it at live rows: use a clean host, or stop the stack
and remove the volumes first.

```sh
# 0. Same host only, after verifying the artifact: remove the old volumes.
docker compose down -v

# 1. Start the database and build the schema, but not the app.
docker compose up -d db
docker compose run --rm migrate

# 2. Restore. The backup directory is mounted read-only.
docker compose run --rm -T --no-deps --entrypoint bun \
  -v "$PWD/backups/full-2026-12-13T18-00-00Z:/backup:ro" \
  -e RESTORE_MODE=replace_primary \
  web scripts/admin/restore.ts /backup

# 3. Start the app. Do not run bootstrap-admin: accounts came from the backup.
docker compose up -d
```

The report must say `verified: true` with an empty `issues` array, an
attachment count equal to the manifest, and a `revisionCount` that matches the
backup. Anything else is a failed restore; stop and fix the cause before
starting the app.

Modes and duplicate-write protection:

| Mode                                       | Installation ID | Sessions and agent grants | Use when                                                      |
| ------------------------------------------ | --------------- | ------------------------- | ------------------------------------------------------------- |
| `replace_primary`                          | unchanged       | kept                      | Recovering the same installation on the same host             |
| `isolated_clone`                           | new             | revoked                   | Opening a copy beside the live server                         |
| `replace_primary` + `ROTATE_CREDENTIALS=1` | unchanged       | revoked                   | Moving to a new host or a new operator, or after a compromise |

`isolated_clone` writes a new installation ID and revokes every session and
agent grant, so a restored duplicate cannot accept writes as the original or
impersonate it. A primary restore that keeps the old ID must not run on the same
network as the original; two servers would share credentials. Use
`ROTATE_CREDENTIALS=1` whenever the host or the operator changes.

Restores are refused when the target has rows, when the manifest says another
`backupType`, when a digest does not match, or when the snapshot's installation
ID disagrees with the manifest. Those refusals are the protection; do not work
around them by truncating tables first.

## 4. Upgrade

Two paths, same migrations.

### Compose path (default)

Check out the new release, then set `FURTHERWORK_VERSION` in `.env` to it. The
installer wrote the old version there, and `/api/version` reports that value.
If `.env` sets `FURTHERWORK_IMAGE`, update its tag too.

```sh
docker compose build
docker compose up -d
```

The `migrate` service applies pending migrations in order and must exit 0
before `web` and `worker` start. If it fails, nothing serves the new version.

### Admin path (preflight, backup, lock, verify)

Use this when you want a pre-upgrade backup and an explicit target schema
version:

```sh
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
docker compose run --rm -T --no-deps --entrypoint bun \
  -v "$PWD/backups:/backup" \
  -e TARGET_VERSION=8 \
  -e BACKUP_OUT_DIR="/backup/pre-upgrade-$STAMP" \
  web scripts/admin/upgrade.ts
```

`TARGET_VERSION` is the last migration number in the image
(`ls packages/db/migrations`); the example `8` is this repository's ledger.

It takes the PostgreSQL advisory lock `furtherwork.upgrade` so two upgrades
cannot interleave, runs the read-only preflight, writes a full pre-upgrade
backup, applies migrations in one transaction, then asserts schema
compatibility. The preflight reports:

- current and target schema version, and pending migrations,
- whether the database is older or newer than the build,
- whether the applied ledger is an exact prefix of the migrations in the image,
- whether the storage root is writable and how much space is free.

It refuses when free space is below 64 MiB, when the database is newer than the
code, or when the ledger has been edited. A failure returns
`restoreFromBackup` and does not report success. Do not start the app; restore
that backup, then retry with a fixed build.

### Rollback

Upgrades are forward-only. A rollback is two steps: restore the pre-upgrade
backup, then run the previous image.

```sh
docker compose down
docker compose down -v       # the backup replaces these volumes
git checkout <previous release tag>   # and set FURTHERWORK_VERSION in .env to match
docker compose build
docker compose up -d db
docker compose run --rm migrate
# restore the pre-upgrade artifact as in section 3, with ROTATE_CREDENTIALS=1
docker compose up -d
```

Never run an older image against a newer schema. The startup schema check will
refuse it, and forcing past it can corrupt data.

## 5. Diagnostics

```sh
docker compose exec -T web bun scripts/admin/diagnostics.ts
```

It prints counts, versions, and durations. It never prints a record body,
payload value, token, or secret.

| Field                                                     | Alert when                                           |
| --------------------------------------------------------- | ---------------------------------------------------- |
| `buildVersion`, `schemaVersion`, `pendingMigrationsCount` | build and schema disagree, or pending > 0            |
| `workerLagSeconds`, `workerActive`                        | `workerActive: false`, or lag above 60 s             |
| `failedJobsCount`                                         | above 0                                              |
| `queuedJobsCount`                                         | growing for more than an hour                        |
| `freeSpaceBytes`                                          | below 20% of the volume, or below 5 GiB              |
| `reviewBacklogCount`                                      | above the project's review cap                       |
| `searchIndexLag`                                          | growing across two checks                            |
| `latestBackupAgeSeconds`                                  | above 93,600 (26 hours); set `BACKUP_DIR` to read it |
| `storageWritable`                                         | `false`                                              |

The worker heartbeat is fresh for 30 seconds. To read backup age, mount the
backup directory and pass it:

```sh
docker compose run --rm -T --no-deps --entrypoint bun \
  -v "$PWD/backups:/backup:ro" -e BACKUP_DIR=/backup \
  web scripts/admin/diagnostics.ts
```

## 6. Failed jobs

```sh
docker compose exec -T web bun scripts/admin/jobs.ts list 50
docker compose exec -T web bun scripts/admin/jobs.ts inspect <jobId>
docker compose exec -T web bun scripts/admin/jobs.ts retry <jobId>
```

- `list [limit]` shows failed jobs with state, attempts, and the time they
  became available. Default 20, maximum 200.
- `inspect <jobId>` adds the payload's **key names**, never a value.
- `retry <jobId>` returns the job to pending and resets attempts to 0.

Read the key names before retrying. A job that fails the same way three times
(the default attempt bound) usually needs a code or data fix, not another try.

## 7. Maintenance mode

Set it in `.env` and restart the web service:

```sh
MAINTENANCE_MODE=true
docker compose up -d web
```

`true` or `1` enables it; anything else is off. Writes answer `503
service_unavailable` with `Retry-After: 60` and the message "The installation is
in read-only maintenance mode." Reads, pages already loaded, and health checks
keep working, so people can read while you work. Sign-in and every other write
are refused.

Turn it off the same way:

```sh
MAINTENANCE_MODE=false
docker compose up -d web
```

The worker is not affected. Stop it separately if background jobs must pause:
`docker compose stop worker`.

## 8. Capacity

The installation stores: PostgreSQL data, attachments on the file volume,
bundles under `FILE_ROOT/bundles`, and backups outside the stack.

Sizing rules that come from real limits in the code:

- A single upload is capped by `MAX_UPLOAD_BYTES` (50 MiB by default). Plan for
  several concurrent uploads at that size.
- An exported bundle can reach 500 MiB across 10,000 entries, and each entry is
  at most 100 MiB. `FILE_ROOT/bundles` grows with every export until you prune
  it.
- An upgrade needs free space for its pre-upgrade backup plus 64 MiB. A backup
  is roughly the database plus the attachments, so keep at least twice the
  current data size free.
- The worker is a single process. A growing `queuedJobsCount` with a fresh
  heartbeat means jobs are slower than they arrive: raise the interval of the
  job that feeds the queue, or check the database.

Measure, do not guess:

1. Record `pg_database_size` and the attachment directory size weekly.
2. Record backup artifact size and restore duration monthly.
3. Set the alert thresholds in section 5 from those numbers, not from a vendor
   default.
4. Re-run the restore drill on the real volume before quoting a recovery time.
   The drill dataset in `deploy/ops/RUNBOOK.md` restored in 34 ms; that number
   sizes the procedure, not your data.

## 9. Troubleshooting

| Symptom                                     | Check                                                         | Fix                                                                         |
| ------------------------------------------- | ------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `web` exits at start, logs mention schema   | `docker compose logs migrate`                                 | Run the `migrate` service on the new build; a mismatch is never ignored.    |
| `502` from the proxy                        | `curl 127.0.0.1:3000/api/health`, `docker compose ps`         | Start `web`; check the proxy's upstream target and network.                 |
| Sign-in fails after an install              | `bootstrap-admin` output, `ADMIN_USERNAME`                    | The first-admin command works once and only on an empty installation.       |
| Every browser write answers `403`           | `PUBLIC_URL`, `ALLOWED_ORIGINS`, and the address in the bar   | Set both to the exact origin used, including scheme and port.               |
| Uploads fail at the proxy                   | proxy body limit vs `MAX_UPLOAD_BYTES`                        | Raise both together, then restart.                                          |
| `429` on agent calls                        | grant limits, project automation controls                     | Raise the limit or wait; honor `Retry-After`. A paused grant answers `403`. |
| `409 version_conflict`                      | `currentRevision` in the error                                | Re-read the record and write from the current revision.                     |
| `410` on `/changes`                         | `recovery.latestSeq`                                          | Full-read the project, restart the log from that cursor.                    |
| Worker active but nothing progresses        | `jobs list`, `diagnostics`                                    | Retry failed jobs; check the database connection count.                     |
| Attachments fail with storage errors        | `storageWritable`, volume free space                          | Free space, fix ownership (uid 10001), restart `web`.                       |
| Restore says the target is not empty        | rows in any table                                             | Restore into a clean install; do not truncate.                              |
| Restore says a digest does not match        | the artifact was copied or modified after creation            | Use a verified copy; re-run the backup.                                     |
| Clocks disagree between host and containers | `date -u` on host, `docker compose exec web date -u`          | Fix host time sync; review tokens and sessions issued in the skew window.   |
| Everything is slow after an upgrade         | `pendingMigrationsCount`, `searchIndexLag`, `queuedJobsCount` | Let the worker catch up; check disk latency.                                |

For a suspected compromise: put the installation in maintenance mode, take a
backup, revoke agent grants on `/agents`, revoke every session on the account
page, rotate the session secret (it invalidates every session cookie), then
follow `SECURITY.md`.

## 10. Operator succession

One person is a single point of failure. Two operators, each able to run every
command above, is the minimum.

Keep a written handover record with:

- host and provider, DNS registrar, TLS renewal method, and who holds each
  login;
- the backup locations, retention, encryption recipients, and which custodian
  holds which key share (2-of-3, per `deploy/ops/RUNBOOK.md`);
- the current release tag, the image name, and the last verified restore date;
- administrator usernames, not passwords, and where recovery codes are stored;
- the alert thresholds and where alerts go;
- agent grants in use, who owns each agent, and why it exists.

Before handing over:

1. The incoming operator runs a backup and a restore into an isolated clone on
   a host they control, and reports `verified: true`.
2. They run diagnostics, list failed jobs, and explain each alert.
3. They change the administrator password and generate new recovery codes.
4. Every session from the outgoing operator is revoked on the account page.
5. Grants owned by the outgoing operator are rotated or revoked.
6. The outgoing operator's access to the host, DNS, object storage, and backup
   keys is removed, and the key shares are re-split if they held one.
7. Both operators sign the handover record with the date and the verified
   restore artifact name.

A handover with no restore drill is not a handover. It is a hope.
