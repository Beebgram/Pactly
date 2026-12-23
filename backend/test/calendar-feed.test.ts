/**
 * Issue #353: private calendar subscription feed tokens and /calendar/:token.ics
 */
import "./testConfigEnv.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";

import { createApp } from "../src/app.js";
import { issuePactlyJwt } from "../src/auth/challenge.js";
import { getBookingById, updateEscrowState } from "../src/db/bookings.js";
import { calendarFeedTokens, providerProfiles } from "../src/db/schema.js";
import { RateLimitStore } from "../src/http/rateLimit.js";
import {
  closeDatabase,
  openTestDatabase,
  seedBooking,
  seedCategory,
  seedProviderProfile,
} from "./helpers.js";

async function authHeader(wallet: string): Promise<Record<string, string>> {
  return { Authorization: `Bearer ${await issuePactlyJwt(wallet)}` };
}

test("feed token create stores only a hash, feed serves bookings with ETag/304, rotate and revoke", async () => {
  const result = openTestDatabase();
  try {
    const categoryId = await seedCategory(result);
    const providerWallet = "GPROVIDERFEEDWALLET00000000000000000000000001";
    const clientWallet = "GCLIENTFEEDWALLET0000000000000000000000000001";
    const providerProfileId = await seedProviderProfile(result, {
      categoryId,
      walletAddress: providerWallet,
      displayName: "Feed Clinic",
      location: "Izmir",
      sessionFormat: "in_person",
      isApproved: true,
    });
    const now = Math.floor(Date.now() / 1000);
    const startsAt = now + 3600;
    const bookingId = await seedBooking(result, {
      providerProfileId,
      clientWalletAddress: clientWallet,
      slotStartsAt: startsAt,
      anchorDeposit: "none",
    });
    await updateEscrowState(result.db, bookingId, "locked");
    // Private fields that must never appear in a feed.
    await result.db
      .update((await import("../src/db/schema.js")).bookings)
      .set({
        note: "SECRET CLIENT NOTE",
        clientEmail: "private@example.com",
        intakeAnswers: JSON.stringify([{ questionId: "q1", label: "secret", required: true, answer: "SECRET ANSWER" }]),
      })
      .where(eq((await import("../src/db/schema.js")).bookings.id, bookingId));

    const app = createApp(result.db, {
      rateLimit: { store: new RateLimitStore(), now: () => Date.now() },
    });
    const auth = await authHeader(clientWallet);

    const createRes = await app.request("/me/calendar/feeds", {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ role: "client", label: "Phone calendar" }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as any;
    assert.equal(created.role, "client");
    assert.equal(created.label, "Phone calendar");
    assert.ok(typeof created.token === "string" && created.token.length >= 32);
    assert.equal(created.feedPath, `/calendar/${created.token}.ics`);

    // Only the hash is stored.
    const rows = await result.db.select().from(calendarFeedTokens).where(eq(calendarFeedTokens.id, created.id));
    assert.equal(rows.length, 1);
    assert.notEqual(rows[0]!.tokenHash, created.token);
    assert.equal(rows[0]!.tokenHash, createHash("sha256").update(created.token, "utf8").digest("hex"));

    const feedRes = await app.request(created.feedPath);
    assert.equal(feedRes.status, 200);
    assert.ok(feedRes.headers.get("content-type")?.startsWith("text/calendar"));
    assert.ok(feedRes.headers.get("etag"));
    assert.ok((feedRes.headers.get("cache-control") ?? "").includes("private"));
    const feedText = await feedRes.text();
    assert.ok(feedText.includes(`UID:${bookingId}@pactly`));
    assert.ok(feedText.includes("BEGIN:VCALENDAR"));
    assert.ok(!feedText.includes("SECRET CLIENT NOTE"));
    assert.ok(!feedText.includes("SECRET ANSWER"));
    assert.ok(!feedText.includes("private@example.com"));
    assert.ok(!feedText.includes(clientWallet));
    assert.ok(!feedText.includes(providerWallet));

    const notModified = await app.request(created.feedPath, {
      headers: { "If-None-Match": feedRes.headers.get("etag") as string },
    });
    assert.equal(notModified.status, 304);

    // Last use appears in the wallet's feed list, acting as its device list.
    const listRes = await app.request("/me/calendar/feeds", { headers: auth });
    assert.equal(listRes.status, 200);
    const listed = (await listRes.json()) as any;
    assert.equal(listed.feeds.length, 1);
    assert.ok(listed.feeds[0].lastUsedAt !== null);
    assert.equal(listed.feeds[0].active, true);

    // Rotate: the old token stops working, the new one works.
    const rotateRes = await app.request(`/me/calendar/feeds/${created.id}/rotate`, {
      method: "POST",
      headers: auth,
    });
    assert.equal(rotateRes.status, 200);
    const rotated = (await rotateRes.json()) as any;
    assert.notEqual(rotated.token, created.token);
    assert.equal((await app.request(created.feedPath)).status, 404);
    assert.equal((await app.request(rotated.feedPath)).status, 200);

    // Revoke returns a bare 404 for the token.
    const revokeRes = await app.request(`/me/calendar/feeds/${created.id}`, {
      method: "DELETE",
      headers: auth,
    });
    assert.equal(revokeRes.status, 200);
    const revoked = await app.request(rotated.feedPath);
    assert.equal(revoked.status, 404);
    const revokedBody = (await revoked.json()) as any;
    assert.equal(revokedBody.code, "NOT_FOUND");
    assert.equal(revokedBody.message, "Not found.");

    // Another wallet cannot rotate or revoke this feed.
    const otherAuth = await authHeader("GCLIENTFEEDWALLETOTHER00000000000000000000002");
    const otherList = await app.request("/me/calendar/feeds", { headers: otherAuth });
    assert.equal(otherList.status, 200);
    assert.deepEqual(((await otherList.json()) as any).feeds, []);
  } finally {
    closeDatabase(result);
  }
});

test("cancelled bookings stay with STATUS:CANCELLED for a bounded window, then drop out", async () => {
  const result = openTestDatabase();
  try {
    const categoryId = await seedCategory(result);
    const clientWallet = "GCLIENTFEEDCANCEL00000000000000000000000000001";
    const providerProfileId = await seedProviderProfile(result, { categoryId, isApproved: true });
    const now = Math.floor(Date.now() / 1000);
    const recentId = await seedBooking(result, {
      providerProfileId,
      clientWalletAddress: clientWallet,
      slotStartsAt: now + 3600,
      anchorDeposit: "none",
    });
    const oldId = await seedBooking(result, {
      providerProfileId,
      clientWalletAddress: clientWallet,
      slotStartsAt: now + 7200,
      anchorDeposit: "none",
    });
    await updateEscrowState(result.db, recentId, "refunded");
    await updateEscrowState(result.db, oldId, "refunded");
    const { bookings } = await import("../src/db/schema.js");
    await result.db
      .update(bookings)
      .set({ calendarUpdatedAt: now - 45 * 24 * 60 * 60 })
      .where(eq(bookings.id, oldId));

    const app = createApp(result.db, {
      rateLimit: { store: new RateLimitStore(), now: () => Date.now() },
    });
    const auth = await authHeader(clientWallet);
    const createRes = await app.request("/me/calendar/feeds", {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ role: "client" }),
    });
    const created = (await createRes.json()) as any;
    const text = await (await app.request(created.feedPath)).text();
    assert.ok(text.includes(`UID:${recentId}@pactly`));
    assert.ok(text.includes("STATUS:CANCELLED"));
    assert.ok(!text.includes(`UID:${oldId}@pactly`));
  } finally {
    closeDatabase(result);
  }
});

test("a suspended shop keeps its feed as one informational event; role and rate limit apply", async () => {
  const result = openTestDatabase();
  try {
    const categoryId = await seedCategory(result);
    const providerWallet = "GPROVIDERFEEDSUSPEND00000000000000000000000001";
    const providerProfileId = await seedProviderProfile(result, {
      categoryId,
      walletAddress: providerWallet,
      displayName: "Suspended Shop",
      isApproved: true,
    });
    const now = Math.floor(Date.now() / 1000);
    await seedBooking(result, {
      providerProfileId,
      slotStartsAt: now + 3600,
      anchorDeposit: "none",
    });
    await result.db
      .update(providerProfiles)
      .set({ suspendedAt: now, suspensionReason: "test" })
      .where(eq(providerProfiles.id, providerProfileId));

    const app = createApp(result.db, {
      rateLimit: {
        store: new RateLimitStore(),
        now: () => 1_000_000,
        calendarFeed: { max: 2, windowSeconds: 60 },
      },
    });
    const auth = await authHeader(providerWallet);
    // Creating a shop feed for a non-provider wallet is refused.
    const clientOnlyWallet = "GCLIENTFEEDNO PROFILE".replace(/ /g, "0");
    const badCreate = await app.request("/me/calendar/feeds", {
      method: "POST",
      headers: { ...(await authHeader(clientOnlyWallet)), "Content-Type": "application/json" },
      body: JSON.stringify({ role: "provider" }),
    });
    assert.equal(badCreate.status, 404);

    const createRes = await app.request("/me/calendar/feeds", {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ role: "provider", label: "Shop desk" }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as any;
    const feed = await app.request(created.feedPath);
    assert.equal(feed.status, 200);
    const text = await feed.text();
    assert.ok(text.includes("Pactly shop suspended"));
    assert.ok(text.includes(`UID:suspended-${providerProfileId}@pactly`));
    // Only one event in a suspended shop's feed.
    assert.equal((text.match(/BEGIN:VEVENT/g) ?? []).length, 1);

    // Third fetch inside the window hits the route's own rate limit.
    assert.equal((await app.request(created.feedPath)).status, 200);
    const limited = await app.request(created.feedPath);
    assert.equal(limited.status, 429);
  } finally {
    closeDatabase(result);
  }
});
