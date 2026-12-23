/**
 * Issue #350: settle cancellations the frozen policy already decides without
 * making the user wait in the manual dispute queue.
 *
 * - Native Pactly contract path: builds `cancel_by_client` or
 *   `cancel_by_professional` for the caller to sign; no admin step.
 * - Trustless Work path: opens the dispute and places it in the separate
 *   "policy decided" queue with the outcome pre-filled. After the objection
 *   window, with no counter-claim, one admin confirmation builds the
 *   resolution without re-entering anything. A counter-claim moves the case to
 *   the ordinary contested queue.
 * - Every automatic or confirmed settlement writes an audit row naming the
 *   policy tier that applied.
 * - No-show and disagreement reasons never take this path.
 */
import { config } from "../config.js";
import type { Db } from "../db/client.js";
import { getBookingById } from "../db/bookings.js";
import {
  getBookingCancellation,
  getBookingCancellationsForBookings,
  insertBookingCancellation,
  listPolicyDecidedCancellations,
  updateBookingCancellation,
  type BookingCancellationRow,
} from "../db/cancellations.js";
import { insertAdminDecisionAuditSync } from "../db/adminDecisionAudit.js";
import { getProviderProfileById } from "../db/providerProfiles.js";
import { getSlotById } from "../db/availabilitySlots.js";
import type { DisputeOutcome, DisputeReason } from "../db/schema.js";
import type { EscrowAdapter } from "../escrow/interface.js";
import { defaultEscrowAdapter } from "../escrow/trustless-work/client.js";
import {
  buildCancelByClientUnsigned,
  buildCancelByProfessionalUnsigned,
  type ChainCallDeps,
} from "../chain/client.js";
import {
  getBookingForClientOrProvider,
  listOpenDisputes,
  openDispute,
  resolveBookingDispute,
  type OpenDisputeResult,
  type AdminDisputeListItem,
} from "./booking.js";
import {
  evaluateCancellationPolicy,
  OBJECTION_WINDOW_SECONDS,
  policyTierAuditLabel,
  type CancellationOutcome,
  type CancellationTier,
} from "./cancellationPolicy.js";
import type { CancellationAdapterKind } from "../db/schema.js";

export class CancellationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CancellationError";
  }
}
export class CounterClaimNotAllowedError extends CancellationError {
  constructor(message = "This cancellation cannot be counter-claimed right now.") {
    super(message);
    this.name = "CounterClaimNotAllowedError";
  }
}
export class ObjectionWindowOpenError extends CancellationError {
  constructor(message = "The objection window is still open. Try again after it closes.") {
    super(message);
    this.name = "ObjectionWindowOpenError";
  }
}
export class ObjectionWindowClosedError extends CancellationError {
  constructor(message = "The objection window for this cancellation has closed.") {
    super(message);
    this.name = "ObjectionWindowClosedError";
  }
}

function requireLockedBooking(booking: Awaited<ReturnType<typeof getBookingById>>) {
  if (!booking) {
    throw new CancellationError("No booking was found with that id.");
  }
  if (booking.escrowState !== "locked" || !booking.escrowContractId) {
    throw new CancellationError(
      `Booking "${booking.id}" must be locked with a persisted escrow contractId to cancel (escrowState is "${booking.escrowState}")`,
    );
  }
}

/** Which escrow path this booking is on. The native Pactly contract holds all
 * bookings under the single configured contract id; a Trustless Work escrow
 * gets its own deployed contract id per booking. `forced` lets tests or a
 * deployment pin the choice explicitly. */
export function detectCancellationAdapter(
  booking: { escrowContractId: string | null },
  forced?: CancellationAdapterKind | "auto",
): CancellationAdapterKind {
  if (forced && forced !== "auto") return forced;
  if (
    booking.escrowContractId !== null &&
    config.escrowContractId !== "" &&
    booking.escrowContractId === config.escrowContractId
  ) {
    return "pactly";
  }
  return "trustless-work";
}

export interface CancellationPreview extends CancellationOutcome {
  adapter: CancellationAdapterKind;
  expectedSettlementAt: number;
  objectionWindowSeconds: number;
  pending: boolean;
}

/** Read-only preview of what the frozen policy would decide if the wallet
 * cancelled right now. The route never writes anything. */
export async function previewCancellation(
  db: Db,
  bookingId: string,
  walletAddress: string,
  now: number = Math.floor(Date.now() / 1000),
  forcedAdapter?: CancellationAdapterKind | "auto",
): Promise<CancellationPreview> {
  const { booking, role } = await getBookingForClientOrProvider(db, bookingId, walletAddress);
  requireLockedBooking(booking);
  const reason: DisputeReason = role === "client" ? "client-cancel" : "provider-cancel";
  const outcome = evaluateCancellationPolicy(reason, booking, now);
  const adapter = detectCancellationAdapter(booking, forcedAdapter);
  const existing = await getBookingCancellation(db, bookingId);
  const expectedSettlementAt =
    existing?.expectedSettlementAt ??
    (adapter === "pactly" ? now : now + OBJECTION_WINDOW_SECONDS);
  return {
    ...outcome,
    adapter,
    expectedSettlementAt,
    objectionWindowSeconds: adapter === "pactly" ? 0 : OBJECTION_WINDOW_SECONDS,
    pending: existing !== undefined && ["awaiting-signature", "policy-decided", "contested"].includes(existing.status),
  };
}

export interface RequestCancellationOptions {
  adapter?: EscrowAdapter;
  adapterKind?: CancellationAdapterKind | "auto";
  now?: number;
  chainDeps?: Partial<ChainCallDeps>;
}

export interface RequestCancellationResult {
  cancellation: BookingCancellationRow;
  alreadyPending: boolean;
  adapter: CancellationAdapterKind;
  action: "cancel_by_client" | "cancel_by_professional" | "start_dispute";
  outcome: CancellationOutcome;
  expectedSettlementAt: number;
  unsignedXdr?: string;
  txHash?: string;
}

/** `POST /bookings/:id/cancel`: the policy decides the outcome from the
 * booking's frozen policy and the submit-time ledger clock. */
export async function requestCancellation(
  db: Db,
  bookingId: string,
  walletAddress: string,
  options: RequestCancellationOptions = {},
): Promise<RequestCancellationResult> {
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const { booking, role } = await getBookingForClientOrProvider(db, bookingId, walletAddress);
  requireLockedBooking(booking);
  const reason: DisputeReason = role === "client" ? "client-cancel" : "provider-cancel";
  const outcome = evaluateCancellationPolicy(reason, booking, now);
  const adapterKind = detectCancellationAdapter(booking, options.adapterKind);

  // A second cancel while one is pending returns the pending one.
  const existing = await getBookingCancellation(db, bookingId);
  if (existing && ["awaiting-signature", "policy-decided", "contested"].includes(existing.status)) {
    return {
      cancellation: existing,
      alreadyPending: true,
      adapter: existing.adapter,
      action:
        existing.requestedByRole === "client" ? "cancel_by_client" : "cancel_by_professional",
      outcome,
      expectedSettlementAt: existing.expectedSettlementAt ?? now,
    };
  }

  if (adapterKind === "pactly") {
    const action = role === "client" ? "cancel_by_client" : "cancel_by_professional";
    const built =
      role === "client"
        ? await buildCancelByClientUnsigned(bookingId, walletAddress, options.chainDeps)
        : await buildCancelByProfessionalUnsigned(bookingId, walletAddress, options.chainDeps);
    const cancellation = await insertBookingCancellation(db, {
      bookingId,
      requestedByWallet: walletAddress,
      requestedByRole: role,
      reason,
      adapter: "pactly",
      tier: outcome.tier,
      refundShareBps: outcome.refundShareBps,
      clientRefundAmount: outcome.clientRefundAmount,
      providerAmount: outcome.providerAmount,
      suggestedOutcome: outcome.suggestedOutcome ?? null,
      status: "awaiting-signature",
      objectionDeadline: null,
      expectedSettlementAt: now,
      pendingTxHash: built.txHash,
      now,
    });
    // Automatic settlement on the native path: the policy decided it now.
    db.transaction((tx) => {
      insertAdminDecisionAuditSync(tx, {
        adminWallet: walletAddress,
        action: "policy-decided-cancel",
        targetId: bookingId,
        reason: policyTierAuditLabel(outcome.tier as CancellationTier),
        policyTier: outcome.tier,
        decidedAt: Date.now(),
      });
    });
    return {
      cancellation,
      alreadyPending: false,
      adapter: "pactly",
      action,
      outcome,
      expectedSettlementAt: now,
      unsignedXdr: built.unsignedXdr,
      txHash: built.txHash,
    };
  }

  // Trustless Work path: open the dispute, then place it in the separate
  // policy-decided queue with the outcome pre-filled.
  const adapter = options.adapter ?? defaultEscrowAdapter;
  const dispute: OpenDisputeResult = await openDispute(
    db,
    bookingId,
    walletAddress,
    reason,
    adapter,
    now,
    `Policy-decided cancellation (${outcome.tier})`,
  );
  const objectionDeadline = now + OBJECTION_WINDOW_SECONDS;
  const cancellation = await insertBookingCancellation(db, {
    bookingId,
    requestedByWallet: walletAddress,
    requestedByRole: role,
    reason,
    adapter: "trustless-work",
    tier: outcome.tier,
    refundShareBps: outcome.refundShareBps,
    clientRefundAmount: outcome.clientRefundAmount,
    providerAmount: outcome.providerAmount,
    suggestedOutcome: outcome.suggestedOutcome ?? dispute.suggestedOutcome ?? null,
    status: "policy-decided",
    objectionDeadline,
    expectedSettlementAt: objectionDeadline,
    pendingTxHash: dispute.txHash,
    now,
  });
  return {
    cancellation,
    alreadyPending: false,
    adapter: "trustless-work",
    action: "start_dispute",
    outcome,
    expectedSettlementAt: objectionDeadline,
    unsignedXdr: dispute.unsignedXdr,
    txHash: dispute.txHash,
  };
}

/** `/bookings/:id/cancel/counter-claim`: the other party objects during the
 * objection window; the case moves to the ordinary contested queue. */
export async function counterClaimCancellation(
  db: Db,
  bookingId: string,
  walletAddress: string,
  note: string = "",
  now: number = Math.floor(Date.now() / 1000),
): Promise<BookingCancellationRow> {
  const { booking } = await getBookingForClientOrProvider(db, bookingId, walletAddress);
  const cancellation = await getBookingCancellation(db, bookingId);
  if (!cancellation || cancellation.status !== "policy-decided") {
    throw new CounterClaimNotAllowedError("There is no policy-decided cancellation to counter-claim.");
  }
  if (cancellation.requestedByWallet === walletAddress) {
    throw new CounterClaimNotAllowedError("Only the other party may counter-claim this cancellation.");
  }
  if (cancellation.objectionDeadline !== null && now > cancellation.objectionDeadline) {
    throw new ObjectionWindowClosedError();
  }
  const trimmedNote = note.trim().slice(0, 500);
  await updateBookingCancellation(db, bookingId, {
    status: "contested",
    counterClaimByWallet: walletAddress,
    counterClaimAt: now,
    counterClaimNote: trimmedNote || null,
    updatedAt: now,
  });
  void booking;
  return (await getBookingCancellation(db, bookingId)) as BookingCancellationRow;
}

export interface PolicyDecidedQueueItem {
  bookingId: string;
  cancellationId: string;
  provider: { id: string; displayName: string; title: string };
  clientWalletAddress: string;
  slotStartsAt: number | null;
  reason: DisputeReason;
  tier: string;
  refundShareBps: number;
  clientRefundAmount: string;
  providerAmount: string;
  suggestedOutcome: DisputeOutcome | null;
  objectionDeadline: number | null;
  expectedSettlementAt: number | null;
  objectionWindowOpen: boolean;
  createdAt: number;
}

/** The separate "policy decided" queue. No disagreement or no-show booking
 * can ever appear here (those reasons never create a policy cancellation). */
export async function listPolicyDecidedQueue(
  db: Db,
  now: number = Math.floor(Date.now() / 1000),
): Promise<PolicyDecidedQueueItem[]> {
  const rows = await listPolicyDecidedCancellations(db);
  const items: PolicyDecidedQueueItem[] = [];
  for (const row of rows) {
    if (row.reason !== "client-cancel" && row.reason !== "provider-cancel") continue;
    const booking = await getBookingById(db, row.bookingId);
    if (!booking) continue;
    const profile = await getProviderProfileById(db, booking.providerProfileId);
    const slot = booking.slotId ? await getSlotById(db, booking.slotId) : undefined;
    items.push({
      bookingId: booking.id,
      cancellationId: row.id,
      provider: profile
        ? { id: profile.id, displayName: profile.displayName, title: profile.title }
        : { id: booking.providerProfileId, displayName: "", title: "" },
      clientWalletAddress: booking.clientWalletAddress,
      slotStartsAt: slot?.startsAt ?? null,
      reason: row.reason,
      tier: row.tier,
      refundShareBps: row.refundShareBps,
      clientRefundAmount: row.clientRefundAmount,
      providerAmount: row.providerAmount,
      suggestedOutcome: row.suggestedOutcome,
      objectionDeadline: row.objectionDeadline,
      expectedSettlementAt: row.expectedSettlementAt,
      objectionWindowOpen: row.objectionDeadline !== null && now < row.objectionDeadline,
      createdAt: row.createdAt,
    });
  }
  return items;
}

/** One admin confirmation after the objection window builds the resolution
 * from the pre-filled outcome, with nothing to re-enter. Writes an audit row
 * naming the policy tier that applied. */
export async function confirmPolicyDecidedCancellation(
  db: Db,
  bookingId: string,
  adminWallet: string,
  adapter: EscrowAdapter = defaultEscrowAdapter,
  now: number = Math.floor(Date.now() / 1000),
): Promise<{
  cancellation: BookingCancellationRow;
  resolution: { unsignedXdr: string; txHash: string; outcome: DisputeOutcome };
  outcome: DisputeOutcome;
}> {
  const cancellation = await getBookingCancellation(db, bookingId);
  if (!cancellation || cancellation.status !== "policy-decided") {
    throw new CounterClaimNotAllowedError("This booking has no policy-decided cancellation awaiting confirmation.");
  }
  if (cancellation.objectionDeadline !== null && now < cancellation.objectionDeadline) {
    throw new ObjectionWindowOpenError();
  }
  const outcome: DisputeOutcome =
    cancellation.suggestedOutcome ??
    (cancellation.refundShareBps >= 5_000 ? "refund-client" : "pay-provider");
  const tier = cancellation.tier as CancellationTier;
  const resolution = await resolveBookingDispute(db, bookingId, outcome, adapter, {
    adminWallet,
    reason: policyTierAuditLabel(tier),
    policyTier: tier,
  });
  await updateBookingCancellation(db, bookingId, {
    status: "confirmed",
    resolvedAt: now,
    updatedAt: now,
  });
  return {
    cancellation: (await getBookingCancellation(db, bookingId)) as BookingCancellationRow,
    resolution,
    outcome,
  };
}

/** The ordinary contested queue with policy-decided rows filtered out
 * (see `listOpenDisputes`). Exported for tests of the queue split. */
export async function listContestedDisputes(db: Db): Promise<AdminDisputeListItem[]> {
  return listOpenDisputes(db);
}
