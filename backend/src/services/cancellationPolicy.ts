/**
 * Issue #349 / #350: the one policy module that defines cancellation
 * outcomes. Every booking freezes its policy at creation (`lateRefundShareBps`
 * plus the cancellation window it was quoted), and every read/route asks this
 * module what the frozen policy decides instead of re-implementing the rules.
 *
 * Refund schedule (basis points of the locked deposit):
 * - on-time client cancellation (now <= cancelDeadline): free-window, 100%
 *   back to the client.
 * - late client cancellation (now > cancelDeadline): late-cancel tier, the
 *   booking's frozen `lateRefundShareBps` back to the client, the rest to the
 *   professional. Rounding favours the professional (same rule as the escrow
 *   contract, issue #351).
 * - provider cancellation (client-cancel / provider-cancel): provider-cancel
 *   tier, 100% back to the client.
 * - no-show (either side) and disagreement: never decided by policy; they go
 *   to the ordinary contested queue.
 */
import type { BookingRow } from "../db/bookings.js";
import type { DisputeOutcome, DisputeReason } from "../db/schema.js";

export const CANCELLATION_POLICY_VERSION = 1;
export const MAX_REFUND_SHARE_BPS = 10_000;

/** Tier 2 default frozen on new bookings: a late cancellation within a
 * 24-hour-or-longer window returns half the deposit to the client. Shorter
 * windows return less, so a shop with a short window is not exposed to a
 * last-minute full loss. */
export const DEFAULT_LATE_REFUND_SHARE_BPS = 5_000;

export const OBJECTION_WINDOW_SECONDS = 72 * 60 * 60;

export type CancellationTier =
  | "free-window"
  | "late-cancel"
  | "provider-cancel"
  | "no-show"
  | "disagreement";

export interface FrozenCancellationPolicy {
  policyVersion: number;
  cancellationWindowHours: number;
  lateRefundShareBps: number;
}

export interface CancellationOutcome {
  reason: DisputeReason;
  tier: CancellationTier;
  /** Share of the locked deposit, in basis points, returned to the client. */
  refundShareBps: number;
  /** Integer string, smallest unit. */
  clientRefundAmount: string;
  /** Integer string, smallest unit; always `deposit - clientRefundAmount`. */
  providerAmount: string;
  suggestedOutcome: DisputeOutcome | undefined;
  /** True only for the reasons the policy decides on its own (on-time/late
   * client cancellation and provider cancellation). No-show and disagreement
   * are always manual. */
  policyDecided: boolean;
}

/** Freezes a booking's refund schedule from the shop's quoted window. The
 * result is written once on the booking and never re-read from the profile. */
export function freezeCancellationPolicy(
  cancellationWindowHours: number,
): FrozenCancellationPolicy {
  let lateRefundShareBps = DEFAULT_LATE_REFUND_SHARE_BPS;
  if (cancellationWindowHours <= 0) {
    lateRefundShareBps = 1_000;
  } else if (cancellationWindowHours < 6) {
    lateRefundShareBps = 2_000;
  } else if (cancellationWindowHours < 24) {
    lateRefundShareBps = 3_500;
  }
  return {
    policyVersion: CANCELLATION_POLICY_VERSION,
    cancellationWindowHours,
    lateRefundShareBps: Math.max(0, Math.min(MAX_REFUND_SHARE_BPS, lateRefundShareBps)),
  };
}

/** Splits an integer-string deposit between client and provider: the client
 * gets `floor(amount * shareBps / 10000)`, the provider gets the remainder. */
export function splitDepositByShare(
  amount: string,
  refundShareBps: number,
): { clientRefundAmount: string; providerAmount: string } {
  const total = BigInt(amount);
  const share = BigInt(Math.max(0, Math.min(MAX_REFUND_SHARE_BPS, Math.trunc(refundShareBps))));
  const client = (total * share) / 10_000n;
  return {
    clientRefundAmount: client.toString(),
    providerAmount: (total - client).toString(),
  };
}

function policyOutcome(refundShareBps: number): DisputeOutcome {
  // Trustless Work resolves all-or-nothing (partial on-chain refunds are out
  // of scope for #350): a refund share of at least half is built as
  // refund-client, anything less as pay-provider.
  return refundShareBps >= 5_000 ? "refund-client" : "pay-provider";
}

export function evaluateCancellationPolicy(
  reason: DisputeReason,
  booking: Pick<BookingRow, "cancelDeadline" | "depositAmount" | "lateRefundShareBps">,
  now: number,
): CancellationOutcome {
  let tier: CancellationTier;
  let refundShareBps: number;
  let policyDecided = true;

  switch (reason) {
    case "client-cancel":
      if (now <= booking.cancelDeadline) {
        tier = "free-window";
        refundShareBps = MAX_REFUND_SHARE_BPS;
      } else {
        tier = "late-cancel";
        refundShareBps = booking.lateRefundShareBps ?? 0;
      }
      break;
    case "provider-cancel":
      tier = "provider-cancel";
      refundShareBps = MAX_REFUND_SHARE_BPS;
      break;
    case "client-no-show":
    case "provider-no-show":
      tier = "no-show";
      refundShareBps = 0;
      policyDecided = false;
      break;
    case "disagreement":
    default:
      tier = "disagreement";
      refundShareBps = 0;
      policyDecided = false;
      break;
  }

  const { clientRefundAmount, providerAmount } = splitDepositByShare(booking.depositAmount, refundShareBps);
  return {
    reason,
    tier,
    refundShareBps,
    clientRefundAmount,
    providerAmount,
    suggestedOutcome: policyDecided ? policyOutcome(refundShareBps) : undefined,
    policyDecided,
  };
}

/** The policy tier a settlement used, for the audit row. */
export function policyTierAuditLabel(tier: CancellationTier): string {
  switch (tier) {
    case "free-window":
      return "cancellation policy tier: free-window (100% refund)";
    case "late-cancel":
      return "cancellation policy tier: late-cancel (frozen refund share)";
    case "provider-cancel":
      return "cancellation policy tier: provider-cancel (100% refund)";
    case "no-show":
      return "cancellation policy tier: no-show (manual review)";
    case "disagreement":
      return "cancellation policy tier: disagreement (manual review)";
  }
}
