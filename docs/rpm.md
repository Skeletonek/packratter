# RPM repositories

## Create a repo

```bash
TOKEN="<bootstrap-token>"

curl -X POST http://localhost:5000/api/v1/repos \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"myrepo","type":"rpm"}'
```

Without further options the first environment (`stable`) keeps the legacy
layout: one implicit target served at the rpm root, so `baseurl`s ending in
`/rpm` stay valid. To target specific distributions instead, pass `targets`
(the same presets are available in the web UI):

```bash
curl -X POST http://localhost:5000/api/v1/repos \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "name":"myrepo",
    "type":"rpm",
    "env":"stable",
    "targets":[
      {"preset":"fedora-43"},
      {"preset":"el9","arches":["x86_64","aarch64"]}
    ]
  }'
```

Each target is its own directory (`rpm/fedora-43/`, `rpm/el9/`) with its own
package pool and repodata, plus an arch allowlist (uploads of other
architectures are rejected with `400 ARCH_NOT_ALLOWED`; `noarch` packages are
always accepted).

## Upload a package

RPM uploads name their target with the `target` query parameter:

```bash
curl -T mypackage.rpm \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/octet-stream" \
  "http://localhost:5000/api/v1/repos/<repo-name>/stable/packages?target=fedora-43"
```

The parameter may be omitted while the environment has exactly one target.

## Wait for the rebuild

```bash
curl http://localhost:5000/api/v1/jobs/<job-id>
```

## Configure the client

Fetch the setup snippet for the target that matches the client's
distribution and run it there:

```bash
curl "http://localhost:5000/api/v1/repos/<repo-name>/stable/setup-snippet?target=fedora-43"
```

It writes a `.repo` file with `repo_gpgcheck=1` (the repodata is GPG-signed;
package signatures are not checked) and a `baseurl` ending in
`/rpm/<target>`. Install from the repo with:

```bash
sudo dnf install <package>
```
