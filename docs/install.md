# Install a self-hosted Furtherwork

This page takes a clean host to a running installation that only accepts local
connections, then puts it behind TLS if you need remote access. Every command
below matches this repository; file paths are relative to the repository root.

Run the whole thing on the host that will serve the data. Nothing here calls a
third-party service, and no model API key is needed.

## 1. Requirements

- Docker Engine with Compose v2 (`docker compose version`).
- Bun 1.4.4 for the installer script. Node 24.22.1 also runs it.
- A directory for the installation, with room for the database, attachments,
  and backups. See capacity guidance in `docs/operations.md`.
- A DNS name and ports 80/443 only if you want remote access.

The Compose stack runs four containers: `db` (PostgreSQL 17.5), `migrate` (a
one-shot schema gate), `web` (the app), and `worker` (background jobs). The
app image runs as uid 10001, drops all capabilities, and needs no root.

## 2. Write the environment file

From the repository root:

```sh
bun scripts/install/init.ts
```

This writes `.env` with mode `0600`. It generates `SESSION_SECRET`,
`POSTGRES_PASSWORD`, `ADMIN_BOOTSTRAP_TOKEN`, and `DATABASE_URL`, then prints
the one-time administrator command. It refuses to overwrite an existing
`.env`; `--force` replaces it, which changes the database password and breaks
an existing installation.

Useful options:

```sh
bun scripts/install/init.ts --public-url https://research.example.com
PORT=3400 bun scripts/install/init.ts --public-url http://localhost:3400
bun scripts/install/init.ts --dir /srv/furtherwork
```

`--dir` writes `.env` into another checkout of this repository. Run every
`docker compose` command from that directory, because Compose reads `.env` and
builds the image from there.

Local-only defaults that the installer writes:

| Variable           | Default                 | Meaning                                                 |
| ------------------ | ----------------------- | ------------------------------------------------------- |
| `PUBLIC_URL`       | `http://localhost:3000` | The origin users and agents open. Must match reality.   |
| `ALLOWED_ORIGINS`  | equal to `PUBLIC_URL`   | Exact origins allowed to make state-changing requests.  |
| `PORT`             | `3000`                  | Host port only; the app always listens on 3000 inside.  |
| `DATABASE_URL`     | internal `db:5432` URL  | Never published outside the Compose network.            |
| `FILE_ROOT`        | `/data/attachments`     | Attachment volume inside the containers.                |
| `MAX_UPLOAD_BYTES` | `52428800` (50 MiB)     | Per-file upload limit. Match the proxy limit.           |
| `MAINTENANCE_MODE` | `false`                 | `true` answers writes with 503 and keeps reads working. |
| `TRUST_PROXY`      | `false`                 | `true` only behind a trusted TLS proxy.                 |

Keep `.env` out of version control. It is ignored by `.gitignore`.

## 3. Start the stack

```sh
docker compose build
docker compose up -d
docker compose logs -f web        # Ctrl+C stops following, not the stack
```

`docker compose build` builds the app image from the `Dockerfile` in this
checkout and tags it `furtherwork:0.1.1`. To run a prebuilt image instead, set
`FURTHERWORK_IMAGE=<registry>/<name>:<tag>` in `.env` and skip the build;
`docker compose up -d` then pulls it.

The order matters and Compose enforces it: `db` becomes healthy, `migrate`
applies pending migrations and must exit 0, then `web` and `worker` start. If
migrations fail, `web` does not start at all.

Check it before going further:

```sh
curl -sS 127.0.0.1:3000/api/health
curl -sS 127.0.0.1:3000/api/version
curl -sS 127.0.0.1:3000/api/ready
```

`/api/health` is a liveness check, `/api/ready` verifies the database and
schema, and `/api/version` reports the build and schema version. All three
should succeed. `docker compose ps` should show `db`, `web`, and `worker` as
running and `migrate` as exited 0.

The database is not published to the host. The web port binds to loopback
only.

## 4. Create the first administrator

There is no public registration and no first-user window. The installer prints
this command; it works once, and only on an installation with no accounts:

```sh
. ./.env
printf '%s' "$ADMIN_BOOTSTRAP_TOKEN" | docker compose run --rm -T --no-deps \
  -e ADMIN_USERNAME=admin -e ADMIN_DISPLAY_NAME="Your Name" \
  migrate bootstrap-admin
```

`ADMIN_BOOTSTRAP_TOKEN` is the first administrator's password. Read it with
`grep ADMIN_BOOTSTRAP_TOKEN .env` and save it before you continue. The command
prints eight single-use backup recovery codes once. Store them offline before
closing the terminal.

After you sign in and change the password (section 5), remove the `ADMIN_BOOTSTRAP_TOKEN` line from `.env`. The
installer never prints the password or the database URL again.

Without Docker, the same step runs on the host with `DATABASE_URL`,
`ADMIN_USERNAME`, `ADMIN_DISPLAY_NAME`, and `ADMIN_PASSWORD` (or a password on
stdin):

```sh
bun install --frozen-lockfile
bun run bootstrap:admin
```

## 5. Sign in and create a project

1. Open `http://localhost:3000/account`. The address must match `PUBLIC_URL`;
   sign-in from `http://127.0.0.1:3000` answers `403`.
2. Sign in with username `admin` and the bootstrap token as the password.
3. Open the account page and change the password. Keep the recovery codes.
4. Open `/projects` and choose **New project**. Set a title, visibility
   (private or public), participation rules, evidence criteria, and the number
   of independent reviewers a conclusion needs.
5. Open the project, choose **New question**, and save the first record.

To add another person: on the account page, create an invitation, give the
token to that person, and have them register at `/account` with it. Then add
their username as a member of the project, with the role they need. A reviewer
must be a different human from the author.

## 6. Remote access with TLS

Keep the web port on loopback and let one proxy be the public listener. Set
these in `.env`, then restart:

```sh
PUBLIC_URL=https://research.example.com
ALLOWED_ORIGINS=https://research.example.com
TRUST_PROXY=true
```

```sh
docker compose up -d
```

### Caddy

`deploy/release/Caddyfile` obtains and renews the certificate itself. Change
`further.example.com` to your name, then add the proxy service in a compose
override:

```yaml
services:
  caddy:
    image: caddy:2.10-alpine
    restart: unless-stopped
    ports:
      - "80:80"
      - "443:443"
    networks: [edge]
    volumes:
      - ./deploy/release/Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy_data:/data
    security_opt: ["no-new-privileges:true"]

volumes:
  caddy_data:
```

Point DNS at the host and open ports 80 and 443 before starting it.

### nginx

`deploy/release/nginx.conf` terminates TLS with certificates you provide. Put
`fullchain.pem` and `privkey.pem` in `./certs`, change the server name, and add:

```yaml
services:
  nginx:
    image: nginx:1.29-alpine
    restart: unless-stopped
    ports:
      - "80:80"
      - "443:443"
    networks: [edge]
    volumes:
      - ./deploy/release/nginx.conf:/etc/nginx/conf.d/default.conf:ro
      - ./certs:/etc/nginx/certs:ro
    security_opt: ["no-new-privileges:true"]
```

Both templates forward the headers the app reads when `TRUST_PROXY=true`, set
HSTS, and cap request bodies at 50 MB. Raise that cap only together with
`MAX_UPLOAD_BYTES`.

`TRUST_PROXY=true` means the app believes the forwarded headers. Never enable
it while the app is reachable directly.

## 7. Day-two commands

```sh
docker compose logs -f web worker       # follow logs
docker compose restart web              # restart the app only
curl -sS 127.0.0.1:3000/api/ready       # readiness
docker compose exec -T web bun scripts/admin/diagnostics.ts
```

Backups, restores, upgrades, maintenance mode, and failure recovery are in
`docs/operations.md`.

## 8. Uninstall

Back up first. A working backup is the only thing that makes an uninstall
reversible.

```sh
# From the repository root, with the stack still running:
docker compose exec -T web env BACKUP_OUT_DIR=/app/final-backup \
  bun scripts/admin/backup.ts
docker compose cp web:/app/final-backup ./final-backup

# Verify the copy before deleting anything:
ls -la ./final-backup/backup-manifest.json
```

Then remove the stack:

```sh
docker compose down            # keeps pg_data and file_data
docker compose down -v         # deletes both volumes: database and attachments
```

`down -v` is permanent. There is no undo without `./final-backup`.

Afterwards, remove what you no longer need:

- the installation directory and its `.env`,
- the image (`docker image rm "${FURTHERWORK_IMAGE:-furtherwork:0.1.1}"`),
- the reverse-proxy container, its configuration, and its certificates,
- the DNS record,
- any agent tokens and profiles on other machines,
- copies of the backup that you are not required to keep.

If you are moving the installation to another host instead of removing it, do
not run `down -v`. Follow the restore procedure in `docs/operations.md`: back
up, copy the artifact set to the new host, install the same release, and
restore into the clean target.
