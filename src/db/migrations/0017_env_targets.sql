BEGIN;

-- Distribution/architecture targets for deb and rpm environments, plus a
-- per-env arch allowlist for pacman and flatpak.
CREATE TABLE env_targets (
  id TEXT PRIMARY KEY,
  env_id TEXT NOT NULL REFERENCES envs(id) ON DELETE CASCADE,
  -- APT suite / on-disk directory label. '' keeps the env's rpm root, which
  -- only the legacy backfill below uses so existing client baseurls stay valid.
  suite TEXT NOT NULL,
  codename TEXT NOT NULL,
  label TEXT NOT NULL,
  -- Comma-separated arch allowlist; '' = no restriction.
  arches TEXT NOT NULL DEFAULT '',
  sort_index INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  UNIQUE (env_id, suite)
);

-- pacman/flatpak: per-env arch allowlist; NULL = no restriction.
ALTER TABLE envs ADD COLUMN archs TEXT;

ALTER TABLE packages ADD COLUMN target_id TEXT REFERENCES env_targets(id) ON DELETE CASCADE;

-- Every existing deb env keeps working: one legacy target named after the env
-- (suite = codename = env name), with packages linked to it. The pool files
-- move from pool/<arch>/ to pool/<suite>/<arch>/ in the boot-time data hook.
INSERT INTO env_targets (id, env_id, suite, codename, label, arches, sort_index, created_at)
SELECT lower(hex(randomblob(16))), e.id, e.name, e.name, e.name, '', 0, unixepoch()
FROM envs e JOIN repos r ON r.id = e.repo_id
WHERE r.type = 'deb';

-- Existing rpm envs keep their files at the rpm root: a legacy target with an
-- empty suite, so pre-existing baseurls keep resolving.
INSERT INTO env_targets (id, env_id, suite, codename, label, arches, sort_index, created_at)
SELECT lower(hex(randomblob(16))), e.id, '', '', e.name, '', 0, unixepoch()
FROM envs e JOIN repos r ON r.id = e.repo_id
WHERE r.type = 'rpm';

UPDATE packages
SET target_id = (SELECT t.id FROM env_targets t WHERE t.env_id = packages.env_id);

COMMIT;
