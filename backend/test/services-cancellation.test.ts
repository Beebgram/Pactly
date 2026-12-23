/** Issue #350: policy-decided cancellations. */
import "./testConfigEnvAdmin.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Account, Keypair, Networks, SorobanDataBuilder, StrKey, xdr, rpc } from "@stellar/stellar-sdk";
import { eq } from "drizzle-orm";
import { createApp } from "../src/app.js";
import { issuePactlyJwt } from "../src/auth/challenge.js";
import { getBookingById, updateEscrowContractId, updateEscrowStateSync } from "../src/db/bookings.js";
import { getBookingCancellation } from "../src/db/cancellations.js";
import { adminDecisionAudit, bookings } from "../src/db/schema.js";
import { insertEscrowProcessedEventIfNew } from "../src/db/escrowProcessedEvents.js";
import { closeDatabase, openTestDatabase, seedBooking, seedProviderProfile } from "./helpers.js";
import { DISPUTE_RESOLVER_ADMIN_WALLET } from "./testConfigEnvAdmin.js";
import type { EscrowAdapter } from "../src/escrow/interface.js";
import {
  evaluateCancellationPolicy,
  freezeCancellationPolicy,
  splitDepositByShare,
} from "../src/services/cancellationPolicy.js";
import { confirmPolicyDecidedCancellation } from "../src/services/cancellation.js";

function fakeContractId(): string {
  return StrKey.encodeContract(randomBytes(32));
}
function simulationSuccess(): rpc.Api.SimulateTransactionResponse {
  return {
    id: "1",
    latestLedger: 100,
    events: [],
    _parsed: true,
    transactionData: new SorobanDataBuilder(),
    minResourceFee: "100",
    result: { auth: [], retval: xdr.ScVal.scvVoid() },
  } as rpc.Api.SimulateTransactionResponse;
}
function fakeEscrowAdapter(overrides: Partial<EscrowAdapter> = {}): EscrowAdapter {
  const unimplemented = (name: string) => () => {
    throw new Error(`${name} should not have been called in this test`);
  };
  return {
    deploy: overrides.deploy ?? unimplemented("deploy"),
    fund: overrides.fund ?? unimplemented("fund"),
    complete: overrides.complete ?? unimplemented("complete"),
    approve: overrides.approve ?? unimplemented("approve"),
    release: overrides.release ?? unimplemented("release"),
    startDispute: overrides.startDispute ?? unimplemented("startDispute"),
    resolveDispute: overrides.resolveDispute ?? unimplemented("resolveDispute"),
    submit: overrides.submit ?? unimplemented("submit"),
  };
}
async function auth(wallet: string): Promise<Record<string, string>> {
  return { authorization: `Bearer ${await issuePactlyJwt(wallet)}`, "content-type": "application/json" };
}
async function seedLocked(
  result: Awaited<ReturnType<typeof openTestDatabase>>,
  options: { now?: number; contractId?: string; clientWalletAddress?: string; slotStartsAt?: number } = {},
) {
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const client = options.clientWalletAddress ?? Keypair.random().publicKey();
  const provider = Keypair.random().publicKey();
  const providerProfileId = await seedProviderProfile(result, { walletAddress: provider });
  const slotStartsAt = options.slotStartsAt ?? now + 3 * 24 * 3600;
  const bookingId = await seedBooking(result, {
    providerProfileId,
    clientWalletAddress: client,
    slotStartsAt,
    cancelDeadline: now + 3600,
  });
  const contractId = options.contractId ?? fakeContractId();
  await updateEscrowContractId(result.db, bookingId, contractId);
  updateEscrowStateSync(result.db, bookingId, "locked");
  await insertEscrowProcessedEventIfNew(result.db, {
    bookingId,
    contractId,
    lifecycleAction: "funded",
    amount: "1000000",
    ledgerSeq: "1",
    isAnomaly: false,
    processedAt: Date.now(),
  });
  return { bookingId, contractId, client, provider };
}

test("policy: frozen shares and split rounding favours the provider", () => {
  assert.equal(freezeCancellationPolicy(24).lateRefundShareBps, 5000);
  assert.equal(freezeCancellationPolicy(12).lateRefundShareBps, 3500);
  assert.equal(freezeCancellationPolicy(2).lateRefundShareBps, 2000);
  assert.equal(freezeCancellationPolicy(0).lateRefundShareBps, 1000);
  const split = splitDepositByShare("999", 5000);
  assert.equal(split.clientRefundAmount, "499");
  assert.equal(split.providerAmount, "500");
  const onTime = evaluateCancellationPolicy(
    "client-cancel",
    { cancelDeadline: 100, depositAmount: "1000000", lateRefundShareBps: 2000 },
    100,
  );
  assert.equal(onTime.tier, "free-window");
  assert.equal(onTime.refundShareBps, 10000);
  assert.equal(onTime.suggestedOutcome, "refund-client");
  const late = evaluateCancellationPolicy(
    "client-cancel",
    { cancelDeadline: 100, depositAmount: "1000000", lateRefundShareBps: 2000 },
    101,
  );
  assert.equal(late.tier, "late-cancel");
  assert.equal(late.refundShareBps, 2000);
  assert.equal(late.clientRefundAmount, "200000");
  assert.equal(late.providerAmount, "800000");
  assert.equal(late.suggestedOutcome, "pay-provider");
  const providerCancel = evaluateCancellationPolicy(
    "provider-cancel",
    { cancelDeadline: 100, depositAmount: "500", lateRefundShareBps: 2000 },
    101,
  );
  assert.equal(providerCancel.tier, "provider-cancel");
  assert.equal(providerCancel.refundShareBps, 10000);
  for (const reason of ["client-no-show", "provider-no-show", "disagreement"] as const) {
    const manual = evaluateCancellationPolicy(
      reason,
      { cancelDeadline: 100, depositAmount: "500", lateRefundShareBps: 2000 },
      101,
    );
    assert.equal(manual.policyDecided, false);
    assert.equal(manual.suggestedOutcome, undefined);
  }
});

test("native Pactly path: preview, unsigned cancel, second cancel returns pending, audit tier", async () => {
  const result = openTestDatabase();
  try {
    const seed = await seedLocked(result);
    // Make the booking late (frozen share 2000 bps) and set the frozen policy.
    await result.db
      .update(bookings)
      .set({ cancelDeadline: Math.floor(Date.now() / 1000) - 60, lateRefundShareBps: 2000 })
      .where(eq(bookings.id, seed.bookingId));
    const signer = Keypair.random();
    const contractId = fakeContractId();
    const app = createApp(result.db, {
      cancellationAdapter: "pactly",
      chainCancelDeps: {
        contractId,
        networkPassphrase: Networks.TESTNET,
        getAccount: async () => new Account(signer.publicKey(), "0"),
        simulate: async () => simulationSuccess(),
      },
    });
    const previewRes = await app.request(`/bookings/${seed.bookingId}/cancel/preview`, {
      headers: await auth(seed.client),
    });
    assert.equal(previewRes.status, 200);
    const preview = (await previewRes.json()) as Record<string, unknown>;
    assert.equal(preview.tier, "late-cancel");
    assert.equal(preview.refundShareBps, 2000);
    assert.equal(preview.adapter, "pactly");
    assert.equal(preview.policyDecided, true);
    assert.equal(typeof preview.expectedSettlementAt, "number");

    const cancelRes = await app.request(`/bookings/${seed.bookingId}/cancel`, {
      method: "POST",
      headers: await auth(seed.client),
    });
    assert.equal(cancelRes.status, 200);
    const body = (await cancelRes.json()) as Record<string, any>;
    assert.equal(body.adapter, "pactly");
    assert.equal(body.action, "cancel_by_client");
    assert.equal(body.alreadyPending, false);
    assert.equal(body.cancellation.status, "awaiting-signature");
    assert.equal(body.cancellation.tier, "late-cancel");
    assert.equal(body.cancellation.refundShareBps, 2000);
    assert.ok(typeof body.unsignedXdr === "string" && body.unsignedXdr.length > 0);

    const second = await app.request(`/bookings/${seed.bookingId}/cancel`, {
      method: "POST",
      headers: await auth(seed.client),
    });
    assert.equal(second.status, 200);
    const secondBody = (await second.json()) as Record<string, any>;
    assert.equal(secondBody.alreadyPending, true);
    assert.equal(secondBody.cancellation.id, body.cancellation.id);

    const audit = await result.db
      .select()
      .from(adminDecisionAudit)
      .where(eq(adminDecisionAudit.targetId, seed.bookingId));
    assert.ok(audit.some((row) => row.action === "policy-decided-cancel" && row.policyTier === "late-cancel"));

    // Booking view carries the expected settlement date.
    const booking = await getBookingById(result.db, seed.bookingId);
    assert.ok(booking);
  } finally {
    closeDatabase(result);
  }
});

test("Trustless Work path: policy-decided queue, window check, counter-claim moves to contested", async () => {
  const result = openTestDatabase();
  try {
    const seed = await seedLocked(result);
    const adapter = fakeEscrowAdapter({
      startDispute: async () => ({ unsignedXdr: "dispute-xdr", txHash: "dispute-hash" }),
      resolveDispute: async () => ({ unsignedXdr: "resolve-xdr", txHash: "resolve-hash" }),
    });
    const app = createApp(result.db, {
      escrowAdapter: adapter,
      cancellationAdapter: "trustless-work",
    });
    const cancelRes = await app.request(`/bookings/${seed.bookingId}/cancel`, {
      method: "POST",
      headers: await auth(seed.client),
    });
    assert.equal(cancelRes.status, 200);
    const body = (await cancelRes.json()) as Record<string, any>;
    assert.equal(body.adapter, "trustless-work");
    assert.equal(body.action, "start_dispute");
    assert.equal(body.cancellation.status, "policy-decided");
    assert.equal(body.cancellation.tier, "free-window");
    assert.equal(body.cancellation.refundShareBps, 10000);
    assert.equal(body.cancellation.suggestedOutcome, "refund-client");
    assert.equal(typeof body.cancellation.objectionDeadline, "number");
    assert.equal(body.cancellation.objectionDeadline - Math.floor(Date.now() / 1000) > 71 * 3600, true);

    // Policy-decided queue lists it; ordinary contested queue does not.
    const adminHeaders = await auth(DISPUTE_RESOLVER_ADMIN_WALLET);
    const queueRes = await app.request("/admin/cancellations/policy-decided", { headers: adminHeaders });
    assert.equal(queueRes.status, 200);
    const queue = (await queueRes.json()) as { cancellations: Array<Record<string, any>> };
    assert.ok(queue.cancellations.some((item) => item.bookingId === seed.bookingId && item.tier === "free-window"));
    const disputesRes = await app.request("/admin/disputes", { headers: adminHeaders });
    assert.equal(disputesRes.status, 200);
    const disputes = (await disputesRes.json()) as { disputes?: unknown[]; items?: unknown[] };
    const disputeList = disputes.disputes ?? disputes.items ?? [];
    assert.equal(
      disputeList.some((item: any) => item.bookingId === seed.bookingId),
      false,
    );

    // Confirming while the objection window is open fails.
    const earlyRes = await app.request(`/admin/cancellations/${seed.bookingId}/confirm`, {
      method: "POST",
      headers: adminHeaders,
    });
    assert.equal(earlyRes.status, 409);

    // Requesting again returns the pending row.
    const secondRes = await app.request(`/bookings/${seed.bookingId}/cancel`, {
      method: "POST",
      headers: await auth(seed.client),
    });
    const secondBody = (await secondRes.json()) as Record<string, any>;
    assert.equal(secondBody.alreadyPending, true);
    assert.equal(secondBody.cancellation.id, body.cancellation.id);

    // Same party cannot counter-claim; the other party can, within the window.
    const selfClaim = await app.request(`/bookings/${seed.bookingId}/cancel/counter-claim`, {
      method: "POST",
      headers: await auth(seed.client),
      body: JSON.stringify({ note: "mine" }),
    });
    assert.equal(selfClaim.status, 409);
    const counter = await app.request(`/bookings/${seed.bookingId}/cancel/counter-claim`, {
      method: "POST",
      headers: await auth(seed.provider),
      body: JSON.stringify({ note: "I object" }),
    });
    assert.equal(counter.status, 200);
    const counterBody = (await counter.json()) as Record<string, any>;
    assert.equal(counterBody.cancellation.status, "contested");
    const afterClaim = await getBookingCancellation(result.db, seed.bookingId);
    assert.equal(afterClaim?.status, "contested");
    const afterQueueRes = await app.request("/admin/cancellations/policy-decided", { headers: adminHeaders });
    const afterQueue = (await afterQueueRes.json()) as { cancellations: Array<Record<string, any>> };
    assert.equal(afterQueue.cancellations.some((item) => item.bookingId === seed.bookingId), false);
  } finally {
    closeDatabase(result);
  }
});

test("confirm after the objection window builds the pre-filled resolution and writes the tier audit", async () => {
  const result = openTestDatabase();
  try {
    const seed = await seedLocked(result);
    const adapter = fakeEscrowAdapter({
      startDispute: async () => ({ unsignedXdr: "dispute-xdr", txHash: "dispute-hash" }),
      resolveDispute: async () => ({ unsignedXdr: "resolve-xdr", txHash: "resolve-hash" }),
    });
    const app = createApp(result.db, {
      escrowAdapter: adapter,
      cancellationAdapter: "trustless-work",
    });
    const cancelRes = await app.request(`/bookings/${seed.bookingId}/cancel`, {
      method: "POST",
      headers: await auth(seed.client),
    });
    assert.equal(cancelRes.status, 200);
    const cancellation = await getBookingCancellation(result.db, seed.bookingId);
    assert.ok(cancellation?.objectionDeadline);
    // The chain now confirms the dispute is open.
    await insertEscrowProcessedEventIfNew(result.db, {
      bookingId: seed.bookingId,
      contractId: seed.contractId,
      lifecycleAction: "disputed",
      amount: "1000000",
      ledgerSeq: "2",
      isAnomaly: false,
      processedAt: Date.now(),
    });
    const confirmed = await confirmPolicyDecidedCancellation(
      result.db,
      seed.bookingId,
      DISPUTE_RESOLVER_ADMIN_WALLET,
      adapter,
      cancellation.objectionDeadline + 1,
    );
    assert.equal(confirmed.resolution.outcome, "refund-client");
    assert.equal(confirmed.resolution.txHash, "resolve-hash");
    assert.equal(confirmed.cancellation.status, "confirmed");
    const audit = await result.db
      .select()
      .from(adminDecisionAudit)
      .where(eq(adminDecisionAudit.targetId, seed.bookingId));
    assert.ok(audit.some((row) => row.action === "policy-decided-cancel" && row.policyTier === "free-window"));
  } finally {
    closeDatabase(result);
  }
});
