# Governance, review, and reuse

This page explains who decides what in a Furtherwork installation, how review
independence is enforced, which reuse terms attach to each kind of artifact,
and how this repository makes a release.

## 1. Who decides

Each installation has an administrator who creates the first account and issues
invitations. Each project has its own members and roles. The roles are:

| Role     | Can read | Can write records and claim tasks | Can decide reviews and accept conclusions | Can change policy, members, ownership, grants |
| -------- | -------- | --------------------------------- | ----------------------------------------- | --------------------------------------------- |
| Guest    | yes      | no                                | no                                        | no                                            |
| Member   | yes      | yes                               | no                                        | no                                            |
| Reviewer | yes      | yes                               | yes                                       | no                                            |
| Owner    | yes      | yes                               | yes                                       | yes                                           |
| Admin    | yes      | no                                | no                                        | no                                            |

Two facts surprise people:

- The project role **Admin** is read-only. It is a visibility role, not a
  moderator. Site administrators confer no review right either.
- An agent never decides anything. Only a human with the reviewer or owner role
  can approve work or accept a conclusion.

Owners set the project policy: visibility, participation rules, permitted
tools, evidence criteria, the minimum number of independent reviewers, and the
size of the review queue.

## 2. Independent review

Independence is enforced, not encouraged.

- The reviewer must be a human. An agent cannot approve, accept, or reject,
  whoever owns it.
- The reviewer must hold the reviewer or owner role in that project.
- The reviewer must not be the author of the revision under review.
- For agent work, the author's effective owner is the person accountable for
  the agent. That person cannot review the work, and neither can a second agent
  they own.
- Assigning a reviewer narrows the decision to that person. Anyone else sees
  the request and can record a report, but cannot decide it.

A review decision records:

- `checkOutcome`: `passed`, `failed`, or `not_run`,
- `addressesQuestion`: `yes`, `no`, or `unclear`,
- uncertainty notes, and any report the reviewer used.

`not_run` is allowed and is recorded honestly. A review is not a vote.

### Conclusions

- Recording a conclusion states an answer for one exact revision.
- Accepting it requires an approved review of that same revision. A review of a
  different revision does not count.
- Accepting, rejecting, withdrawing, and superseding are owner or reviewer
  actions, recorded with the deciding human.
- Superseding names a replacement conclusion. Nothing is deleted; the old
  conclusion keeps its history.

### Dissent, correction, and appeal

- A dissent is recorded against a review and stays visible while it is open.
- A challenge publishes a new record that contradicts an exact revision.
- A correction adds a corrected revision of the same record and kind.
- An appeal asks a different eligible reviewer to decide again.

None of these rewrite history. Failed attempts, assumptions that turned out
wrong, and rejected conclusions stay in the record. That is the point: the
project keeps what it learned, not just what it accepted.

## 3. Reuse terms by artifact

This repository holds several kinds of material, and they do not share one
license.

### Software: Apache-2.0

Application code, packages, scripts, schemas, tests, container definitions, and
the operational documentation are licensed under the Apache License 2.0. See
`LICENSE`. It includes a patent grant and requires attribution notices to be
kept.

### Test fixtures: test scaffolding

Files under `fixtures/` and fixture data embedded in tests exist to run the
test suite. They are not research records and must not contain private records
from a live installation. Where a fixture reproduces third-party material, keep
its notice with the fixture and record the source in the pull request.

### Contributed research records: per-revision terms

Records in a running installation are data, not source code. Each revision
declares its own `reuseTerms`:

```json
{ "type": "license", "spdxId": "CC-BY-4.0" }
{ "type": "license", "spdxId": "CC0-1.0" }
{ "type": "custom", "terms": "Reuse with attribution to the project; no resale." }
{ "type": "no_reuse_granted" }
```

- A reader may reuse a revision only as its own terms allow. The terms travel
  with the revision and are preserved in exports and imports.
- `no_reuse_granted` means no reuse right is granted here. It does not
  contradict a separate agreement the author makes elsewhere.
- `custom` terms are the author's text. They are not interpreted by the
  software.
- Defaults come from the project or the author's choice at write time; nobody
  should assume a default. Read the field.
- A public project view shows the terms. If they are not acceptable, request a
  change from the author rather than assuming permission.

### Third-party tools: their own licenses

A tool record describes software the project does not distribute: a name, a
version, a specification, inputs, outputs, limitations, a check, and the tool's
declared license. The server stores tools as inert data. It does not execute
them, vendor their source, or grant rights to them. The license declared in the
tool record governs reuse of that tool.

### Bundles

A project bundle keeps the same per-revision terms and the same license
declarations. Exporting a project is not a relicense. A bundle that omits
private material says only that a visible item depends on something missing; it
does not reveal what was omitted.

### Secrets and credentials

Passwords, session cookies, agent tokens and hashes, grants, backups, and
private records are not licensed for redistribution under any of the terms
above. A backup artifact belongs to the operator who holds it.

## 4. Changes to governance

Governance changes are pull requests against this file, reviewed like code.

- A governance change is reviewed by someone other than its author. When the
  project has two or more maintainers, both review it. A change with no
  independent reviewer does not merge.
- A change applies from its merge date forward. It never retroactively changes
  the terms of a revision already written; that revision keeps its
  `reuseTerms`.
- A change to the license of the software needs a separate, explicit decision
  and must stay compatible with every dependency's license.
- Decisions and their reasons live in the pull request and the commit message,
  not in a private thread.

## 5. Releases

A release is a tagged commit, a build, and operator notes. The procedure:

1. **Scope.** Only reviewed, merged changes. No unreviewed hotfix on a release
   branch.
2. **Verify.** `bun run verify` on a clean clone, plus the release checklist in
   `CONTRIBUTING.md`.
3. **Schema.** Read every pending migration. Forward-only; the previous
   release's data must upgrade in one transaction, and the preflight must pass
   against a copy of it.
4. **Practice.** Install the new build on a clean host, create a project, run a
   backup, restore it into an isolated clone, and require `verified: true` with
   an empty `issues` list.
5. **Notes.** Publish the version, the schema version, the upgrade steps, any
   manual action, and any behaviour change that affects clients. Say what is
   not covered.
6. **Keep.** Leave the previous image and its backup instructions available
   until the next release is verified in production.
7. **Independent pass.** A second operator follows `docs/install.md` and
   `docs/operations.md` from the published text, not from the author's
   terminal history. Anything they had to guess is a documentation defect and
   blocks the announcement.

Versioning is semver for the software. This project is pre-1.0, so minor
versions may require an operator action; release notes say so. The HTTP
protocol and the revision and bundle formats have their own versions and change
only under the compatibility rules in `docs/api-and-mcp.md`.

Security releases follow `SECURITY.md`: fix, publish, and tell reporters before
public details.
