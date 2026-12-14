# Contributing

Furtherwork is a self-hosted research server. Changes here affect data people
keep for years, so the bar is correctness and review, not speed.

## Before you start

- Open an issue or comment on one before a large change. Small fixes can go
  straight to a pull request.
- Do not add a dependency, replace a framework, or reformat unrelated files
  without agreeing on it first.
- One logical change per pull request. Keep the diff small enough to review in
  one pass.
- Do not include real credentials, private research records, customer data, or
  a `.env` file in a commit.

## Set up

Requirements: Bun 1.4.4 and Node 24.22.1 (both pinned in `.bun-version` and
`.node-version`), plus Docker or a local PostgreSQL 17 server for the database
tests.

```sh
bun install --frozen-lockfile
bunx playwright install chromium
```

`bun run setup:local` writes `deploy/local/.env.services.json` with random
local secrets. Start the local stack with
`docker compose -f deploy/local/compose.yaml up -d --build`. `bun run dev`
starts only the Next.js app and needs a migrated database and environment
variables. The "Local development" section of `README.md` has the full steps
for both, including the first administrator.

## Test and verify

Run the checks that cover what you changed while you work, then the whole
suite before review:

```sh
bun run lint        # Biome, fails on warnings
bun run typecheck   # tsc for the workspace and the web app
bun run test        # unit and contract tests
bun run test:db     # PostgreSQL integration tests
bun run test:e2e    # Playwright, port 3187, fresh server
bun run build       # production build of every app
bun run verify      # all of the above, in that order
```

`bun run test:db` starts a temporary PostgreSQL container and removes it
afterwards. To point it at a PostgreSQL server you already run, set
`TEST_DATABASE_URL` (the format is in `.env.example`); only a loopback host is
accepted. `bun run test:e2e` starts its own web server on port 3187.

`bun run verify` is the gate CI runs (`.github/workflows/ci.yml`). A change
that skips a check must say which one and why in the pull request.

If you change `packages/contracts`, run the contract tests too, and update the
schemas rather than the expectations of a test that already encoded them.

## Style

- Biome formats and lints. `bun run format` writes; `bun run lint` fails on
  warnings.
- TypeScript throughout. No `any` that escapes validation at a boundary.
- Match the surrounding file. Existing helpers and components come before new
  ones.
- Comments explain why a rule exists, not what the next line does.
- Document behaviour in `docs/` when a command, endpoint, tool, or limit
  changes. A doc that names a command that no longer exists is a bug.
- Database changes are new sequential migrations in `packages/db/migrations`.
  Never edit an applied migration.
- Revisions are immutable. A change to a record is a new revision that names
  its parents; nothing in a migration may rewrite history.

## Review expectations

- Every change gets an independent reviewer who did not write it. Authors do
  not approve their own work, and an agent cannot approve the work it wrote or
  the person who ran it.
- The reviewer checks the diff against the stated problem, the tests, and the
  failure modes. Approval means the reviewer would run it on their own server.
- Address or answer every finding. Do not resolve a comment by deleting the
  test that caught it.
- Review within two business days, or hand the review to someone else.
- Security-relevant changes (authentication, tokens, access policy, file
  handling, restore) need a second reviewer who works on that area.
- A pull request that changes operator behaviour (install, upgrade, backup,
  restore, maintenance mode) needs a matching change in `docs/` and a dry run
  of the command on a clean installation.

## Commit and pull request

- Commits use Conventional Commits: `feat:`, `fix:`, `chore:`, `docs:`,
  `refactor:`, `test:`.
- Explain the problem and the decision. The diff shows what changed.
- Never force-push a branch under review.
- Link the issue the change closes.

## Licensing of contributions

- Code and docs you contribute are licensed under Apache-2.0 (`LICENSE`).
- Do not contribute third-party code, fixtures, or data unless you know its
  license and it permits this use. Record the source and license in the pull
  request.
- Research records made in a running installation are not contributions to
  this repository. They stay in the installation and keep their per-revision
  `reuseTerms`.
- A test fixture is test scaffolding, not evidence, and should not contain
  private records from a live installation.
- Never paste private records into an issue, a pull request, or a commit.

`docs/governance.md` defines the reuse terms for each category.

## Security

Do not open a public issue for a vulnerability. Follow `SECURITY.md`.

## Release checklist

A release is a tagged commit plus a build that an operator can install,
upgrade, and restore. Run the checklist in order; stop on the first failure.

1. `bun install --frozen-lockfile` on a clean clone, then `bun run verify`.
2. Confirm the version: `version` in `package.json`, `FURTHERWORK_VERSION` in `.env` and the image tag
   (`FURTHERWORK_IMAGE`, default `furtherwork:0.1.0`) name the same release.
3. Read every change in `packages/db/migrations` since the last release. The
   upgrade path is forward-only; confirm `scripts/admin/upgrade.ts` preflight
   passes against a copy of the previous release's database.
4. Build the image with `docker compose build` and run the new image on a
   clean host with `scripts/install/init.ts` plus the printed
   `bootstrap-admin` command. Sign in and create a project.
5. On a copy of a real database: run `scripts/admin/backup.ts`, restore it
   into an isolated clone with `RESTORE_MODE=isolated_clone`, and require
   `verified: true` with an empty `issues` list.
6. Run the agent path: build `@furtherwork/mcp`, check a profile with
   `--check`, claim and submit one task, and decide the review as a person.
7. Confirm `docs/` matches the commands you ran. Remove any command that no
   longer exists.
8. Confirm `LICENSE` and `docs/governance.md` still describe the artifact
   categories in the release (software, fixtures, research records, tools).
9. Tag the commit, publish the changelog entry with upgrade notes and any
   manual step, and keep the previous release's image available.
10. Have a second person complete steps 4 and 5 from the published docs, not
    from your terminal history. Record what they had to guess; fix the docs
    before announcing the release.
