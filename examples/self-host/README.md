# Self-host example

A worked example of one installation on one host, using the overrides in this
folder. It is the shortest path from a checkout to an installation behind TLS.

Read `docs/install.md` for the full procedure and the reasoning. This page only
shows the commands with these example files.

## What is here

| File                    | Purpose                                                         |
| ----------------------- | --------------------------------------------------------------- |
| `compose.override.yaml` | Adds a Caddy TLS proxy and shows the maintenance-mode switch.   |
| `.env.local.example`    | Annotated localhost-only environment. Contains no real secrets. |

The override is not loaded automatically, because it is not beside
`compose.yaml`. Pass both files with `-f`, in this order.

## 1. Write the environment

Do not copy `.env.local.example` into a real installation and do not reuse its
values. Generate the real file:

```sh
bun scripts/install/init.ts
```

For a localhost-only trial that stays on this machine, the generated defaults
already are:

```
PUBLIC_URL=http://localhost:3000
ALLOWED_ORIGINS=http://localhost:3000
PORT=3000
TRUST_PROXY=false
```

Use `.env.local.example` only as a checklist of what each variable means.

## 2. Start with the stock Compose file

```sh
docker compose build
docker compose up -d
curl -sS 127.0.0.1:3000/api/health
```

Create the administrator with the command the installer printed. Then sign in
at `http://localhost:3000/account`, the address in `PUBLIC_URL`.

## 3. Add TLS with Caddy

1. Change `further.example.com` in `deploy/release/Caddyfile` to your name and
   set the ACME email.
2. Set these in `.env`:

   ```
   PUBLIC_URL=https://research.example.com
   ALLOWED_ORIGINS=https://research.example.com
   TRUST_PROXY=true
   ```

3. Start both files:

   ```sh
   docker compose -f compose.yaml -f examples/self-host/compose.override.yaml up -d
   ```

4. Open `https://research.example.com` and sign in again. The old
   `http://localhost:3000` session cookie belongs to another origin.

Check the proxy path:

```sh
curl -sS https://research.example.com/api/health
docker compose -f compose.yaml -f examples/self-host/compose.override.yaml logs -f caddy
```

Caddy obtains and renews the certificate itself. Ports 80 and 443 must be
reachable, and DNS must point here before the first start.

## 4. Change the local port

The published port comes from `PORT` in `.env`. Change the origins with it, or
sign-in answers `403`:

```
PORT=8080
PUBLIC_URL=http://localhost:8080
ALLOWED_ORIGINS=http://localhost:8080
```

```sh
docker compose up -d web
curl -sS 127.0.0.1:8080/api/health
```

The app still listens on 3000 inside the container; only the host side moves.
Do not add a second `ports:` entry for `web` in an override: Compose appends
port mappings, so you would publish both ports. If you must override the list,
use `!override` (Compose 2.24 or newer).

## 5. Maintenance mode

Uncomment the block in `compose.override.yaml`, or set it in `.env`:

```
MAINTENANCE_MODE=true
```

```sh
docker compose up -d web
```

Reads keep working; writes answer `503` with `Retry-After: 60`. Turn it off the
same way and restart `web`.

## 6. Stop and remove

```sh
docker compose -f compose.yaml -f examples/self-host/compose.override.yaml down
docker compose down -v      # deletes the database and attachments, permanently
```

Back up before removing volumes. See `docs/operations.md` and section 8 of
`docs/install.md`.
