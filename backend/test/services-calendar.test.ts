/**
 * Issue #352: calendar module - RFC 5545 escaping/folding, SEQUENCE after
 * reschedules, STATUS:CANCELLED, LOCATION, reminder alarm and role copies.
 */
import "./testConfigEnv.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";

import { createApp } from "../src/app.js";
import { issuePactlyJwt } from "../src/auth/challenge.js";
import { getBookingById, rescheduleBookingSlot, updateEscrowState } from "../src/db/bookings.js";
import { availabilitySlots, bookings, providerProfiles } from "../src/db/schema.js";
import {
  buildBookingCalendarFile,
  escapeIcsText,
  foldIcsLine,
  formatIcsTime,
  shortWalletLabel,
} from "../src/services/calendar.js";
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

test("escapeIcsText escapes backslash, semicolon, comma and newlines", () => {
  assert.equal(escapeIcsText("a\\b;c,d\ne"), "a\\\\b\\;c\\,d\\ne");
});

test("foldIcsLine folds long lines at 75 octets on UTF-8 boundaries", () => {
  const line = `DESCRIPTION:${"İstanbul şehri ".repeat(12)}`;
  const folded = foldIcsLine(line);
  for (const part of folded.split("\r\n")) {
    assert.ok(Buffer.byteLength(part, "utf8") <= 75, `line exceeds 75 octets: ${part}`);
  }
  // Unfolding must restore the exact original text, with no replaced chars.
  const unfolded = folded.replace(/\r\n /g, "");
  assert.equal(unfolded, line);
  assert.ok(!unfolded.includes("\uFFFD"));
});

test("buildBookingCalendarFile includes SEQUENCE, CANCELLED status, LOCATION and alarm", async () => {
  const result = openTestDatabase();
  try {
    const categoryId = await seedCategory(result);
    const providerProfileId = await seedProviderProfile(result, {
      categoryId,
      displayName: "Klinik, İstanbul; Şube",
      location: "Kadıköy, İstanbul",
      sessionFormat: "in_person",
      sessionLengthMinutes: 60,
      isApproved: true,
    });
    await result.db
      .update(providerProfiles)
      .set({ reminderTiming: "same-morning" })
      .where(eq(providerProfiles.id, providerProfileId));
    const startsAt = 1_800_000_000;
    const bookingId = await seedBooking(result, {
      providerProfileId,
      slotStartsAt: startsAt,
      clientWalletAddress: "GCLIENTCALENDARWALLET000000000000000000000001",
      cancelDeadline: startsAt - 3600,
      anchorDeposit: "none",
    });
    await updateEscrowState(result.db, bookingId, "locked");
    const booking = await getBookingById(result.db, bookingId);
    const profile = (await result.db.select().from(providerProfiles).where(eq(providerProfiles.id, providerProfileId)))[0]!;

    const clientIcs = buildBookingCalendarFile({ booking: booking!, profile, startsAt, role: "client" });
    assert.ok(clientIcs.includes("\r\n"));
    assert.ok(!/(^|[^\r])\n/.test(clientIcs), "every line must end with CRLF");
    assert.ok(clientIcs.includes("SEQUENCE:1")); // locked event bumped revision once
    assert.ok(clientIcs.includes("STATUS:CONFIRMED"));
    assert.ok(clientIcs.includes(`LOCATION:${escapeIcsText("Kadıköy, İstanbul")}`));
    assert.ok(clientIcs.includes("BEGIN:VALARM"));
    assert.ok(clientIcs.includes("TRIGGER:-PT3H"));
    assert.ok(clientIcs.includes(escapeIcsText("Klinik, İstanbul; Şube")));

    const providerIcs = buildBookingCalendarFile({ booking: booking!, profile, startsAt, role: "provider" });
    assert.ok(providerIcs.includes(escapeIcsText(shortWalletLabel(booking!.clientWalletAddress))));
    assert.ok(!providerIcs.includes("GCLIENTCALENDARWALLET000000000000000000000001"));
    assert.ok(!providerIcs.includes("Trustless Work") || providerIcs.includes("Deposit held in escrow"));

    // Cancelled booking keeps the same UID and becomes STATUS:CANCELLED.
    await updateEscrowState(result.db, bookingId, "refunded");
    const cancelled = (await getBookingById(result.db, bookingId))!;
    const cancelledIcs = buildBookingCalendarFile({ booking: cancelled, profile, startsAt, role: "client" });
    assert.ok(cancelledIcs.includes(`UID:${bookingId}@pactly`));
    assert.ok(cancelledIcs.includes("STATUS:CANCELLED"));
    assert.ok(!cancelledIcs.includes("BEGIN:VALARM"));
    assert.ok(cancelledIcs.includes(`SEQUENCE:${cancelled.calendarRevision}`));
    assert.ok(cancelled.calendarRevision > booking!.calendarRevision);
  } finally {
    closeDatabase(result);
  }
});

test("calendarRevision increments on every reschedule and becomes SEQUENCE", async () => {
  const result = openTestDatabase();
  try {
    const bookingId = await seedBooking(result, { slotStartsAt: 1_800_000_000, anchorDeposit: "none" });
    const booking = (await getBookingById(result.db, bookingId))!;
    const firstSlotId = booking.slotId!;
    const second = "slot-cal-2";
    const third = "slot-cal-3";
    const now = Math.floor(Date.now() / 1000);
    // Use fresh future slots under the same provider.
    for (const [id, offset] of [[second, 7200], [third, 10800]] as const) {
      await result.db.insert(availabilitySlots).values({
        id,
        providerProfileId: booking.providerProfileId,
        startsAt: now + offset,
        createdAt: now,
      });
    }
    // seedBooking leaves escrowState null; set locked so reschedule is allowed.
    await updateEscrowState(result.db, bookingId, "locked");
    assert.ok(await rescheduleBookingSlot(result.db, bookingId, firstSlotId, second, now + 7000, now));
    assert.ok(await rescheduleBookingSlot(result.db, bookingId, second, third, now + 10000, now + 1));
    const moved = (await getBookingById(result.db, bookingId))!;
    assert.equal(moved.calendarRevision, 3); // locked + two reschedules
    assert.equal(moved.slotId, third);

    const profile = (await result.db
      .select()
      .from(providerProfiles)
      .where(eq(providerProfiles.id, booking.providerProfileId)))[0]!;
    const ics = buildBookingCalendarFile({ booking: moved, profile, startsAt: now + 10800, role: "client" });
    assert.ok(ics.includes("SEQUENCE:3"));
    assert.ok(ics.includes(`DTSTAMP:${formatIcsTime(moved.calendarUpdatedAt!)}`));
  } finally {
    closeDatabase(result);
  }
});

test("GET /bookings/:id/ics serves a cancelled booking and the provider copy hides the wallet", async () => {
  const result = openTestDatabase();
  try {
    const categoryId = await seedCategory(result);
    const providerWallet = "GPROVIDERCALENDARWALLET0000000000000000000001";
    const clientWallet = "GCLIENTCALENDARWALLET000000000000000000000042";
    const providerProfileId = await seedProviderProfile(result, {
      categoryId,
      walletAddress: providerWallet,
      displayName: "Calm Clinic",
      location: "Ankara",
      sessionFormat: "in_person",
      isApproved: true,
    });
    const startsAt = Math.floor(Date.now() / 1000) + 7200;
    const bookingId = await seedBooking(result, {
      providerProfileId,
      clientWalletAddress: clientWallet,
      slotStartsAt: startsAt,
      anchorDeposit: "none",
    });
    await updateEscrowState(result.db, bookingId, "refunded");

    const app = createApp(result.db);
    const clientRes = await app.request(`/bookings/${bookingId}/ics`, {
      headers: await authHeader(clientWallet),
    });
    assert.equal(clientRes.status, 200);
    const clientText = await clientRes.text();
    assert.ok(clientText.includes("STATUS:CANCELLED"));
    assert.ok(clientText.includes("UID:"));

    const providerRes = await app.request(`/bookings/${bookingId}/ics`, {
      headers: await authHeader(providerWallet),
    });
    assert.equal(providerRes.status, 200);
    const providerText = await providerRes.text();
    assert.ok(providerText.includes(shortWalletLabel(clientWallet)));
    assert.ok(!providerText.includes(clientWallet));
  } finally {
    closeDatabase(result);
  }
});
