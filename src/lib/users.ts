import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import * as schema from '../db/schema.js';

export type SchemaUser = typeof schema.users.$inferSelect;

export function getUserById(id: string): SchemaUser | undefined {
  return db.select().from(schema.users).where(eq(schema.users.id, id)).all()[0];
}

export function adminCount(): number {
  return db.select().from(schema.users).where(eq(schema.users.role, 'admin')).all().length;
}
