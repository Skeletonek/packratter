BEGIN;

-- Keys become a shared pool: each key carries a label, an optional expiry and
-- where it came from. Homedirs and passphrase files move from per-repo paths
-- (keys/gnupg/<repoId>) to per-key paths (keys/gnupg/<keyId>) in the
-- boot-time data hook.
ALTER TABLE gpg_keys ADD COLUMN label TEXT NOT NULL DEFAULT '';
ALTER TABLE gpg_keys ADD COLUMN expires_at INTEGER;
ALTER TABLE gpg_keys ADD COLUMN source TEXT NOT NULL DEFAULT 'generated';

-- Existing keys are 1:1 with the repo they sign; name them after it.
UPDATE gpg_keys SET label = COALESCE(
  (SELECT r.name FROM repo_keys rk JOIN repos r ON r.id = rk.repo_id
   WHERE rk.key_id = gpg_keys.id AND rk.active = 1 LIMIT 1),
  label)
WHERE label = '';

COMMIT;
