# Signing key lifecycle

Every repository's metadata is signed with a GPG key so clients can verify
package authenticity. Keys live in a shared pool: each key has its own
homedir under `keys/gnupg/<keyId>/` in `DATA_DIR`, and one key can sign
several repositories. **Settings → Keys** is the management surface: view,
create, import, set expiry, rotate and delete keys.

## Expiration

Generated keys get an expiry at creation — the default is **2 years**;
pick 6 months, 1 year, 2 years, 5 years or never when creating one. The
key list and repo pages show a warning badge **90 days before** a key
expires. Once a key is expired, `gpg` refuses to sign: uploads and rebuilds
fail with a clear `KEY_EXPIRED` error instead of a cryptic toolchain
failure. Rotate the key (or extend its expiry in Settings → Keys) to
resume publishing.

Expiries are stored to whole days (that is what gpg supports) and the key
list shows the date gpg actually recorded.

## Using your own key

You can bring your own GPG key instead of a generated one — either when
creating a repository ("Sign with your own key"), later from **Settings →
Keys → Rotate**, or by importing it into the pool first and assigning it
from there. Passphrase-protected keys are supported; the passphrase is
stored in `keys/passphrases/<keyId>` (mode 600) and read at signing time.
Keys are validated on import — a wrong passphrase or a public-only block is
rejected immediately.

## Rotating a key

**Settings → Keys → Rotate** does the whole rotation in one step. The new
key can be freshly generated (with its own expiry), imported, or picked
from the pool. Metadata is re-signed with the new key, so clients pinned to
the old key must install the new one. The old public key stays downloadable
by fingerprint during the transition:

```
/r/<repo>/<env>/gpg-public-key                   # current key
/r/<repo>/<env>/gpg-public-key/<fingerprint>     # any key ever used
```

A client that installs both public keys accepts old and new metadata.

> **Known limitation:** metadata is signed by one key at a time. Dual-signing
> a single artifact (`core.db.sig`, `InRelease`, …) so that either key alone
> verifies _new_ metadata is not supported — the four toolchains have no
> common mechanism for it. Rotation therefore has a switchover window; plan
> it as described below.

When the retired key no longer signs **any** repository, its private
material is dropped automatically — only the public half remains for the
transition download.

What remains is client communication:

1. Publish the new public key to clients (`/r/<repo>/<env>/gpg-public-key`,
   or the fingerprint URL for the old one). Clients that install both keys
   accept old and new metadata through the switch.
2. Expect clients pinned to the old key to reject updates until they
   install the new one — plan the switchover around your slowest client.
3. Remove the old key from client trust stores once the transition closes,
   and delete it from Settings → Keys if you want the by-fingerprint
   download gone (only keys that no longer sign anything can be deleted).

## Protecting keys with a passphrase

Generated keys have no passphrase — convenient for a team tool where the
service must sign unattended. **For repositories exposed to the internet,
use a passphrase-protected key** (import one via "Sign with your own key"
or Rotate). Whoever exfiltrates the keyring otherwise can publish packages
your clients will trust.

On import, the passphrase is stored in `keys/passphrases/<keyId>` (mode 600)
and read at signing time. Keep that file outside the backup tarball if you
can, or encrypt the whole `keys/` tree (see `backup.md`). Rotate immediately
if a passphrase file or keyring leaks.

## Backups

`keys/` contains private material. Back it up **encrypted** and restrict who
can read the backup — anyone holding the keys can publish packages as you.
See `backup.md` for the mechanics and `production.md` for the deployment
checklist item covering this.
