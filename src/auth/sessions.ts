import { createHash, randomBytes } from 'node:crypto';
import type { FastifyReply } from 'fastify';
import { and, eq, lt } from 'drizzle-orm';
import { db } from '../db/index.js';
import * as schema from '../db/schema.js';
import { config } from '../config.js';
import { nowSeconds } from '../lib/time.js';

export const SESSION_COOKIE = 'pks_session';
const COOKIE_PREFIX = 'pks_';

/**
 * Session ids are 256-bit random secrets; sha256 is enough protection for them
 * (no offline search value), argon2 stays reserved for low-entropy secrets.
 */
function hashCookieValue(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export { hashCookieValue };

export interface CreatedSession {
  cookieValue: string;
  /** Cookie Max-Age in seconds; undefined = browser-session cookie */
  maxAge: number | undefined;
}

/** Every sign-in path (login, 2FA finish, SSO) sets the session cookie this way. */
export function setSessionCookie(
  reply: FastifyReply,
  session: CreatedSession,
  secure: boolean,
): void {
  reply.setCookie(SESSION_COOKIE, session.cookieValue, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure,
    ...(session.maxAge === undefined ? {} : { maxAge: session.maxAge }),
  });
}

export function createSession(
  userId: string,
  remember: boolean,
  userAgent?: string,
): CreatedSession {
  const cookieValue = `${COOKIE_PREFIX}${randomBytes(32).toString('base64url')}`;
  const ttlSeconds = remember ? config.SESSION_REMEMBER_DAYS * 86400 : config.SESSION_TTL_MIN * 60;
  db.insert(schema.sessions)
    .values({
      id: hashCookieValue(cookieValue),
      userId,
      expiresAt: nowSeconds() + ttlSeconds,
      createdAt: nowSeconds(),
      userAgent: userAgent?.slice(0, 256) ?? null,
    })
    .run();
  return { cookieValue, maxAge: remember ? config.SESSION_REMEMBER_DAYS * 86400 : undefined };
}

export function deleteSession(cookieValue: string): void {
  db.delete(schema.sessions)
    .where(eq(schema.sessions.id, hashCookieValue(cookieValue)))
    .run();
}

export function deleteSessionById(id: string, userId: string): boolean {
  const result = db
    .delete(schema.sessions)
    .where(and(eq(schema.sessions.id, id), eq(schema.sessions.userId, userId)))
    .run();
  return result.changes > 0;
}

export function deleteAllSessions(userId: string): void {
  db.delete(schema.sessions).where(eq(schema.sessions.userId, userId)).run();
}

export function listSessions(userId: string) {
  return db
    .select()
    .from(schema.sessions)
    .where(eq(schema.sessions.userId, userId))
    .orderBy(schema.sessions.createdAt)
    .all();
}

export function purgeExpiredSessions(): void {
  db.delete(schema.sessions).where(lt(schema.sessions.expiresAt, nowSeconds())).run();
}

export function sessionUserId(cookieValue: string): string | null {
  if (!cookieValue.startsWith(COOKIE_PREFIX) || cookieValue.length < 40) {
    return null;
  }
  const rows = db
    .select()
    .from(schema.sessions)
    .where(eq(schema.sessions.id, hashCookieValue(cookieValue)))
    .all();
  const row = rows[0];
  if (!row) {
    return null;
  }
  if (row.expiresAt <= nowSeconds()) {
    db.delete(schema.sessions).where(eq(schema.sessions.id, row.id)).run();
    return null;
  }
  return row.userId;
}
