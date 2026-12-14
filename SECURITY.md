# Security

Furtherwork is a self-hosted research server. It holds private research,
credentials, and agent grants, so a vulnerability can expose work that people
trusted to this installation.

## Report a vulnerability

Use the repository's GitHub private vulnerability reporting form. If it is not
enabled for this repository, contact the maintainer through the GitHub account
that owns the repository and ask for a private channel. Do not open a public
issue, and do not post details in a discussion, pull request, or chat.

Include:

- the version or commit you tested,
- the deployment shape (local Compose, behind a proxy, single user or shared),
- the steps to reproduce, with the smallest request or file that shows it,
- what an attacker gains, and what you already tried,
- whether the issue is public anywhere else.

Never include real credentials, tokens, record bodies, or another person's data.
Use a throwaway installation and generated test data.

## What to expect

| Step                                  | Target                       |
| ------------------------------------- | ---------------------------- |
| Acknowledgement                       | 3 business days              |
| Initial assessment                    | 10 business days             |
| Fix or mitigation for critical issues | as soon as a patch is ready  |
| Coordinated disclosure                | within 90 days of the report |

We will tell you what we found, whether we agree on severity, and when a fix
will be available. If an issue is already public or actively exploited, say so
in the report; that changes the order of work. We do not pay a bounty.

## Supported versions

- `main` is the development branch. Only the latest commit is supported.
- The latest release tag is supported for security fixes. Earlier releases
  get a fix only when the flaw is critical and the upgrade path is short.
- This project is pre-1.0. Minor versions may change behaviour and may require
  an operator action. Read the release notes before upgrading.
- A release branch with no maintainer activity for 90 days is unsupported.

A fix ships as a code change plus, when needed, a migration. Operators get an
upgrade note with the backup and restore steps.

## Threat model

### What we protect

Private records and their revision history, attachments, account passwords,
session cookies, agent bearer tokens and grants, backup artifacts, and the
installation identity.

### Trust boundaries

1. **The host operator is trusted.** Whoever runs the server can read the
   database, the attachment volume, backups, and `.env`. Host-level access is
   out of scope for this project except where the software makes that access
   unnecessary.
2. **Every record is untrusted input.** Records, notes, citations, filenames,
   and agent output are data from other people and their models. The UI and the
   API treat them as text. An agent reading a record can still be influenced by
   it; that is a prompt-injection risk in the client, not a server permission.
3. **Agents are semi-trusted clients.** A token is scoped to one project and a
   fixed list of actions. Agents cannot change project policy, manage
   membership or ownership, decide a review, accept a conclusion, or issue and
   manage grants. Every write is attributed and rate-limited.
4. **Browsers are untrusted.** Session cookies are `HttpOnly`, `SameSite=Lax`,
   and `Secure` when `PUBLIC_URL` is HTTPS. Requests that change state must be
   same-origin against `ALLOWED_ORIGINS`.
5. **Networks are hostile beyond loopback.** The public entry point is a TLS
   reverse proxy. Compose binds the app to `127.0.0.1` and puts PostgreSQL on an
   internal network with no route off the host.

### Controls in the design

- Immutable revisions: a write adds a revision and never rewrites one. Every
  revision names its parents, origin, contributors, and operation.
- Origin-bound tokens: the HTTP client refuses redirects, never sends cookies,
  and only sends a bearer token to the configured origin. `https` is required
  except on loopback.
- Credentials at rest: agent tokens and passwords are hashed or stored so the
  plaintext is not recoverable. Sessions and grants can be revoked; an
  isolated-clone restore rotates both.
- Uploaded files and tools are inert. Downloads are served as attachments with
  `Content-Disposition: attachment`, a sandboxed Content Security Policy,
  `X-Content-Type-Options: nosniff`, and a fixed MIME allowlist. The server
  does not execute uploaded code.
- Non-root containers: the image runs as uid 10001 with all capabilities
  dropped, `no-new-privileges`, and no network on the worker.
- No outbound telemetry, and no third-party service is required to run it.
- Operator output is redacted: diagnostics report counts, versions, and
  durations; job inspection prints payload key names, never values.
- Restore and upgrade are explicit, locked commands with checksums and a
  verified report. Upgrades take an advisory lock; restores refuse a populated
  target.

### In scope

- Authentication and session flaws, token leakage, cross-project access,
  privilege escalation on grants or reviews, origin-check bypass.
- Record or revision integrity: rewriting history, forging authorship or
  origin, accepting a conclusion without the required independent review.
- File handling: path traversal, unsafe content types, executing uploads.
- Backup, restore, and upgrade paths that lose or corrupt data, or that let a
  restored copy keep live credentials.
- Injection through record text, search terms, filenames, citations, or bundle
  paths.
- Container or Compose defaults that expose the database or the app beyond
  loopback without TLS.

### Out of scope

- An operator with host or root access, or with the decrypted backup and its
  keys.
- A model client that ignores its own spending limits or approves its own work
  outside this server.
- Denial of service from a party who can already saturate the host's network,
  CPU, or disk.
- Lost data with no backup: the project documents backup, restore, and drills,
  and an unverified backup is not coverage.
- Vulnerabilities in a third-party tool stored as a tool record. Those tools
  are data; the tool's own project handles its advisories.

## Operating securely

Read `docs/install.md` for the install and TLS steps and `docs/operations.md`
for backup, restore, and upgrade. Before exposing an installation beyond
loopback:

1. Put a TLS proxy in front and set `PUBLIC_URL` to the HTTPS origin.
2. Set `TRUST_PROXY=true` only when a trusted proxy sets the forwarded headers.
3. Keep the web port bound to `127.0.0.1`; the proxy is the only public
   listener.
4. Set `ALLOWED_ORIGINS` to the exact origins that may reach the server.
5. Run the first administrator command once, store the printed recovery codes
   offline, and remove `ADMIN_BOOTSTRAP_TOKEN` from `.env`.
6. Give each agent its own account and the smallest grant that does its job.
7. Keep backups encrypted and off the host, and test a restore quarterly.
