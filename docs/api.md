# API reference

All API responses use the envelope:

```json
{ "success": true, "data": {} }
```

or on error:

```json
{ "success": false, "error": { "code": "...", "message": "..." } }
```

In URLs, `:repo` is the repository name and `:env` the environment name (e.g. `/r/myrepo/stable/...`), not internal ids.

## Authentication

Everything under `/api/` requires a signed-in identity — reads included. The web UI
signs in with a session cookie; script consumers use a per-user API key. `/r/*`,
`/healthz` and the static UI shell stay public.

- **Session:** `POST /api/v1/auth/login` sets a httpOnly `SameSite=Lax` cookie
  (`Secure` in production — serve the UI behind HTTPS). Without "remember this
  device" a session lasts `SESSION_TTL_MIN` (default 24 h); with it, both cookie and
  server session last `SESSION_REMEMBER_DAYS` (default 7 days).
- **API keys:** `Authorization: Bearer <token>`. Each user manages their own keys
  (create/revoke via UI or `POST /api/v1/keys`); the plaintext token is shown once
  at creation.

Admin-only endpoints answer `403 FORBIDDEN` for plain users; invalid credentials
or an expired session answer `401 UNAUTHORIZED`.

### `POST /api/v1/auth/login` (public)

```json
{ "login": "admin", "password": "...", "remember": true }
```

`remember` is optional. On success the response contains the user and the cookie is set:

```json
{ "success": true, "data": { "login": "admin", "role": "admin", "email": null } }
```

### `POST /api/v1/auth/logout` (public)

Deletes the current session and clears the cookie.

### `GET /api/v1/me`

The signed-in user: `{ id, login, email, role, createdAt }`.

### `PATCH /api/v1/me`

Update own profile. `login` (renaming yourself), `displayName` and `email` are each
optional; an empty `displayName`/`email` clears it. The response contains the updated
user.

### `POST /api/v1/me/password`

Change own password: `{ "current": "...", "next": "..." }` (`next` must be at least 8
characters). Other devices keep their sessions.

### `GET /api/v1/keys`

List own API keys (`{ id, prefix, createdAt }`).

### `POST /api/v1/keys`

Create an API key. The response contains the plaintext `token` exactly once:

```json
{ "success": true, "data": { "id": "...", "prefix": "pkt_abcd1234", "token": "pkt_..." } }
```

### `DELETE /api/v1/keys/:id`

Revoke one of your own keys. Revocation is effective immediately.

### `GET /api/v1/users` (admin)

List users.

### `POST /api/v1/users` (admin)

```json
{ "login": "alice", "email": "alice@example.com", "role": "user", "password": "..." }
```

`password`, `email` and `role` are optional (`role` defaults to `user`). An omitted
password is generated and returned once in the response, same one-time contract as the
bootstrap superuser.

### `PATCH /api/v1/users/:id` (admin)

Update `login`, `email`, `displayName` and/or `role`. Demoting the last admin answers
`409 CONFLICT`. Renamed logins keep sessions and API keys intact.

### `POST /api/v1/users/:id/password` (admin)

Reset a user's password. A new generated password is returned in the response —
shown only once (same contract as account creation).

### `DELETE /api/v1/users/:id` (admin)

Delete a user. Attempting to delete yourself or the last admin answers `409 CONFLICT`.
The user's API keys and sessions are removed with them.

## Health

### `GET /healthz` (public)

Returns service health.

```json
{ "status": "ok", "timestamp": "..." }
```

## Toolchain

### `GET /api/v1/toolchain`

Which native package-manager tools are installed on the server. Each key is a repo
type, `ok` means the type is fully usable, `missing` names the exact absent commands:

```json
{
  "success": true,
  "data": {
    "pacman": { "ok": false, "missing": ["repo-add", "bsdtar"] },
    "deb": { "ok": true, "missing": [] },
    "rpm": { "ok": true, "missing": [] },
    "flatpak": { "ok": true, "missing": [] }
  }
}
```

Creating a repo of a type with `missing` tools answers `409 TOOLCHAIN_MISSING`, and the
web UI warns about disabled types with the same information.

An ecosystem can also be switched off explicitly (independent of installed tools) —
`DISABLE_PACMAN=1` / `DISABLE_DEB=1` / `DISABLE_RPM=1` / `DISABLE_FLATPAK=1`. A
type disabled this way reports `disabledByConfig: true`, rejects creation and
uploads with `409 TYPE_DISABLED`, and produces **no** warning banner: it was a
deliberate choice.

## Repositories

### `POST /api/v1/repos`

Create a repository. `type` can be `pacman`, `deb`, `rpm`, or `flatpak`.

Request:

```json
{ "name": "myrepo", "type": "pacman", "env": "stable" }
```

`env` (the first environment's name) is optional and defaults to `stable`.

For `deb`/`rpm`, optional `targets` seeds the first environment with
distribution targets (otherwise it gets one legacy target — suite named
after the env, all arches allowed):

```json
{
  "name": "myrepo",
  "type": "deb",
  "targets": [
    { "preset": "ubuntu-24.04" },
    {
      "suite": "bookworm",
      "codename": "bookworm",
      "label": "Debian 12",
      "arches": ["amd64", "all"]
    }
  ]
}
```

Presets come from `GET /api/v1/distros`. For `pacman`/`flatpak`, optional
`envArchs` sets the first environment's arch allowlist (`null` = all).

To sign with your own GPG key instead of a generated one, pass `privateKey`
(armored private key block) and, for passphrase-protected keys, `passphrase`:

```json
{
  "name": "myrepo",
  "type": "pacman",
  "privateKey": "-----BEGIN PGP PRIVATE...",
  "passphrase": "..."
}
```

Alternatively pass `keyId` to sign with an existing pool key (see
Settings → Keys below). Generated keys get a two-year expiry by default;
pass `keyExpiresInMonths` (0 = never) to choose another period.

An importable key (secret key present, passphrase correct) is required —
otherwise the repository is not created and `400 BAD_REQUEST` explains why.

Response: `201 Created`

```json
{
  "success": true,
  "data": {
    "id": "<repo-id>",
    "name": "myrepo",
    "type": "pacman",
    "envs": [{ "id": "<env-id>", "name": "stable" }]
  }
}
```

### `GET /api/v1/distros`

The distribution preset catalog used by the create-repo and target forms:
`deb` and `rpm` preset lists (each with `suite`, `codename`, `label`,
default `arches`), plus arch suggestions for `pacman`/`flatpak`
environments.

### `POST /api/v1/repos/:repo/key` (admin)

Replace the repository's signing key (rotation). The new key is validated on
import; the old one stops signing but stays downloadable by fingerprint at
`/r/<repo>/<env>/gpg-public-key/<fingerprint>`. Metadata for every environment
is re-signed with the new key. Three request shapes:

```json
{ "generate": { "label": "myrepo 2027", "expiresInMonths": 24 } }
```

```json
{ "privateKey": "-----BEGIN PGP PRIVATE...", "passphrase": "..." }
```

```json
{ "keyId": "<pool-key-id>" }
```

`generate.label` and `expiresInMonths` are optional (`0` = never expires,
default 24 months); `passphrase` is optional for imports.

Answers `409 REPO_BUSY` while rebuild jobs are pending or running, `400
BAD_REQUEST` when an imported key is not usable, `404 NOT_FOUND` for an
unknown `keyId`. Response: `200 OK` with
`{ "fingerprint": "...", "jobIds": [...] }`.

### `GET /api/v1/repos`

List all repositories with their environments and package counts:

```json
{
  "success": true,
  "data": [
    {
      "id": "...",
      "name": "myrepo",
      "type": "pacman",
      "envs": [{ "id": "...", "name": "stable" }],
      "packageCount": 3
    }
  ]
}
```

### `DELETE /api/v1/repos/:repo` (admin)

Delete a repository with all its environments, packages and on-disk data.
Keys generated by Packratter vanish with their last repository; imported
keys stay in the pool for reuse. Answers `409 REPO_BUSY` while rebuild jobs
for it are pending or running.

### `GET /api/v1/repos/:repo`

Get a single repository: environments (with their `targets` and `archs`),
the active signing key (`activeKey` with `expiresAt`/`status`), and your
effective role.

## Packages

### `GET /api/v1/repos/:repo/:env/packages`

List packages in an environment. Supports `?q=` search and `?page=` pagination.

### `PUT /api/v1/repos/:repo/:env/packages`

Upload a package or bundle. The request body is the raw file bytes. Returns the uploaded filename and a rebuild job ID.

For `deb`/`rpm` environments, name the distribution target with
`?target=<suite>`; the parameter may be omitted while the environment has
exactly one target. An architecture outside the target's allowlist answers
`400 ARCH_NOT_ALLOWED` (the any-arch values `all`/`noarch`/`any` are always
accepted). An expired signing key answers `409 KEY_EXPIRED` — rotate it in
Settings → Keys.

Response: `202 Accepted`

```json
{
  "success": true,
  "data": { "jobId": "<job-id>", "filename": "..." }
}
```

### `DELETE /api/v1/repos/:repo/:env/packages/:filename`

Delete a package and enqueue a rebuild.

## Environments

### `POST /api/v1/repos/:repo/envs`

Create an environment (e.g. `testing`). `name` must match `[a-z0-9-]+` and be unique within the repo.

Request:

```json
{ "name": "testing" }
```

Response: `201 Created`

### `PATCH /api/v1/repos/:repo/envs/:env` (admin)

Rename an environment and/or set its arch allowlist. Renaming: client URLs
change with the name, so update downstream configurations after renaming.
For `pacman`/`flatpak` environments, `archs` is a list of allowed
architectures (`null` clears the allowlist; `any` packages are always
accepted).

Request:

```json
{ "name": "testing", "archs": ["x86_64", "aarch64"] }
```

Both fields are optional and applied independently.

### `DELETE /api/v1/repos/:repo/envs/:env` (admin)

Delete an environment with its packages and metadata. The last environment of a
repository cannot be deleted (`409 CONFLICT`), and both verbs answer `409 REPO_BUSY`
while rebuild jobs for the repository are pending or running.

### `POST /api/v1/repos/:repo/envs/:env/rebuild` (maintainer)

Regenerate the environment's indexes/metadata and re-sign them — the same
rebuild job an upload triggers. Response: `202 Accepted`

```json
{ "success": true, "data": { "jobId": "<job-id>" } }
```

### `GET /api/v1/repos/:repo/diff`

Compare two environments: `?from=<env>&to=<env>`. Returns package lists `onlyInFrom`, `onlyInTo`, and `different` (same filename, different content). deb/rpm package rows carry their distribution suite as `targetSuite`.

### `POST /api/v1/repos/:repo/promote`

Promote packages from one environment to another. Packages already present in the target (same filename) are skipped. Returns a rebuild job for the target env.

Request:

```json
{ "from": "testing", "to": "stable", "filenames": ["pkg-1.0.0-1-x86_64.pkg.tar.zst"] }
```

Omit `filenames` to promote everything. For `deb`/`rpm`, packages land on the
destination environment's target with the same suite by default; pass
`toTarget` to send them to a specific suite instead (packages whose suite
has no match and are not covered by `toTarget` are skipped). Response: `202 Accepted`

```json
{
  "success": true,
  "data": { "jobId": "<job-id>", "promoted": 1, "skipped": 0 }
}
```

`jobId` is `null` when nothing was promoted and no rebuild was needed.

## Distribution targets

deb and rpm environments serve one APT suite / rpm directory per target,
each with its own package pool and arch allowlist. Existing repositories
keep their pre-target layout via a legacy target (deb: suite = env name;
rpm: served at the rpm root).

### `POST /api/v1/repos/:repo/envs/:env/targets`

Add a target to one environment (maintainer role). Either a preset, a custom
suite, or both — explicit fields win:

```json
{ "preset": "ubuntu-24.04", "arches": ["amd64", "arm64", "all"] }
```

```json
{ "suite": "jammy", "codename": "jammy", "label": "Ubuntu 22.04" }
```

`arches` is optional (`[]` or omitted = all architectures allowed). Suites
must match `[a-z0-9-]+` and be unique within the environment. Response:
`201 Created` with the target row.

### `POST /api/v1/repos/:repo/targets`

The same payload, applied to **every** environment of the repository that
does not have that suite yet. Response: `{ "created": 2, "skipped": 1 }`.

### `PATCH /api/v1/repos/:repo/envs/:env/targets/:id` (maintainer)

Update `label`, `codename` and/or `arches`. The suite itself is immutable —
remove and re-add the target to change it.

### `DELETE /api/v1/repos/:repo/envs/:env/targets/:id` (maintainer)

Delete a target. Refuses with `409 CONFLICT` while it still holds packages.
A rebuild is enqueued that removes the target's metadata from disk.

## Keys and setup

Setup snippets reference `GET /r/:repo/:env/gpg-public-key` (below), so client
machines never need credentials.

### `GET /api/v1/repos/:repo/:env/setup-snippet`

Returns client configuration instructions for the repository type (pacman.conf block, apt sources.list entry, dnf .repo file, or flatpak remote-add commands). For `deb`/`rpm`, pass `?target=<suite>` to get the snippet for a specific distribution target; without it the environment's first target is used.

## Signing keys

The GPG key pool is managed under **Settings → Keys**; one key can sign
several repositories. Generated keys default to a two-year expiry; keys are
validated on import (secret key present, passphrase correct — stored
mode-600 and read at signing time).

### `GET /api/v1/settings/keys` (admin)

List pool keys with `label`, `fingerprint`, `algorithm`, `source`
(`generated`/`imported`), `createdAt`, `expiresAt`, `expiryStatus`
(`never`/`ok`/`expiring`/`expired`), the armored `publicKey`, and the
repositories each key is linked to (`repos` with `active` flags).

### `POST /api/v1/settings/keys` (admin)

Create a pool key without linking it to a repository:

```json
{ "mode": "generate", "label": "prod key", "expiresInMonths": 24 }
```

```json
{
  "mode": "import",
  "label": "own key",
  "privateKey": "-----BEGIN PGP PRIVATE...",
  "passphrase": "..."
}
```

`expiresInMonths` is optional (`0` = never, default 24). Response: `201
Created` with `{ "id", "fingerprint", "expiresAt" }`. Assign the key to a
repository via `POST /api/v1/repos/:repo/key` with `{ "keyId": ... }`.

### `PATCH /api/v1/settings/keys/:id` (admin)

Update `label`, and/or `expiresAt` (epoch seconds, `null` = never). Changing
the expiry rewrites the key in gpg (requires the private material to still
be on the server) and stores the whole-day date gpg actually recorded.
Imported keys get their expiry parsed automatically at import.

### `DELETE /api/v1/settings/keys/:id` (admin)

Delete an unassigned key: its private material is removed and repositories
lose the by-fingerprint download for it. A key that still signs a repository
answers `409 KEY_IN_USE` — rotate that repository first.

An expired key cannot sign: uploads and rebuilds fail with `409 KEY_EXPIRED`
until the key is rotated or its expiry extended. The web UI warns 90 days
before expiry.

## Jobs

### `GET /api/v1/jobs`

List job history, newest first. Filter with `?repo=<name>` (and `&env=<name>`); paginate with `?page=`.

### `GET /api/v1/jobs/:id`

Get job status and log. The log is written incrementally while the job runs.

### `POST /api/v1/jobs/:id/retry`

Re-run a finished job's rebuild. Returns `202 Accepted` with a new `jobId`.

## Static serving

### `GET /r/:repo/:env/*` (public)

Serve repository files with format-appropriate cache headers. For example:

- Pacman: `*.db*`, `*.files*`, `*.sig` → `no-cache`; package files → immutable.
- Deb: `dists/**` metadata → `no-cache`; `pool/**/*.deb` → immutable.
- RPM: `repodata/*` → `no-cache`; `*.rpm` → immutable.
- Flatpak: `summary`, `summary.sig`, `summary.idx` → `no-cache`; OSTree objects → immutable.

### `GET /r/:repo/:env/gpg-public-key` (public)

Returns the armored GPG public key of the repository as plain text. This is the URL
that dnf's `gpgkey=` and the setup snippets use.

### `GET /r/:repo/:env/gpg-public-key/:fingerprint` (public)

Returns the armored public key of any key ever used by the repository,
including replaced ones — for clients transitioning after a key rotation.
