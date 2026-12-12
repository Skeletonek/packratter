# Deb repositories

## Create a repo

```bash
TOKEN="<bootstrap-token>"

curl -X POST http://localhost:5000/api/v1/repos \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"myrepo","type":"deb"}'
```

Without further options the first environment (`stable`) gets a single
legacy target: the suite is named after the environment, all architectures
are accepted. To target specific distributions instead, pass `targets`
(the same presets are available in the web UI):

```bash
curl -X POST http://localhost:5000/api/v1/repos \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "name":"myrepo",
    "type":"deb",
    "env":"stable",
    "targets":[
      {"preset":"ubuntu-24.04"},
      {"preset":"debian-13","arches":["amd64","arm64","all"]}
    ]
  }'
```

Each target is a separate APT suite (`noble`, `trixie`, …) with its own
package pool — packages built for different distributions never mix — and an
arch allowlist (uploads of other architectures are rejected with
`400 ARCH_NOT_ALLOWED`; `all` packages are always accepted). The suite can
also be chosen freely with `{"suite":"my-suite","label":"..."}` instead of a
preset.

## Upload a package

Deb uploads name their target with the `target` query parameter:

```bash
curl -T mypackage.deb \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/octet-stream" \
  "http://localhost:5000/api/v1/repos/<repo-name>/stable/packages?target=noble"
```

The parameter may be omitted while the environment has exactly one target.

## Layout

Packages land under `pool/<suite>/<arch>/`; each target is published as
`dists/<suite>/` with `Packages`/`Release`/`InRelease`/`Release.gpg`
metadata (`Suite` and `Codename` from the target). Renaming an environment
does not change the suite — client `sources.list` entries keep working.

## Wait for the rebuild

```bash
curl http://localhost:5000/api/v1/jobs/<job-id>
```

## Configure the client

Fetch the setup snippet for the target that matches the client's
distribution and run it there:

```bash
curl "http://localhost:5000/api/v1/repos/<repo-name>/stable/setup-snippet?target=noble"
```

It adds a signed-by keyring and a `sources.list` entry, then runs
`apt-get update`. Install from the repo with:

```bash
sudo apt-get install <package>
```
