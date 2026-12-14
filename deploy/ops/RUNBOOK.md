# Operations runbook

Operator procedures for a self-hosted installation: backup, restore, upgrade,
diagnostics, and the recovery limits this installation has measured.

Nothing here is a user feature. These commands read or rewrite the whole server.

## 1. Two kinds of backup, never mixed

| Artifact                                                            | Contains                                                                                    | Who restores it                 | Command                       |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------- | ----------------------------- |
| Project bundle (`backupType: "project_bundle"`)                     | One project's rights-preserving export, portable to any installation                        | A project owner through the app | Bundle export                 |
| Full installation backup (`backupType: "full_installation_backup"`) | Every table, every attachment file, installation identity, schema version, optional secrets | An operator on the host         | `bun scripts/admin/backup.ts` |

A project bundle is not a disaster recovery artifact. A full backup is not
shareable data. The manifest records `backupType` so the two can never be
confused; the restore command refuses anything that is not
`full_installation_backup`.

## 2. Encrypted storage and key recovery

1. Write backups to an encrypted volume (LUKS, FileVault, or the provider's
   encrypted disk). The manifest stores SHA-256 checksums, not encryption.
2. `secrets.env` is copied with mode `0600` only when `ENV_FILE` is set. Encrypt
   the backup directory yourself before it leaves the host:
   `tar -C <backupDir> -cf - . | age -r <recipient> > backup.tar.age`.
3. Keep the encryption key outside the backup path and outside the host. Two
   custodians each hold one share of a 2-of-3 split; no single person can
   decrypt, and no single loss blocks recovery.
4. Test key recovery every quarter: decrypt a fresh artifact on a machine that
   never held the key, and run `scripts/admin/restore.ts` from it.

## 3. Off-host copies and retention

| Copy                | Location                                                    | Retention                                     |
| ------------------- | ----------------------------------------------------------- | --------------------------------------------- |
| Nightly full backup | Off-host object storage, different provider than the server | 30 days                                       |
| Weekly full backup  | Off-host, versioned or object-locked bucket                 | 12 weeks                                      |
| Monthly full backup | Cold storage, encrypted archive                             | 12 months                                     |
| Pre-upgrade backup  | Host volume plus one off-host copy                          | Until the next successful upgrade is verified |

Never keep the only copy on the host that serves the database. One copy must be
immutable (object lock or an append-only bucket) so a compromised server cannot
destroy its own history.

## 4. Scheduled backup verification

1. Nightly: create the backup, then confirm `backup-manifest.json` exists and
   every artifact hash matches (`restore` verifies them before writing).
2. Weekly: restore the newest backup into an **isolated clone** on a spare host
   and require `verified: true`, `lostRevisions === 0`, and an attachment count
   equal to the manifest.
3. Alert on: missing backup for 26 hours, `latestBackupAgeSeconds` above the
   threshold, `workerActive: false`, `failedJobsCount` above zero, or a restore
   that reports `verified: false`.
4. A backup that has never been restored is a guess. Count only verified
   restores as coverage.

## 5. Diagnostics and failed jobs

Run these inside the stack, where the database is reachable: prefix each with
`docker compose exec -T web`.

```sh
bun scripts/admin/diagnostics.ts   # JSON: versions, worker lag, failed/queued jobs,
                                   # free space, review backlog, index lag, backup age
bun scripts/admin/jobs.ts list 50
bun scripts/admin/jobs.ts inspect <jobId>   # payload key names only, never values
bun scripts/admin/jobs.ts retry <jobId>     # back to pending, attempts reset to 0
```

`diagnostics` never prints record bodies, tokens, or secrets. `inspect` prints
key names so an operator can identify the job type without reading private text.

## 6. Upgrade

1. Run the preflight alone; it is read-only:
   `runUpgradePreflight(sql, { fileRoot, targetVersion })`.
2. Apply the upgrade:
   `TARGET_VERSION=<n> bun scripts/admin/upgrade.ts` with `BACKUP_OUT_DIR` and
   `ENV_FILE` set.
3. The command takes a PostgreSQL advisory lock (`furtherwork.upgrade`) so two
   upgrades can never interleave, runs the preflight, writes a pre-upgrade full
   backup, applies migrations in one transaction, and asserts schema
   compatibility afterwards.
4. A failure returns `restoreFromBackup` and refuses to report success. Do not
   start the app. Restore that backup, then retry with a fixed build.
5. Upgrades are forward-only. A downgrade is a full restore, not an upgrade.

## 7. Restore, rollback, and duplicate protection

| Situation                             | Action                                                                        |
| ------------------------------------- | ----------------------------------------------------------------------------- |
| Migration failed before commit        | Nothing was applied; retry. No restore needed.                                |
| Migration committed, app unhealthy    | Restore the pre-upgrade backup (`replace_primary`), then roll the build back. |
| Data corrupted or lost                | Restore the newest verified backup (`replace_primary`).                       |
| Need a copy alongside the live server | Restore with `mode: "isolated_clone"`.                                        |

```sh
RESTORE_MODE=replace_primary bun scripts/admin/restore.ts <backupDir>
RESTORE_MODE=isolated_clone ROTATE_CREDENTIALS=1 bun scripts/admin/restore.ts <backupDir>
```

The restore refuses a populated target: a clean installation is required. It
verifies every artifact hash before the first write, restores rows in one
transaction with history guards disabled (`session_replication_role = replica`)
so immutable history arrives exactly as written, and verifies revision counts,
attachment hashes, active memberships, and pending work before reporting
`verified: true`.

`isolated_clone` writes a new `installation.id` and revokes every session and
agent grant, so a restored duplicate cannot accept writes on the original's
credentials or impersonate it. `ROTATE_CREDENTIALS=1` does the same revocations
for a primary restore. Counts rotated are in `credentialsRotated`.

## 8. Measured recovery limits

Drill: `tests/recovery/drills.test.ts` (DB-backed, disposable schema, real
files). It creates revisions and an attachment, an active session, an agent
grant, and a pending task; takes a full backup; destroys the database and the
file store; restores into a clean schema and empty file root; then asserts
counts, hashes, rights, and pending work.

Measured 2026-12-13 on the development host, drill dataset (2 revisions, 1
attachment, 1 session, 1 agent grant, 1 open task):

| Limit                                  | Measured        | Notes                                                  |
| -------------------------------------- | --------------- | ------------------------------------------------------ |
| Restore duration (`durationMs`)        | 34 ms           | Excludes copy of a multi-GB file store                 |
| Lost revisions (RPO)                   | 0               | Backup is a repeatable-read snapshot; restore is exact |
| Revision count after restore           | equal to backup | Asserted                                               |
| Attachment digest after restore        | equal to backup | Re-hashed after write                                  |
| Active sessions after `isolated_clone` | 0               | Credentials rotated                                    |
| Agent grants after `isolated_clone`    | 0               | Credentials rotated                                    |

These numbers size the procedure, not production data. Re-measure on real
volume before quoting an RTO: time a restore of the newest off-host backup onto
a clean host and record the wall clock, the artifact size, and
`lostRevisions === 0` in this table.
