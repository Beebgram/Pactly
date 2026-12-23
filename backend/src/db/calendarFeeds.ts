/**
 * Issue #353: persistence for private calendar feed tokens. Only the SHA-256
 * hash of each token is ever written; the plaintext token exists only in the
 * create/rotate response.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { and, desc, eq, isNull } from "drizzle-orm";

import type { Db } from "./client.js";
import { calendarFeedTokens } from "./schema.js";

export type CalendarFeedRole = "client" | "provider";
export type CalendarFeedTokenRow = typeof calendarFeedTokens.$inferSelect;

/** SHA-256 hex digest of a raw feed token. */
export function hashCalendarFeedToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** A high-entropy bearer token (256 random bits, URL-safe). */
export function generateCalendarFeedToken(): string {
  return randomBytes(32).toString("base64url");
}

export interface CreateCalendarFeedTokenInput {
  walletAddress: string;
  role: CalendarFeedRole;
  label?: string | null;
  now: number;
}

export async function createCalendarFeedToken(
  db: Db,
  input: CreateCalendarFeedTokenInput,
): Promise<{ row: CalendarFeedTokenRow; token: string }> {
  const token = generateCalendarFeedToken();
  const row: CalendarFeedTokenRow = {
    id: randomUUID(),
    walletAddress: input.walletAddress,
    role: input.role,
    tokenHash: hashCalendarFeedToken(token),
    label: input.label?.trim() || null,
    createdAt: input.now,
    lastUsedAt: null,
    revokedAt: null,
  };
  await db.insert(calendarFeedTokens).values(row);
  return { row, token };
}

export async function listCalendarFeedTokensForWallet(
  db: Db,
  walletAddress: string,
): Promise<CalendarFeedTokenRow[]> {
  return db
    .select()
    .from(calendarFeedTokens)
    .where(eq(calendarFeedTokens.walletAddress, walletAddress))
    .orderBy(desc(calendarFeedTokens.createdAt));
}

/** Finds an active (non-revoked) token by its raw value. The lookup hashes
 * the presented token, queries by that hash and then compares the two hashes
 * with `timingSafeEqual`, so comparison never leaks timing. A revoked token
 * is treated exactly like an unknown one. */
export async function findActiveCalendarFeedToken(
  db: Db,
  rawToken: string,
): Promise<CalendarFeedTokenRow | undefined> {
  if (!rawToken || rawToken.length > 512) {
    return undefined;
  }
  const computed = hashCalendarFeedToken(rawToken);
  const rows = await db
    .select()
    .from(calendarFeedTokens)
    .where(and(eq(calendarFeedTokens.tokenHash, computed), isNull(calendarFeedTokens.revokedAt)))
    .limit(1);
  const row = rows[0];
  if (!row) {
    return undefined;
  }
  const storedHash = Buffer.from(row.tokenHash, "hex");
  const computedHash = Buffer.from(computed, "hex");
  if (storedHash.length !== computedHash.length || !timingSafeEqual(storedHash, computedHash)) {
    return undefined;
  }
  return row;
}

export async function touchCalendarFeedToken(db: Db, id: string, now: number): Promise<void> {
  await db.update(calendarFeedTokens).set({ lastUsedAt: now }).where(eq(calendarFeedTokens.id, id));
}

export async function rotateCalendarFeedToken(
  db: Db,
  walletAddress: string,
  id: string,
): Promise<{ row: CalendarFeedTokenRow; token: string } | undefined> {
  const rows = await db
    .select()
    .from(calendarFeedTokens)
    .where(
      and(
        eq(calendarFeedTokens.id, id),
        eq(calendarFeedTokens.walletAddress, walletAddress),
        isNull(calendarFeedTokens.revokedAt),
      ),
    )
    .limit(1);
  if (!rows[0]) {
    return undefined;
  }
  const token = generateCalendarFeedToken();
  const tokenHash = hashCalendarFeedToken(token);
  await db
    .update(calendarFeedTokens)
    .set({ tokenHash, lastUsedAt: null })
    .where(eq(calendarFeedTokens.id, id));
  return { row: { ...rows[0], tokenHash, lastUsedAt: null }, token };
}

export async function revokeCalendarFeedToken(
  db: Db,
  walletAddress: string,
  id: string,
  now: number,
): Promise<boolean> {
  const result = await db
    .update(calendarFeedTokens)
    .set({ revokedAt: now })
    .where(
      and(
        eq(calendarFeedTokens.id, id),
        eq(calendarFeedTokens.walletAddress, walletAddress),
        isNull(calendarFeedTokens.revokedAt),
      ),
    );
  return result.changes > 0;
}
