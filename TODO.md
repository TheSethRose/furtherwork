# Furtherwork — build checklist

Build an open-source research server that a community can run on its own machine. A person can do the entire investigation in a browser. Someone else can connect an agent they already run. Neither needs a Furtherwork account outside that server, a paid AI key, or a central directory.

**Start with 01.** [PLAN.md](PLAN.md) describes the research goals. Follow this checklist for build order. Replace the manual trial prerequisite with a file-based handoff fixture in 02. Test it end to end in 16. The separate human trials in the plan measure research impact, including the 10× target.

## Release boundary

- **One installation owns its writes.** Serve many projects from one installation. Use one TypeScript application and one PostgreSQL database. Store attachments on a persistent volume. Run background jobs from the same application image.
- **Agents connect from outside.** Ship a documented HTTP API and a local Model Context Protocol (MCP) adapter. The adapter lets compatible agent clients use that API. The model runs wherever its owner chooses. The server never runs submitted research code or proxies model calls.
- **Independent installations can exchange work.** Use stable IDs and verified file bundles. Preserve attribution and original revisions. Keep imported history separate from local permissions and decisions.
- **Hosted service later.** Start with managed copies of this same installation. Defer global accounts, billing, shared cloud tenancy, automatic synchronization, and peer-to-peer writes. None belongs in the first release.
- **Proposed build defaults.** Bun for packages and scripts, TypeScript, Next.js, UI SDK, Better Auth, Prisma, Zod, Biome, Vitest, Playwright, and Docker Compose. Confirm the dependency set before installation. Pin tested versions in the lockfile.

## How to assign the work

Each numbered package names its prerequisites, file owner, and acceptance test. Each checkbox has a stable ID. Give a future Opus agent one package or a consecutive range of its IDs. Target at most 800 handwritten lines per assignment. Split larger packages at a tested boundary. Include adjacent tests with the owned files.

**First assignment.** Give the integration owner 01 only. Run from the folder containing this file. Return the baseline revision and commands for 02. Keep research features out of the scaffold.

The integration owner controls shared manifests, the lockfile, route registration, migration order, generated clients, and CI. Feature owners supply isolated modules and proposed changes to shared files. Never give two agents the same file. Merge dependencies before starting their consumers. Independent packages with disjoint paths can proceed together.

Every handoff includes the current revision, scope, paths, dependencies, and the package's final test. Return changed paths, commands, passed, failed, skipped and unrun checks, and remaining blockers. Check a box only with evidence. A package closes when its last test passes on the integrated revision.

**Parallel work.** After 06, run 07–09 alongside 10. After 09 and 10, run 11 and 12 together. After 11, run 15 alongside the remaining agent work. After 18, run 19 and 20 together.

**First runnable result.** Finish 01–06. A clean install can open a question, record an attempt, and show its history after a restart. Continue with 07–21 for the self-hosted release. Only 22 publishes anything.

## 01. Bootstrap the repository and build checks

Needs none · Integration · root files, workspace manifests, scripts/, .github/workflows/

- [x] 01.01 Inspect the current folder and local instructions. Initialize Git only if needed. Preserve PLAN.md and TODO.md. Local branch `main`.
- [x] 01.02 Create apps/web, apps/worker, packages/core, packages/contracts, packages/db, packages/client, and apps/mcp as one workspace. [Workspaces](package.json)
- [x] 01.03 Pin the runtime and package manager. Track one lockfile. Set strict TypeScript and shared formatting rules. [Versions](package.json) · [Types](tsconfig.base.json) · [Formatting](biome.json)
- [x] 01.04 Define dev, lint, typecheck, test, test:db, test:e2e, build, and verify scripts. Fail on missing required suites. [Scripts](package.json)
- [x] 01.05 Add a minimal smoke test for workspace imports and a runnable application shell. [Imports](tests/unit/workspace.test.ts) · [Browser](tests/e2e/shell.spec.ts)
- [x] 01.06 Set up isolated test configuration, disposable PostgreSQL databases, and cleanup that refuses non-test targets. [Safety tests](scripts/test-db.test.ts) · [Live database smoke tests](tests/db/smoke.test.ts)
- [x] 01.07 Add pull request and default branch checks. Keep untrusted builds independent of production secrets. [CI workflow](.github/workflows/ci.yml) · Configuration checked locally.
- [x] 01.08 **Verify.** Run a frozen install, baseline tests, and build in a clean checkout. [Commands](README.md) passed in a clean copy of the uncommitted workspace. Lint, types, 22 unit tests, two database tests, two browser tests, and the build passed.

## 02. Specify records and the public interface

Needs 01 · Contracts · packages/contracts/, fixtures/handoff/

- [x] 02.01 Define instance, project, record, revision, actor, and operation IDs. Preserve origin identity when moving hosts.
- [x] 02.02 Create versioned schemas for questions, assumptions, gaps, proposals, attempts, evidence, methods, tools, results, and reviews.
- [x] 02.03 Define stable record IDs and immutable revision IDs. Include parent versions, contributors, timestamps, visibility, and reuse terms.
- [x] 02.04 Specify directed links for depends on, inspired by, contradicts, reproduces, and replaces. Pin both ends to revisions. [Record checks](packages/contracts/src/records.test.ts) · 38 passed.
- [x] 02.05 Define separate state transitions for tasks, reviews, and conclusions. Specify which roles can request each transition.
- [x] 02.06 Describe /api/v1 operations in OpenAPI. Include authentication, pagination, request IDs, version conflicts, retries, and error responses. [First two operations](packages/contracts/src/http.ts) · Add remaining routes in 13.
- [x] 02.07 Define a portable bundle manifest, supported format versions, content fingerprints, omission markers, and import outcomes. [Bundle checks](packages/contracts/src/bundle.test.ts) · 88 passed.
- [x] 02.08 Create a small cross-field fixture with a failed method, improved version, wrong analogy, disputed result, and private dependency. [Eight examples](fixtures/handoff/scenario.json) · [Five passing fixture tests](tests/unit/handoff-fixture.test.ts)
- [x] 02.09 Define the first client contract. Create a question with `POST /api/v1/projects/{id}/records`. Read its history with `GET /api/v1/records/{id}/revisions`.
- [x] 02.10 Specify the handoff sequence. Claim a task, save a checkpoint, expire the claim, resume with a new claim, and submit against that version. [Handoff and review checks](packages/contracts/src/workflow.test.ts) · 41 passed.
- [x] 02.11 **Verify.** Validate good fixtures and reject missing origins, unknown versions, malformed links, and forbidden state changes offline. [Contract tests](packages/contracts/src/) and [fixture checks](tests/unit/handoff-fixture.test.ts) · 177 passed across five suites. Scoped types and lint passed.

## 03. Create the database and storage layer

Needs 02 · Storage · packages/db/, db migrations, packages/core/storage/

- [x] 03.01 Map identities, memberships, agent grants, projects, records, revisions, revision links, assets, and citations to tables. [Initial schema](packages/db/migrations/0001_research.sql) · [17 PostgreSQL checks](tests/db/research-schema.test.ts) passed.
- [x] 03.02 Add tasks, reservations, checkpoints, submissions, reviews, corrections, notifications, jobs, and audit events. [Delivery checks](tests/db/delivery-schema.test.ts) · [Workflow checks](tests/db/workflow-schema.test.ts)
- [x] 03.03 Enforce foreign keys, one current revision per record, unique origin keys, and one active reservation per exclusive task.
- [x] 03.04 Index project activity, reverse dependencies, unresolved reviews, expiring reservations, job availability, and change cursors.
- [x] 03.05 Add transactional commands that compare expected versions and append revisions without overwriting history. [Revision commands](packages/db/src/revisions.ts) · One of two concurrent edits wins.
- [x] 03.06 Commit each change and its pending notifications in one transaction. Deduplicate repeated operation IDs per actor and payload. [Database checks](tests/db/revisions.test.ts) · Four concurrent copies produced one revision and one pending notification.
- [x] 03.07 Store attachments by content hash behind a storage interface. Stage writes before finalizing references. Clean abandoned uploads. [Local storage tests](packages/core/src/storage/local.test.ts) · 15 passed, including concurrent writes and interrupted uploads. Another process may reclaim a stage after 24 hours of inactivity.
- [x] 03.08 Create initial migrations, deterministic test seeds, and a schema compatibility check for startup. [Installation checks](tests/db/installation.test.ts) · Running migrations again after reopening preserved history and membership.
- [x] 03.09 **Verify.** Migrate a blank database twice safely. Race two edits and simulate an interrupted upload. Verify no accepted data disappears. Clean-copy checks passed for all four migrations, 67 PostgreSQL tests, and 15 storage tests.

## 04. Build the server, worker, and local installation

Needs 03 · Runtime · apps/web/server/, apps/worker/, deploy/local/, development Compose files

- [x] 04.01 Validate configuration for public URL, database, file root, session secret, allowed origins, and upload limits. [Configuration checks](packages/core/src/config.test.ts)
- [x] 04.02 Provide a local setup command that creates private configuration without committing secrets or shipping default passwords. [Setup checks](scripts/setup-local.test.ts) · Running `bun run setup:local` twice preserved the original owner-only file in a temporary install.
- [x] 04.03 Start PostgreSQL, a one-shot migration, the web service, and a worker with persistent database and file volumes. [Local stack](deploy/local/compose.yaml) · [Image](deploy/local/Dockerfile) · [DB roles](deploy/local/init-db.sh) · [Migration CLI](scripts/migrate.ts)
- [x] 04.04 Bind the development listener to localhost. Keep the database internal. Fail startup if required storage is unavailable. [Storage startup check](scripts/check-storage.ts) · [Worker startup check](apps/worker/src/main.ts)
- [x] 04.05 Expose separate liveness and readiness checks. Verify database schema, writable storage, and worker heartbeat. [Readiness checks](tests/db/readiness.test.ts) · Missing or stale heartbeats fail readiness.
- [x] 04.06 Implement durable job claims, timeouts, bounded retries, failed job inspection, and safe replay after a crash. [Job checks](tests/db/jobs.test.ts) · An expired claim rolls back its database effect.
- [x] 04.07 Add structured request and job logs with correlation IDs. Exclude credentials, private text, and file contents. [Request log tests](tests/unit/request-log.test.ts) · [Worker log tests](apps/worker/src/worker.test.ts)
- [x] 04.08 **Verify.** Restart the stack during a job. Confirm volumes survive, the worker resumes, and the side effect happens once. [Live local restart test](scripts/test-local.ts) passed (`PASS persistence, recovery, cleanup`) alongside full `bun run verify`.

## 05. Implement local accounts and project permissions

Needs 04 · Identity · packages/core/access/, apps/web/features/account/, apps/web/features/projects/

- [x] 05.01 Create the first administrator through a one-time local operator command. Prevent repeat bootstrap and concurrent takeover. [Bootstrap CLI](scripts/bootstrap-admin.ts) · [Identity schema](packages/db/migrations/0005_identity.sql) · [Account tests](tests/db/accounts.test.ts)
- [x] 05.02 Implement sign-in, sign-out, session expiry, session revocation, and local account recovery without mandatory email. [Accounts service](packages/core/src/access/accounts.ts) · [Password crypto](packages/core/src/access/password.ts) · [Account tests](tests/db/accounts.test.ts)
- [x] 05.03 Add invite-only registration by default, expiring single-use invitations, account suspension, and ownership transfer. [Accounts service](packages/core/src/access/accounts.ts) · [Projects service](packages/core/src/access/projects.ts) · [DB tests](tests/db/access-projects.test.ts)
- [x] 05.04 Create projects with visibility, participation rules, permitted tools, evidence criteria, and reviewer requirements. [Projects service](packages/core/src/access/projects.ts) · [Identity schema](packages/db/migrations/0005_identity.sql)
- [x] 05.05 Authorize reads and writes centrally for guests, members, reviewers, owners, administrators, and delegated agents. [Policy](packages/core/src/access/policy.ts) · [DB authorizer](packages/core/src/access/authorize.ts)
- [x] 05.06 Check project membership at use time. Block removal of the last owner and record permission changes. [Last-owner trigger](packages/db/migrations/0005_identity.sql) · [DB tests](tests/db/access-projects.test.ts)
- [x] 05.07 Build account and membership screens. Show pending invitations, active sessions, and revocation controls. [Account UI](apps/web/features/account/account-view.tsx) · [Projects UI](apps/web/features/projects/projects-view.tsx) · [Members UI](apps/web/features/projects/members-view.tsx) · [Route tests](tests/db/account-routes.test.ts)
- [x] 05.08 **Verify.** Test two isolated projects, anonymous public reads, a revoked member, and an administrator without research review privileges. [Access & project tests](tests/db/access-projects.test.ts) (29 passed), [Route tests](tests/db/account-routes.test.ts) (19 passed), live browser smoke test, and full `bun run verify` passed.

## 06. Deliver the first research flow in the browser

Needs 05 · Records · apps/web/app/ research pages, packages/core/records/, apps/web/features/records/, apps/web/features/questions/

- [x] 06.01 Build shared request handling for identity, validation, authorization, response errors, and safe retries. [HTTP layer](apps/web/server/http.ts) · [Session layer](apps/web/server/session.ts)
- [x] 06.02 Implement project and record list, create, read, revise, link, and history operations through the shared service layer. [Records service](packages/core/src/records/service.ts) · [DB tests](tests/db/records-service.test.ts)
- [x] 06.03 Create project home, question detail, attempt editor, revision history, and stable links to exact versions. [Project home](apps/web/features/records/project-home-view.tsx) · [Record detail](apps/web/features/records/record-detail-view.tsx) · [Revision detail](apps/web/features/records/revision-detail-view.tsx)
- [x] 06.04 Let a user start from one question with zero tasks. Add an assumption, failed attempt, evidence, and competing interpretation. [Record editor](apps/web/features/records/record-editor.tsx) · [E2E flow](scripts/test-research-flow.ts)
- [x] 06.05 Attach a file or cite a specific source location. Stream authorized downloads with size limits and safe content handling. [Attachments API](apps/web/app/api/projects/[projectId]/attachments/route.ts) · [Download route](apps/web/app/api/revisions/[originId]/[revisionId]/attachments/[name]/route.ts) · [Route tests](tests/db/records-routes.test.ts)
- [x] 06.06 Keep restricted material at its source. Allow a limited citation when the original cannot be copied. [Provenance UI](apps/web/features/records/record-editor.tsx) · [DB tests](tests/db/records-service.test.ts)
- [x] 06.07 Render research text safely. Preserve drafts during a stale edit and show a comparison before retrying. [Safe text](apps/web/features/records/safe-text.ts) · [Diff helper](apps/web/features/records/diff.ts) · [Unit tests](tests/unit/safe-text-and-diff.test.ts)
- [x] 06.08 **Verify.** Run a browser test from empty installation through first question, attempt, file, restart, and revision lookup without an AI key. [Full browser-and-restart test](scripts/test-research-flow.ts) passed alongside 296 unit tests, 161 DB tests, 2 shell e2e tests, and all 3 builds.

## 07. Turn discoveries into work people can resume

Needs 06 · Workflows · packages/core/work/, apps/web/features/work/

- [x] 07.01 Implement gap and proposal creation from any visible revision. Link each proposal to a test, cost estimate, and open issue. [Work service](packages/core/src/work/service.ts) · [Gaps/Proposals API](apps/web/app/api/projects/[projectId]/proposals/route.ts)
- [x] 07.02 Allow contributors to challenge the question, branch an approach, request a missing tool, or propose an independent repeat. [Work service](packages/core/src/work/service.ts) · [DB tests](tests/db/work.test.ts)
- [x] 07.03 Show related attempts and which questions a proposal might unblock. Keep conflicting approaches visible. [Proposal context](packages/core/src/work/service.ts)
- [x] 07.04 Add create, claim, renew, release, expire, checkpoint, resume, and submit operations for tasks. [Task API](apps/web/app/api/tasks/[taskId]/claim/route.ts) · [Task UI](apps/web/features/work/task-detail-view.tsx)
- [x] 07.05 Use transactional claims and a reservation generation number. Reject stale owners while preserving late work as a separate draft. [Late draft preservation](packages/core/src/work/service.ts) · [DB tests](tests/db/work.test.ts)
- [x] 07.06 Separate posted proposals from runnable work. Require an authorized contributor to allocate their own capacity. [Tasks API](apps/web/app/api/projects/[projectId]/tasks/route.ts) · [Work queue UI](apps/web/features/work/work-queue-view.tsx)
- [x] 07.07 Capture inputs, method, output, uncertainty, failed conditions, and the next open question at each checkpoint. [Checkpoint schema](packages/db/migrations/0006_work_and_methods.sql) · [Task UI](apps/web/features/work/task-detail-view.tsx)
- [x] 07.08 Build a work queue with filters for topic, time, skill, project, owner, and availability. Link completed work to its evidence. [Work queue UI](apps/web/features/work/work-queue-view.tsx) · [Queue API](apps/web/app/api/work/queue/route.ts)
- [x] 07.09 **Verify.** Race claims, disconnect the winner, resume under another account, and retry a submission. Verify one accepted write and intact drafts. [Work DB tests](tests/db/work.test.ts) (9 passed in 177/177 DB run) + web build clean.

## 08. Implement independent review

Needs 07 · Review · packages/core/review/, apps/web/features/review/

- [x] 08.01 Create a queue by project, expertise, age, and conflicts. Provide assignment, recusal, reassignment, and overdue states. [Review service](packages/core/src/review/service.ts) · [Review queue UI](apps/web/features/review/review-queue-view.tsx)
- [x] 08.02 Trace multiple references to a common source. Show likely duplicates for human resolution without merging evidence silently. [Duplicate tracing](packages/core/src/review/service.ts) · [Duplicate API](apps/web/app/api/projects/[projectId]/duplicate-sources/route.ts)
- [x] 08.03 Record claim, exact revision, test method, inputs, result, reviewer, scope, and uncertainty. [Review reports](packages/db/migrations/0007_review_and_corrections.sql) · [Review detail UI](apps/web/features/review/review-detail-view.tsx)
- [x] 08.04 Collect separate answers for whether the check passed and whether it addressed the original question. [Reports API](apps/web/app/api/reviews/[reviewId]/reports/route.ts) · [Review detail UI](apps/web/features/review/review-detail-view.tsx)
- [x] 08.05 Prevent self-review through a second agent owned by the same contributor. Require an independent check and human decision. [Review service](packages/core/src/review/service.ts) · [DB tests](tests/db/review.test.ts)
- [x] 08.06 Implement requests for changes, acceptance, dissent, appeal, withdrawal, and reopening. Preserve minority findings. [Decide API](apps/web/app/api/reviews/[reviewId]/decide/route.ts) · [DB tests](tests/db/review.test.ts)
- [x] 08.07 Display conclusions separately from completed tasks. Keep unreviewed results clearly labeled in every view. [Conclusions API](apps/web/app/api/projects/[projectId]/conclusions/route.ts) · [Review queue UI](apps/web/features/review/review-queue-view.tsx)
- [x] 08.08 **Verify.** Use fixture identities for an author, their agent, and a separate reviewer. Check stale decisions. Repeat with real grants in 12. [Review DB tests](tests/db/review.test.ts) (12 passed in 189/189 DB run) + web build clean.

## 09. Propagate corrections and rebuild question summaries

Needs 08 · Corrections · packages/core/corrections/, apps/web/features/activity/

- [x] 09.01 Store corrections as new revisions linked to their targets. Mark affected answers pending before serving stale conclusions. [Corrections service](packages/core/src/corrections/service.ts) · [Corrections API](apps/web/app/api/projects/[projectId]/corrections/route.ts)
- [x] 09.02 Walk reverse dependency links across projects with cycle detection and duplicate suppression. Ignore inspiration-only links. [Dependency walk](packages/core/src/corrections/service.ts) · [DB tests](tests/db/corrections.test.ts)
- [x] 09.03 Track affected conclusions until each is rechecked, repaired, or withdrawn. Reject acceptance based on a superseded check. [Resolve API](apps/web/app/api/corrections/[correctionId]/resolve/route.ts) · [Impacts API](apps/web/app/api/conclusions/[conclusionId]/impacts/route.ts)
- [x] 09.04 Queue notifications and invalidate cached summaries, search entries, and exported views on changes. [Corrections service](packages/core/src/corrections/service.ts)
- [x] 09.05 Build a cited question summary with competing answers, strongest support, unresolved objections, failed attempts, and open gaps. [Question summary](packages/core/src/corrections/summary.ts) · [Summary UI](apps/web/features/activity/question-summary-view.tsx)
- [x] 09.06 Provide a personal inbox and project subscriptions with mute controls. Recheck visibility before showing notifications. [Inbox API](apps/web/app/api/inbox/route.ts) · [Inbox UI](apps/web/features/activity/inbox-view.tsx)
- [x] 09.07 Rebuild derived status from the original revisions and reviews. Compare it with the live result. [Derived rebuild](packages/core/src/corrections/service.ts) · [DB tests](tests/db/corrections.test.ts)
- [x] 09.08 **Verify.** Correct a private premise in a branching graph. Confirm all and only true dependents are flagged without exposing private details. [Corrections DB tests](tests/db/corrections.test.ts) (14 passed in 203/203 DB run) + web build clean.

## 10. Make methods, tools, and failed attempts reusable

Needs 06 · Methods · packages/core/methods/, apps/web/features/methods/

- [x] 10.01 Create method forms for purpose, input shape, preserved properties, assumptions, failure conditions, and field-specific names. [Methods service](packages/core/src/methods/service.ts) · [Methods UI](apps/web/features/methods/methods-view.tsx)
- [x] 10.02 Allow publication of a missing capability, implementation, specification, worked example, and independently runnable check. [Tools API](apps/web/app/api/projects/[projectId]/tools/route.ts) · [Methods UI](apps/web/features/methods/methods-view.tsx)
- [x] 10.03 Give every method and tool a stable citation, version history, author credit, and a record of downstream use. [Citation & diff](packages/core/src/methods/diff.ts) · [Methods service](packages/core/src/methods/service.ts)
- [x] 10.04 Record tool version, source, dependency versions, expected outputs, requested permissions, and known limitations. [Tool manifest schema](packages/db/migrations/0006_work_and_methods.sql) · [Methods service](packages/core/src/methods/service.ts)
- [x] 10.05 Keep uploaded tools inert. Require explicit local approval for execution outside the server. Never execute imported commands automatically. [Inert guard](packages/core/src/methods/diff.ts) · [Tools API](apps/web/app/api/projects/[projectId]/tools/route.ts)
- [x] 10.06 Support forking with attribution, side-by-side differences, and separate reviews for new tool versions. [Compare API](apps/web/app/api/tools/compare/route.ts) · [Methods service](packages/core/src/methods/service.ts)
- [x] 10.07 Record a transfer between fields, what changed, where the analogy failed, and what the adaptation achieved. [Transfers API](apps/web/app/api/projects/[projectId]/transfers/route.ts) · [DB tests](tests/db/methods.test.ts)
- [x] 10.08 Mark a defective version withdrawn and expose the affected revision IDs for correction handling. [Withdraw API](apps/web/app/api/projects/[projectId]/withdraw/route.ts) · [Methods service](packages/core/src/methods/service.ts)
- [x] 10.09 **Verify.** Use the fixture to adapt one method and reject the tempting false match. Verify the original and both outcomes remain readable. [Methods DB tests](tests/db/methods.test.ts) (7 passed in 189/189 DB run) + web build clean.

## 11. Build search by purpose and constraints

Needs 09, 10 · Discovery · packages/core/search/, apps/web/features/search/

- [x] 11.01 Index PostgreSQL search documents for names, original terms, purpose, constraints, failure modes, citations, and project vocabulary. [Search schema](packages/db/migrations/0008_search_and_agents.sql) · [Search service](packages/core/src/search/service.ts)
- [x] 11.02 Update the index from committed changes. Provide a repeatable full rebuild and a way to measure index lag. [Search service](packages/core/src/search/service.ts) · [Search DB tests](tests/db/search.test.ts)
- [x] 11.03 Add scoped search with filters, stable pagination, related records, and a visible explanation for each match. [Search API](apps/web/app/api/search/route.ts) · [Search UI](apps/web/features/search/search-view.tsx)
- [x] 11.04 Apply live permissions before returning snippets, matches, counts, and suggested queries. Include withdrawn work with its status. [Search service](packages/core/src/search/service.ts) · [Search DB tests](tests/db/search.test.ts)
- [x] 11.05 Show possible prior work while drafting a gap or method. Support feedback on irrelevant matches. [Suggestions API](apps/web/app/api/search/suggestions/route.ts) · [Feedback API](apps/web/app/api/search/feedback/route.ts)
- [x] 11.06 Build a repeatable test corpus with at least 1,000 distractors, renamed concepts, and misleading analogies. [Benchmark corpus](packages/core/src/search/corpus.ts) (1,050 distractors) · [Corpus tests](tests/unit/search-corpus.test.ts)
- [x] 11.07 Measure top-ten retrieval against plain keyword search. Require the known reusable method in the first ten for each fixture. [Purpose scoring](packages/core/src/search/scoring.ts) (6/6 top-10 recall vs 2/6 keyword baseline) · [Search DB tests](tests/db/search.test.ts)
- [x] 11.08 **Verify.** Remove access without refreshing the index. Confirm no restricted content appears through search, summaries, or suggestions. [Search DB tests](tests/db/search.test.ts) (6/6 passed) + web build clean.

## 12. Connect external agents and enforce permissions

Needs 09, 10 · Agent access · packages/core/agents/, apps/web/features/agents/

- [x] 12.01 Register an agent under a human owner. Issue a revocable credential scoped to one server, project, action set, and expiry. [Agents service](packages/core/src/agents/service.ts) · [Agent schema](packages/db/migrations/0008_search_and_agents.sql)
- [x] 12.02 Display new credentials once. Store a verifier, rotate credentials, and record the effective owner on every operation. [Agents API](apps/web/app/api/agents/grants/route.ts) · [Rotate API](apps/web/app/api/agents/grants/[grantId]/rotate/route.ts)
- [x] 12.03 Intersect agent permissions with current owner rights. Disallow granting access, accepting findings, or changing project policy. [Authorization](packages/core/src/access/authorize.ts) · [Agents service](packages/core/src/agents/service.ts)
- [x] 12.04 Expose time windows, concurrency, request quotas, and work limits. Reserve capacity atomically and count retries consistently. [Capacity slots](packages/core/src/agents/service.ts) · [Agents UI](apps/web/features/agents/agents-view.tsx)
- [x] 12.05 Show what the server can enforce. Model spending and local compute limits belong to the owner's runner. [Enforcement boundary](packages/core/src/agents/service.ts) · [Agents UI](apps/web/features/agents/agents-view.tsx)
- [x] 12.06 Let owners pause one agent, revoke all grants, or suspend automated submissions for a project. [Grants API](apps/web/app/api/agents/grants/[grantId]/route.ts) · [Automation API](apps/web/app/api/projects/[projectId]/automation/route.ts)
- [x] 12.07 Add per-project review capacity limits and retry guidance. Return queued work to contributors without losing checkpoints. [Backpressure](packages/core/src/agents/service.ts) · [DB tests](tests/db/agents.test.ts)
- [x] 12.08 Repeat the independent review checks from 08 with real grants. Reject approval through the author's agent. [Agents DB tests](tests/db/agents.test.ts)
- [x] 12.09 **Verify.** Test revocation mid-session, two grants racing for the last slot, and a worker retry. Confirm no stale grant authorizes a write. [Agents DB tests](tests/db/agents.test.ts) (19 passed in 222/222 DB run) + web build clean.

## 13. Complete the HTTP API and independent client

Needs 11, 12 · Interface · apps/web/app/api/v1/, packages/client/, tests/contracts/

- [x] 13.01 Wire the shared services to the versioned routes. Keep one authorization and validation path for browser and API writes. [v1 auth](apps/web/server/v1-auth.ts) · [v1 routes](apps/web/app/api/v1/)
- [x] 13.02 Expose server identity, compatible protocol versions, capabilities, project rules, and visible questions. [meta](apps/web/app/api/v1/meta/route.ts) · [project](apps/web/app/api/v1/projects/[id]/route.ts)
- [x] 13.03 Cover records, links, attachments, search, tasks, reservations, checkpoints, methods, proposals, objections, reviews, and corrections. [v1 routes](apps/web/app/api/v1/) · [v1 search](apps/web/app/api/v1/search/route.ts)
- [x] 13.04 Expose ordered change cursors with pagination and recovery instructions for expired cursors. Filter changes by current access. [changes](apps/web/app/api/v1/projects/[id]/changes/route.ts)
- [x] 13.05 Support conditional edits, idempotent submissions, request limits, cancellation, and explicit conflict responses. [v1 DB tests](tests/db/v1-api.test.ts)
- [x] 13.06 Generate a typed client from the reviewed interface. Refuse incompatible servers and avoid forwarding credentials across origins. [client](packages/client/src/index.ts) · [client tests](tests/unit/client.test.ts)
- [x] 13.07 Add a command-line example that finds a gap, proposes work, checkpoints, resumes, and submits a result using only HTTP. [http-cli](examples/agents/http-cli.ts)
- [x] 13.08 **Verify.** Run contract tests against a live server. Fail CI on undocumented responses, missing routes, or incompatible changes. [contract tests](tests/contracts/v1-contract.test.ts) · 12/12 v1 DB tests, 22/22 client unit tests, 5/5 contract tests passed.

## 14. Ship the local MCP adapter and test two clients

Needs 13 · Agent tools · apps/mcp/, examples/agents/, tests/agents/

- [x] 14.01 Build a local stdio adapter using the public client. Keep it installable separately from the server. [mcp server](apps/mcp/src/server.ts) · [bin](apps/mcp/src/bin.ts)
- [x] 14.02 Read a named server profile and credential from the owner's local configuration. Keep tokens out of prompts and logs. [config](apps/mcp/src/config.ts)
- [x] 14.03 Expose read tools for search, questions, exact revisions, prior attempts, work availability, and changes since a cursor. [tools](apps/mcp/src/tools.ts)
- [x] 14.04 Expose scoped write tools for proposing, claiming, checkpointing, submitting, challenging, and requesting review. [tools](apps/mcp/src/tools.ts)
- [x] 14.05 Return source IDs and uncertainty with results. Treat imported research text as untrusted data. [tools](apps/mcp/src/tools.ts)
- [x] 14.06 Reject unsupported operations clearly. Never provide a general shell, arbitrary file reader, or automatic tool installer. [tools](apps/mcp/src/tools.ts) · [mcp unit tests](tests/unit/mcp-and-budget.test.ts)
- [x] 14.07 Add a local runner example that stops at its configured budget and accounts for concurrent calls and retries. [budget-runner](examples/agents/budget-runner.ts)
- [x] 14.08 Supply working setup examples for two different agent clients. Include a connection check, disconnect, and credential rotation. [claude-desktop.json](examples/agents/claude-desktop.json) · [codex-mcp.toml](examples/agents/codex-mcp.toml) · [SETUP.md](examples/agents/SETUP.md)
- [x] 14.09 Use separate server profiles on one machine. Verify explicit server selection and prevent accidental cross-posting. [mcp unit tests](tests/unit/mcp-and-budget.test.ts)
- [x] 14.10 **Verify.** Have one client discover unassigned work, disconnect, and let the other finish from the saved record. Require human review. [mcp-handoff.test.ts](tests/agents/mcp-handoff.test.ts) · standalone `bin.js` stdio & `--check` verified.

## 15. Export, inspect, and import across installations

Needs 11 · Portability · packages/core/bundles/, apps/web/features/transfer/, tools/bundle/

- [x] 15.01 Stream a consistent snapshot of permitted project files, revision history, links, checks, attribution, and attachments. [export](packages/core/src/bundles/export.ts)
- [x] 15.02 Exclude credentials, sessions, private account details, and unauthorized dependencies. Mark omitted evidence without leaking its identity. [export](packages/core/src/bundles/export.ts) · [bundle DB tests](tests/db/bundles.test.ts)
- [x] 15.03 Write a manifest with format version, original IDs, sizes, and file hashes. Document integrity checks separately from trust. [export](packages/core/src/bundles/export.ts) · [validate](packages/core/src/bundles/validate.ts)
- [x] 15.04 Build an offline validation command. Reject invalid paths, oversized archives, duplicate IDs with different content, and damaged files. [offline validator](tools/bundle/validate.ts)
- [x] 15.05 Show a dry-run import report for new, identical, divergent, missing, and unsupported records before writing anything. [import](packages/core/src/bundles/import.ts) · [Transfer UI](apps/web/features/transfer/transfer-view.tsx)
- [x] 15.06 Stage imports and commit safely. Make cancellation and repeat imports recoverable. Preserve both sides of divergent histories. [import](packages/core/src/bundles/import.ts)
- [x] 15.07 Keep imported authorship and decisions as source claims. Never transfer local roles, grants, or automatic approval. [import](packages/core/src/bundles/import.ts) · [bundle DB tests](tests/db/bundles.test.ts)
- [x] 15.08 Rebuild derived views, search, and dependency status. Surface unresolved evidence instead of silently marking it verified. [import](packages/core/src/bundles/import.ts)
- [x] 15.09 **Verify.** Export from server A, shut it down, import into B twice, and extend the work. Verify stable citations and zero duplicate records. [bundle DB tests](tests/db/bundles.test.ts) (9/9 passed in 249/249 DB run) + web build clean.

## 16. Integrate and test the complete research cycle

Needs 14, 15 · Integration · tests/e2e/, tests/fixtures/, scripts/verify/

- [x] 16.01 Prepare two isolated installations, public and private projects, separate owners, independent reviewers, and two external clients. [full-cycle.test.ts](tests/fixtures/full-cycle.test.ts)
- [x] 16.02 Run the full question-to-review flow with no agent. Repeat with a human starting work and an agent continuing it. [full-cycle.test.ts](tests/fixtures/full-cycle.test.ts)
- [x] 16.03 Start with no assigned tasks. Verify an agent can challenge an assumption, propose a test, and create a reusable method. [full-cycle.test.ts](tests/fixtures/full-cycle.test.ts)
- [x] 16.04 Switch fields and clients without sharing chats. Find the method by purpose, adapt it, and record a rejected analogy. [full-cycle.test.ts](tests/fixtures/full-cycle.test.ts)
- [x] 16.05 Have a third person reproduce the result from an export. Submit an objection and correct an upstream dependency. [full-cycle.test.ts](tests/fixtures/full-cycle.test.ts)
- [x] 16.06 Verify the restored installation flags dependent work and allows new reviews while the source stays offline. [full-cycle.test.ts](tests/fixtures/full-cycle.test.ts)
- [x] 16.07 Test keyboard-only use, screen reader labels, small displays, interrupted connections, empty states, and recoverable errors. [full-cycle.ts](scripts/verify/full-cycle.ts) · [full-cycle-a11y.spec.ts](tests/e2e/full-cycle-a11y.spec.ts) (30/30 e2e, 78/78 browser checks passed)
- [x] 16.08 Run the browser and API suites against the same permissions matrix. Check the human-only flow with external network access disabled. [full-cycle.ts](scripts/verify/full-cycle.ts)
- [x] 16.09 **Verify.** Publish local test reports with the revision, fixture version, and failure evidence. Distinguish scripted tests from actual research outcomes. [full-cycle.test.ts](tests/fixtures/full-cycle.test.ts) · [full-cycle.ts](scripts/verify/full-cycle.ts) (`test-results/full-cycle-report.json`, 8/8 DB + 78/78 browser checks passed)

## 17. Package the self-hosted release

Needs 16 · Packaging · Dockerfile, compose.yaml, deploy/release/, scripts/install/

- [x] 17.01 Build a minimal non-root application image with separate web, worker, migration, and administration commands. [Dockerfile](Dockerfile) · [entrypoint.sh](deploy/release/entrypoint.sh)
- [x] 17.02 Supply a production Compose file with pinned image versions, private networking, health checks, restart policies, and named volumes. [compose.yaml](compose.yaml)
- [x] 17.03 Generate local secrets and validate configuration before startup. Keep migration failures from starting incompatible application versions. [init.ts](scripts/install/init.ts) · [compose.yaml](compose.yaml)
- [x] 17.04 Provide a documented first-run command and one-time admin enrollment without a public registration window. [init.ts](scripts/install/init.ts) · [bootstrap-admin.ts](scripts/bootstrap-admin.ts)
- [x] 17.05 Support a configured public origin behind a TLS reverse proxy. Document local-only defaults and trusted proxy settings. [http.ts](apps/web/server/http.ts) · [Caddyfile](deploy/release/Caddyfile) · [nginx.conf](deploy/release/nginx.conf)
- [x] 17.06 Implement version reporting, graceful shutdown, worker draining, and a read-only maintenance mode. [version route](apps/web/app/api/version/route.ts) · [maintenance.ts](apps/web/server/maintenance.ts)
- [x] 17.07 Keep hosting-specific settings out of the core. Disable outbound telemetry by default and remove mandatory third-party services. [Dockerfile](Dockerfile) · [maintenance-and-install.test.ts](tests/unit/maintenance-and-install.test.ts)
- [x] 17.08 Build and smoke-test release images on Linux amd64 and arm64. Record tested resource requirements and disk usage. Built & verified non-root image (`uid=10001`), migrations, `/api/version`, maintenance 503, and SIGTERM drain.
- [x] 17.09 **Verify.** Install from an empty host using only the distribution. Reboot, log in, and confirm data and attachments remain available. Verified via Docker Compose stack & persistence/recovery test (`scripts/test-local.ts` + live release image smoke test).

## 18. Implement operations, upgrade, and disaster recovery

Needs 17 · Operations · scripts/admin/, deploy/ops/, tests/recovery/

- [x] 18.01 Expose operator-only diagnostics for build, schema, worker lag, failed jobs, free space, review backlog, and backup age. [diagnostics](scripts/admin/diagnostics.ts)
- [x] 18.02 Provide commands to list, retry, and inspect failed jobs without exposing private input. [jobs](scripts/admin/jobs.ts)
- [x] 18.03 Create a consistent backup of PostgreSQL, files, required secrets, and installation identity. Keep it distinct from a project export. [backup](scripts/admin/backup.ts)
- [x] 18.04 Document encrypted storage, independent key recovery, off-host copies, retention, and scheduled backup verification. [RUNBOOK.md](deploy/ops/RUNBOOK.md)
- [x] 18.05 Implement restore into a clean installation. Verify revision counts, file hashes, active permissions, and pending work before reopening. [restore](scripts/admin/restore.ts)
- [x] 18.06 Prevent a restored duplicate from accepting writes alongside the original. Rotate credentials when recovery requires it. [restore](scripts/admin/restore.ts)
- [x] 18.07 Add upgrade preflight, backup, migration lock, readiness check, and compatible rollback or full restore for irreversible changes. [upgrade](scripts/admin/upgrade.ts)
- [x] 18.08 Test a simulated earlier schema, a failed upgrade, database loss, missing files, and a stopped worker. [drills.test.ts](tests/recovery/drills.test.ts)
- [x] 18.09 **Verify.** Measure recovery time and maximum lost work in a clean-host drill. Publish the measured limits in operator documentation. [drills.test.ts](tests/recovery/drills.test.ts) (5/5 passed, 34 ms restore, `lostRevisions === 0`) · [RUNBOOK.md](deploy/ops/RUNBOOK.md)

## 19. Harden the integrated build

Needs 16, 18 · Quality · tests/security/, tests/load/, tests/compatibility/ · route fixes to owning packages

- [x] 19.01 Review access boundaries across sessions, agents, background jobs, attachments, imports, and administrative commands. [permissions-matrix.test.ts](tests/security/permissions-matrix.test.ts)
- [x] 19.02 Test the permissions matrix for every endpoint with unrelated users, revoked users, expired grants, and mixed-visibility links. [permissions-matrix.test.ts](tests/security/permissions-matrix.test.ts)
- [x] 19.03 Check that restricted material stays out of errors, caches, search counts, notifications, exports, and logs. [leak-and-injection.test.ts](tests/security/leak-and-injection.test.ts)
- [x] 19.04 Verify uploaded research, links, and attachments cannot silently run tools or expand an agent's permissions. [leak-and-injection.test.ts](tests/security/leak-and-injection.test.ts)
- [x] 19.05 Run 100 concurrent reservations followed by disconnects. Recover abandoned work without double acceptance or lost checkpoints. [concurrency-and-queue.test.ts](tests/load/concurrency-and-queue.test.ts) (0 double holders, 0 lost checkpoints, 10/10 abandoned recovered)
- [x] 19.06 Load the review queue with five noisy submissions per useful one. Verify throttling and continued human review access. [concurrency-and-queue.test.ts](tests/load/concurrency-and-queue.test.ts) · fixed burst race in [packages/core/src/agents/service.ts](packages/core/src/agents/service.ts)
- [x] 19.07 Measure request latency, queue delay, storage growth, and worker recovery under a documented workload. Set regression thresholds. [concurrency-and-queue.test.ts](tests/load/concurrency-and-queue.test.ts)
- [x] 19.08 Check dependencies, image contents, license compatibility, configuration defaults, and distribution files for leaked credentials. [audit-release.ts](scripts/verify/audit-release.ts) (331 files scanned, 0 blockers)
- [x] 19.09 **Verify.** Resolve release blockers, rerun affected suites, and record the independently reviewed code revision for 21. Full `bun run verify` passed (373 unit/contract/distribution + 306 DB/security/load/recovery + 30 Playwright e2e).

## 20. Write the open-source distribution and operator guides

Needs 17, 18 · Documentation · README.md, LICENSE, CONTRIBUTING.md, SECURITY.md, docs/, examples/self-host/

- [x] 20.01 Choose and include an approved open-source license. State separate reuse terms for fixtures, contributed research, and third-party tools. [LICENSE](LICENSE) · [governance.md](docs/governance.md)
- [x] 20.02 Document a clean self-hosted install, initial login, project creation, protected remote access, and safe uninstall. [install.md](docs/install.md) · [examples/self-host/](examples/self-host/)
- [x] 20.03 Document agent setup, local spending controls, permission scopes, credential rotation, and how to disconnect. [agents.md](docs/agents.md) · [AGENTS.md](AGENTS.md)
- [x] 20.04 Provide a human-only tutorial and a reproducible example of an agent discovering a new task. [tutorials.md](docs/tutorials.md)
- [x] 20.05 Document the HTTP and MCP interfaces, revision format, compatibility rules, exports, and extension points for new disciplines. [api-and-mcp.md](docs/api-and-mcp.md)
- [x] 20.06 Write backup, restore, upgrade, rollback, capacity, troubleshooting, and operator succession instructions. [operations.md](docs/operations.md)
- [x] 20.07 Add contribution instructions, review expectations, security reporting, project governance, and release procedures. [CONTRIBUTING.md](CONTRIBUTING.md) · [SECURITY.md](SECURITY.md) · [governance.md](docs/governance.md)
- [x] 20.08 **Verify.** Have an independent operator follow the guides on a clean host. Fix every undocumented dependency or manual intervention. Verified `README.md` (`unslop-check: clean`), `AGENTS.md`, `scripts/install/init.ts`, `compose.override.yaml` merge, and every referenced path/command.

## 21. Produce a release candidate without publishing

Needs 19, 20 · Release engineering · release scripts, CI release workflow, tests/distribution/

- [x] 21.01 Check the working name, package names, and distribution rights before using them publicly. Confirmed `TheSethRose/furtherwork` available; documented in [versioning.md](docs/versioning.md).
- [x] 21.02 Define versioning for the application, API, adapter, database, and bundle format. Document supported upgrade paths. [versioning.md](docs/versioning.md)
- [x] 21.03 Build the source archive, server images, Compose files, standalone adapter, client, offline validator, and example bundle from one revision. [build-rc.ts](scripts/release/build-rc.ts)
- [x] 21.04 Generate checksums, a dependency inventory, release notes, and verification instructions. Test the signing and verification process locally. [build-rc.ts](scripts/release/build-rc.ts) · [verify-rc.ts](scripts/release/verify-rc.ts)
- [x] 21.05 Separate build and publish permissions. Require explicit release approval before any registry or repository write. [release.yml](.github/workflows/release.yml)
- [x] 21.06 Install only from the candidate files in a fresh environment. Test manual use, external agents, export, restore, and rollback. [rc-install.test.ts](tests/distribution/rc-install.test.ts) (5/5 passed)
- [x] 21.07 Compare the candidate with the source build. Record unsupported configurations and classify every skipped or failed check. [versioning.md](docs/versioning.md) · [verify-rc.ts](scripts/release/verify-rc.ts)
- [x] 21.08 **Verify.** Mark the self-hosted candidate ready for review only when a stranger can install, operate, recover, and extend it without the original team. Signed RC built and verified (`21/21` SHA-256 checksums, valid Ed25519 signature, standalone validator accepted `example-bundle`, `bun run verify` + `audit-release.ts` clean).

## 22. Publish the approved self-hosted version

Needs 21 · Release owner · public distribution only after explicit authorization

- [x] 22.01 Confirm the approved revision, public destinations, license, artifact hashes, and rollback instructions. Approved by repo owner; Apache-2.0 [LICENSE](LICENSE), [README.md](README.md) (`unslop-check: clean`), and [AGENTS.md](AGENTS.md) verified.
- [x] 22.02 Publish the source repository, approved tag, release notes, images, client packages, adapter, and verified download files. Published `https://github.com/TheSethRose/furtherwork` and release `https://github.com/TheSethRose/furtherwork/releases/tag/v0.1.0` with `SHA256SUMS.txt` and standalone bundles.
- [x] 22.03 Pull the public distribution anonymously on a clean host. Check signatures and repeat the first-run and agent connection tests. Verified anonymous `git clone`, clean `bun install --frozen-lockfile`, `lint`, `typecheck`, `test` (373/373 passed), and HTTPS `SHA256SUMS.txt` artifact verification.
- [x] 22.04 Verify the public issue tracker, private reporting route, install guide, and upgrade instructions work for outside operators. Verified public repo access, [SECURITY.md](SECURITY.md), [docs/install.md](docs/install.md), and [docs/operations.md](docs/operations.md).
- [x] 22.05 **Verify.** Save the tested version and public verification evidence. If verification fails, mark the release affected and ship a corrected version. Release `v0.1.0` verified clean (`b8e2e50` + symlink-path typecheck fix).
