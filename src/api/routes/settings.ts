import { FastifyPluginAsync } from 'fastify';
import { spawnSync } from 'node:child_process';
import { eq, and } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../db/index.js';
import * as schema from '../../db/schema.js';
import { AppError } from '../../errors.js';
import { config } from '../../config.js';
import {
  dropPrivateKey,
  generateSigningKey,
  importSigningKey,
  keyExpiryFromMonths,
  keyExpiryStatus,
  setKeyExpiry,
} from '../../gpg/index.js';
import { requireAdmin } from './auth.js';
import { recordAudit } from '../../lib/audit.js';
import { clearDiscoveryCache, loadSsoConfig, ssoEnabled, testDiscovery } from '../../auth/sso.js';

// Settings are boot-time configuration: the read-only view carries the value
// for ordinary entries and only a configured flag for secrets, which are
// never sent to the client.
const envEntries: { key: string; value: () => string; secret?: boolean }[] = [
  { key: 'NODE_ENV', value: () => config.NODE_ENV },
  { key: 'PORT', value: () => String(config.PORT) },
  { key: 'BASE_URL', value: () => config.BASE_URL ?? '' },
  { key: 'DATA_DIR', value: () => config.DATA_DIR },
  { key: 'MAX_UPLOAD_MB', value: () => String(config.MAX_UPLOAD_MB) },
  { key: 'REPO_QUOTA_MB', value: () => String(config.REPO_QUOTA_MB) },
  { key: 'COMMAND_TIMEOUT_S', value: () => String(config.COMMAND_TIMEOUT_S) },
  { key: 'RATE_LIMIT_MAX', value: () => String(config.RATE_LIMIT_MAX) },
  { key: 'RATE_LIMIT_WINDOW_S', value: () => String(config.RATE_LIMIT_WINDOW_S) },
  { key: 'SESSION_TTL_MIN', value: () => String(config.SESSION_TTL_MIN) },
  { key: 'SESSION_REMEMBER_DAYS', value: () => String(config.SESSION_REMEMBER_DAYS) },
  { key: 'TRUST_PROXY', value: () => (config.TRUST_PROXY ? '1' : '0') },
  { key: 'DISABLE_PACMAN', value: () => (config.DISABLE_PACMAN ? '1' : '0') },
  { key: 'DISABLE_DEB', value: () => (config.DISABLE_DEB ? '1' : '0') },
  { key: 'DISABLE_RPM', value: () => (config.DISABLE_RPM ? '1' : '0') },
  { key: 'DISABLE_FLATPAK', value: () => (config.DISABLE_FLATPAK ? '1' : '0') },
  { key: 'LOG_LEVEL', value: () => config.LOG_LEVEL },
  { key: 'GPG_ROOT', value: () => config.GPG_ROOT },
  { key: 'ADMIN_USER', value: () => config.ADMIN_USER },
  { key: 'ADMIN_PASS', value: () => '', secret: true },
];

const ALGORITHM_NAMES: Record<number, string> = {
  1: 'RSA',
  16: 'ElGamal',
  17: 'DSA',
  18: 'ECDH',
  19: 'ECDSA',
  22: 'EdDSA',
};

function keyAlgorithm(publicArmored: string): string | null {
  // Parse the stored public key rather than the keyring: replaced keys are
  // gone from the homedir but still listable here.
  const list = spawnSync(
    'gpg',
    ['--batch', '--with-colons', '--import-options', 'show-only', '--import'],
    {
      encoding: 'utf8',
      input: publicArmored,
      env: { ...process.env, LC_ALL: 'C' },
    },
  );
  if (list.status !== 0) return null;
  const pub = list.stdout.split('\n').find((line) => line.startsWith('pub:'));
  if (!pub) return null;
  const fields = pub.split(':');
  const id = Number(fields[3] ?? 0);
  const name = ALGORITHM_NAMES[id];
  if (!name) return null;
  // The key length field is empty for ECC keys.
  return fields[2] ? `${name} (${fields[2]} bit)` : name;
}

const putSsoSchema = z.object({
  enabled: z.boolean().optional(),
  issuer: z.string().trim().url().max(512),
  clientId: z.string().trim().min(1).max(255),
  clientSecret: z.string().min(1).max(512).optional(),
  scopes: z.string().max(255).optional(),
  // '' clears a nullable field; undefined leaves it untouched
  adminClaim: z.preprocess((v) => (v === '' ? null : v), z.string().max(128).nullable().optional()),
  adminValue: z.preprocess((v) => (v === '' ? null : v), z.string().max(128).nullable().optional()),
  autoCreate: z.boolean().optional(),
  requireVerifiedEmail: z.boolean().optional(),
});

const testSsoSchema = z.object({ issuer: z.string().trim().url().max(512) });

function maskedSsoView() {
  const row = loadSsoConfig();
  return {
    exists: row !== null,
    enabled: ssoEnabled(),
    seededFromEnv: row?.seededFromEnv ?? false,
    issuer: row?.issuer ?? '',
    clientId: row?.clientId ?? '',
    scopes: row?.scopes ?? 'openid profile email',
    adminClaim: row?.adminClaim ?? null,
    adminValue: row?.adminValue ?? null,
    autoCreate: row?.autoCreate ?? true,
    requireVerifiedEmail: row?.requireVerifiedEmail ?? false,
    // the secret is never echoed back — only whether one is on file
    hasSecret: Boolean(row?.clientSecret),
  };
}

const settingsRoutes: FastifyPluginAsync = async (fastify) => {
  // Every settings verb is admin-only.
  fastify.addHook('preHandler', async (request) => {
    requireAdmin(request);
  });

  fastify.get('/env', async () => ({
    success: true,
    data: envEntries.map((entry) => ({
      key: entry.key,
      value: entry.secret ? null : entry.value(),
      configured: entry.secret ? Boolean(config.ADMIN_PASS) : true,
      secret: entry.secret === true,
    })),
  }));

  fastify.get('/sso', async () => ({ success: true, data: maskedSsoView() }));

  fastify.put('/sso', async (request) => {
    const body = putSsoSchema.parse(request.body);
    const row = loadSsoConfig();
    if (!row && !body.clientSecret) {
      throw new AppError('BAD_REQUEST', 'client secret is required on first configuration', 400);
    }

    // The admin claim only means anything as a pair: both stay or both go.
    const providesClaim = body.adminClaim !== undefined;
    const providesValue = body.adminValue !== undefined;
    if (providesClaim !== providesValue) {
      throw new AppError('BAD_REQUEST', 'admin claim and value must be set together', 400);
    }

    const values = {
      enabled: body.enabled ?? row?.enabled ?? true,
      issuer: body.issuer,
      clientId: body.clientId,
      clientSecret: body.clientSecret ?? row?.clientSecret ?? null,
      scopes: body.scopes ?? row?.scopes ?? 'openid profile email',
      adminClaim: body.adminClaim ?? row?.adminClaim ?? null,
      adminValue: body.adminValue ?? row?.adminValue ?? null,
      autoCreate: body.autoCreate ?? row?.autoCreate ?? true,
      requireVerifiedEmail: body.requireVerifiedEmail ?? row?.requireVerifiedEmail ?? false,
    };

    if (row) {
      db.update(schema.ssoConfig)
        .set({ ...values, seededFromEnv: row.seededFromEnv })
        .where(eq(schema.ssoConfig.id, row.id))
        .run();
    } else {
      db.insert(schema.ssoConfig)
        .values({ id: 'default', ...values, seededFromEnv: false })
        .run();
    }
    clearDiscoveryCache();

    recordAudit(
      request,
      'sso.config_update',
      { type: 'sso', label: values.issuer },
      {
        enabled: values.enabled,
        autoCreate: values.autoCreate,
      },
    );
    return { success: true, data: maskedSsoView() };
  });

  fastify.post('/sso/test', async (request) => {
    const body = testSsoSchema.parse(request.body);
    try {
      const discovery = await testDiscovery(body.issuer);
      return {
        success: true,
        data: { ok: true, authorizationEndpoint: discovery.authorization_endpoint },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { success: true, data: { ok: false, error: message } };
    }
  });

  fastify.get('/keys', async () => {
    const keys = db.select().from(schema.gpgKeys).all();
    const links = db
      .select({
        keyId: schema.repoKeys.keyId,
        repo: schema.repos.name,
        repoType: schema.repos.type,
        active: schema.repoKeys.active,
      })
      .from(schema.repoKeys)
      .innerJoin(schema.repos, eq(schema.repoKeys.repoId, schema.repos.id))
      .all();

    return {
      success: true,
      data: keys.map((key) => ({
        id: key.id,
        label: key.label,
        fingerprint: key.fingerprint,
        source: key.source,
        algorithm: keyAlgorithm(key.publicArmored),
        // epoch milliseconds, like every other API row the UI formats itself
        createdAt: key.createdAt * 1000,
        expiresAt: key.expiresAt === null ? null : key.expiresAt * 1000,
        expiryStatus: keyExpiryStatus(key.expiresAt),
        publicKey: key.publicArmored,
        repos: links
          .filter((link) => link.keyId === key.id)
          .map((link) => ({ repo: link.repo, repoType: link.repoType, active: link.active })),
      })),
    };
  });

  const createKeySchema = z.union([
    z.object({
      mode: z.literal('generate'),
      label: z.string().max(64).optional(),
      /** Months until expiry; 0 = never. */
      expiresInMonths: z.number().int().min(0).max(1200).optional(),
    }),
    z.object({
      mode: z.literal('import'),
      label: z.string().max(64).optional(),
      privateKey: z.string().min(1),
      passphrase: z.string().optional(),
    }),
  ]);

  // Creates a pool key without linking it to any repo yet.
  fastify.post('/keys', async (request, reply) => {
    const body = createKeySchema.parse(request.body);

    let key: { id: string; fingerprint: string; expiresAt: number | null };
    if (body.mode === 'generate') {
      const generated = generateSigningKey({
        label: body.label,
        expiresAt: keyExpiryFromMonths(body.expiresInMonths),
      });
      key = {
        id: generated.id,
        fingerprint: generated.fingerprint,
        expiresAt: generated.expiresAt,
      };
      recordAudit(
        request,
        'key.generate',
        { type: 'key', id: key.id, label: body.label ?? '' },
        {
          fingerprint: key.fingerprint,
          expiresAt: key.expiresAt,
        },
      );
    } else {
      try {
        const imported = importSigningKey({
          armoredPrivate: body.privateKey,
          passphrase: body.passphrase,
          label: body.label,
        });
        key = imported;
        recordAudit(
          request,
          'key.import',
          { type: 'key', id: key.id, label: body.label ?? '' },
          {
            fingerprint: key.fingerprint,
          },
        );
      } catch (err) {
        request.log.warn({ err }, 'key import failed');
        throw new AppError(
          'BAD_REQUEST',
          'key import failed — is it a valid armored private key with the right passphrase?',
          400,
        );
      }
    }

    reply.status(201);
    return { success: true, data: key };
  });

  const patchKeySchema = z.object({
    label: z.string().max(64).optional(),
    /** Epoch milliseconds (rows are always read in ms); null = never expires. Changing it rewrites the key in gpg. */
    expiresAt: z.number().int().nullable().optional(),
  });

  fastify.patch('/keys/:id', async (request) => {
    const { id } = request.params as { id: string };
    const body = patchKeySchema.parse(request.body);
    const row = db.select().from(schema.gpgKeys).where(eq(schema.gpgKeys.id, id)).all()[0];
    if (!row) throw new AppError('NOT_FOUND', 'key not found', 404);

    const patch: Partial<typeof schema.gpgKeys.$inferInsert> = {};
    if (body.label !== undefined) patch.label = body.label;
    if (body.expiresAt !== undefined) {
      // The API speaks milliseconds; gpg and the column store seconds.
      const seconds = body.expiresAt === null ? null : Math.floor(body.expiresAt / 1000);
      try {
        // setKeyExpiry already persists what gpg recorded; echo it back
        // instead of the requested value so the row stays truthful.
        patch.expiresAt = setKeyExpiry(
          {
            id: row.id,
            fingerprint: row.fingerprint,
            label: row.label,
            expiresAt: row.expiresAt,
          },
          seconds,
        );
      } catch (err) {
        throw new AppError(
          'BAD_REQUEST',
          err instanceof Error ? err.message : 'could not change the key expiry',
          400,
        );
      }
    }
    if (Object.keys(patch).length === 0) {
      throw new AppError('BAD_REQUEST', 'nothing to update', 400);
    }
    db.update(schema.gpgKeys).set(patch).where(eq(schema.gpgKeys.id, id)).run();

    recordAudit(request, 'key.update', { type: 'key', id, label: row.label }, patch);
    return {
      success: true,
      data: db.select().from(schema.gpgKeys).where(eq(schema.gpgKeys.id, id)).all()[0],
    };
  });

  fastify.delete('/keys/:id', async (request) => {
    const { id } = request.params as { id: string };
    const row = db.select().from(schema.gpgKeys).where(eq(schema.gpgKeys.id, id)).all()[0];
    if (!row) throw new AppError('NOT_FOUND', 'key not found', 404);

    const links = db
      .select({ repo: schema.repos.name })
      .from(schema.repoKeys)
      .innerJoin(schema.repos, eq(schema.repoKeys.repoId, schema.repos.id))
      .where(and(eq(schema.repoKeys.keyId, id), eq(schema.repoKeys.active, true)))
      .all();
    if (links.length > 0) {
      // Only active signing blocks deletion; retired (inactive) links are
      // history kept for the by-fingerprint download and go with the key.
      throw new AppError(
        'KEY_IN_USE',
        `the key still signs ${links.map((l) => l.repo).join(', ')}; rotate those repos to another key first`,
        409,
      );
    }

    dropPrivateKey(id);
    db.delete(schema.gpgKeys).where(eq(schema.gpgKeys.id, id)).run();
    recordAudit(
      request,
      'key.delete',
      { type: 'key', id, label: row.label },
      {
        fingerprint: row.fingerprint,
      },
    );
    return { success: true };
  });
};

export default settingsRoutes;
