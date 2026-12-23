/**
 * Issue #350: persistence for policy-decided cancellations.
 */
import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray } from "drizzle-orm";

import type { Db } from "./client.js";
import {
  bookingCancellations,
  type CancellationAdapterKind,
  type CancellationStatus,
  type DisputeOutcome,
  type DisputeReason,
} from "./schema.js";

export type BookingCancellationRow = typeof bookingCancellations.$inferSelect;

export interface NewBookingCancellation {
  bookingId: string;
  requestedByWallet: string;
  requestedByRole: "client" | "provider";
  reason: DisputeReason;
  adapter: CancellationAdapterKind;
  tier: string;
  refundShareBps: number;
  clientRefundAmount: string;
  providerAmount: string;
  suggestedOutcome: DisputeOutcome | null;
  status: CancellationStatus;
  objectionDeadline: number | null;
  expectedSettlementAt: number;
  pendingTxHash: string | null;
  now: number;
}

export async function getBookingCancellation(
  db: Db,
  bookingId: string,
): Promise<BookingCancellationRow | undefined> {
  const rows = await db
    .select()
    .from(bookingCancellations)
    .where(eq(bookingCancellations.bookingId, bookingId))
    .limit(1);
  return rows[0];
}

export async function getBookingCancellationsForBookings(
  db: Db,
  bookingIds: string[],
): Promise<Map<string, BookingCancellationRow>> {
  if (bookingIds.length === 0) return new Map();
  const rows = await db
    .select()
    .from(bookingCancellations)
    .where(inArray(bookingCancellations.bookingId, bookingIds));
  return new Map(rows.map((row) => [row.bookingId, row]));
}

/** Inserts the cancellation row for a booking, or returns the existing active
 * one (one active cancellation per booking; "a second cancel while one is
 * pending returns the pending one"). */
export async function insertBookingCancellation(
  db: Db,
  values: NewBookingCancellation,
): Promise<BookingCancellationRow> {
  const existing = await getBookingCancellation(db, values.bookingId);
  if (existing && ["awaiting-signature", "policy-decided", "contested"].includes(existing.status)) {
    return existing;
  }
  const now = values.now;
  if (existing) {
    await db
      .update(bookingCancellations)
      .set({
        requestedByWallet: values.requestedByWallet,
        requestedByRole: values.requestedByRole,
        reason: values.reason,
        adapter: values.adapter,
        tier: values.tier,
        refundShareBps: values.refundShareBps,
        clientRefundAmount: values.clientRefundAmount,
        providerAmount: values.providerAmount,
        suggestedOutcome: values.suggestedOutcome,
        status: values.status,
        objectionDeadline: values.objectionDeadline,
        expectedSettlementAt: values.expectedSettlementAt,
        pendingTxHash: values.pendingTxHash,
        counterClaimByWallet: null,
        counterClaimAt: null,
        counterClaimNote: null,
        updatedAt: now,
        resolvedAt: null,
      })
      .where(eq(bookingCancellations.bookingId, values.bookingId));
    return (await getBookingCancellation(db, values.bookingId)) as BookingCancellationRow;
  }
  const row: BookingCancellationRow = {
    id: randomUUID(),
    bookingId: values.bookingId,
    requestedByWallet: values.requestedByWallet,
    requestedByRole: values.requestedByRole,
    reason: values.reason,
    adapter: values.adapter,
    tier: values.tier,
    refundShareBps: values.refundShareBps,
    clientRefundAmount: values.clientRefundAmount,
    providerAmount: values.providerAmount,
    suggestedOutcome: values.suggestedOutcome,
    status: values.status,
    objectionDeadline: values.objectionDeadline,
    expectedSettlementAt: values.expectedSettlementAt,
    pendingTxHash: values.pendingTxHash,
    counterClaimByWallet: null,
    counterClaimAt: null,
    counterClaimNote: null,
    createdAt: now,
    updatedAt: now,
    resolvedAt: null,
  };
  await db.insert(bookingCancellations).values(row);
  return row;
}

export async function updateBookingCancellation(
  db: Db,
  bookingId: string,
  values: Partial<Pick<
    BookingCancellationRow,
    | "status"
    | "counterClaimByWallet"
    | "counterClaimAt"
    | "counterClaimNote"
    | "updatedAt"
    | "resolvedAt"
    | "expectedSettlementAt"
  >>,
): Promise<void> {
  await db
    .update(bookingCancellations)
    .set(values)
    .where(eq(bookingCancellations.bookingId, bookingId));
}

/** The separate "policy decided" queue: only rows the policy itself decided
 * (no disagreement or no-show row can ever be created) and that no one has
 * counter-claimed yet. */
export async function listPolicyDecidedCancellations(db: Db): Promise<BookingCancellationRow[]> {
  const rows = await db
    .select()
    .from(bookingCancellations)
    .where(eq(bookingCancellations.status, "policy-decided"))
    .orderBy(desc(bookingCancellations.createdAt));
  return rows.filter(
    (row) => row.reason === "client-cancel" || row.reason === "provider-cancel",
  );
}

export async function getBookingCancellationsForStatus(
  db: Db,
  status: CancellationStatus,
): Promise<BookingCancellationRow[]> {
  return db
    .select()
    .from(bookingCancellations)
    .where(and(eq(bookingCancellations.status, status)))
    .orderBy(desc(bookingCancellations.createdAt));
}
