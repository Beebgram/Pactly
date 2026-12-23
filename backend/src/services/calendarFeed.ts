/**
 * Issue #353: private calendar subscription feeds. A feed is a read-only
 * VCALENDAR of one wallet's bookings (client or shop role) within a bounded
 * window, built by the shared calendar module (`services/calendar.ts`).
 *
 * Window: 30 days back through 180 days ahead. Cancelled bookings stay in
 * the feed with `STATUS:CANCELLED` for 30 days after their last change, then
 * drop out. A feed is capped at 500 events (the soonest within the window).
 * A suspended shop keeps its feed but sees one informational event.
 */
import { createHash } from "node:crypto";
import type { Db } from "../db/client.js";
import { listBookingRowsForClient, listBookingRowsForProvider } from "../db/bookings.js";
import {
  createCalendarFeedToken,
  findActiveCalendarFeedToken,
  listCalendarFeedTokensForWallet,
  revokeCalendarFeedToken,
  rotateCalendarFeedToken,
  touchCalendarFeedToken,
  type CalendarFeedRole,
  type CalendarFeedTokenRow,
} from "../db/calendarFeeds.js";
import { getProviderProfileByWallet, getProviderProfileById } from "../db/providerProfiles.js";
import {
  buildBookingCalendarEvent,
  buildCalendarFeed,
  escapeIcsText,
  formatIcsTime,
  isCalendarCancelled,
  serializeIcsLines,
} from "./calendar.js";

export const FEED_WINDOW_BACK_SECONDS = 30 * 24 * 60 * 60;
export const FEED_WINDOW_AHEAD_SECONDS = 180 * 24 * 60 * 60;
export const CANCELLED_FEED_RETENTION_SECONDS = 30 * 24 * 60 * 60;
export const MAX_FEED_EVENTS = 500;

/** A missing, malformed or revoked feed token: always a bare 404. */
export class CalendarFeedNotFoundError extends Error {
  constructor() {
    super("Not found.");
    this.name = "CalendarFeedNotFoundError";
  }
}

export interface CalendarFeedTokenView {
  id: string;
  role: CalendarFeedRole;
  label: string | null;
  createdAt: number;
  lastUsedAt: number | null;
  active: boolean;
}

function toTokenView(row: CalendarFeedTokenRow): CalendarFeedTokenView {
  return {
    id: row.id,
    role: row.role,
    label: row.label,
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
    active: row.revokedAt === null,
  };
}

export async function createFeedToken(
  db: Db,
  walletAddress: string,
  role: CalendarFeedRole,
  label: string | null,
  now: number = Math.floor(Date.now() / 1000),
): Promise<{ view: CalendarFeedTokenView; token: string; feedPath: string }> {
  if (role === "provider") {
    const profile = await getProviderProfileByWallet(db, walletAddress);
    if (!profile) {
      throw new Error("NOT_A_PROVIDER");
    }
  }
  const { row, token } = await createCalendarFeedToken(db, { walletAddress, role, label, now });
  return { view: toTokenView(row), token, feedPath: feedPathForToken(token) };
}

export function feedPathForToken(token: string): string {
  return `/calendar/${token}.ics`;
}

export async function listFeedTokens(db: Db, walletAddress: string): Promise<CalendarFeedTokenView[]> {
  const rows = await listCalendarFeedTokensForWallet(db, walletAddress);
  return rows.map(toTokenView);
}

export async function rotateFeedToken(
  db: Db,
  walletAddress: string,
  id: string,
): Promise<{ view: CalendarFeedTokenView; token: string; feedPath: string } | undefined> {
  const rotated = await rotateCalendarFeedToken(db, walletAddress, id);
  if (!rotated) return undefined;
  return {
    view: toTokenView(rotated.row),
    token: rotated.token,
    feedPath: feedPathForToken(rotated.token),
  };
}

export async function revokeFeedToken(
  db: Db,
  walletAddress: string,
  id: string,
  now: number = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  return revokeCalendarFeedToken(db, walletAddress, id, now);
}

export interface RenderFeedResult {
  body: string;
  etag: string;
  tokenId: string;
  role: CalendarFeedRole;
}

/** Builds the feed body for a raw token, or throws {@link CalendarFeedNotFoundError}. */
export async function renderCalendarFeed(
  db: Db,
  rawToken: string,
  now: number = Math.floor(Date.now() / 1000),
): Promise<RenderFeedResult> {
  const token = await findActiveCalendarFeedToken(db, rawToken);
  if (!token) {
    throw new CalendarFeedNotFoundError();
  }

  let events: string[][] = [];
  let calendarName = "Pactly bookings";

  if (token.role === "provider") {
    const profile = await getProviderProfileByWallet(db, token.walletAddress);
    if (profile) {
      calendarName = `Pactly shop — ${profile.displayName || profile.id}`;
      if (profile.suspendedAt !== null) {
        events = [suspendedShopEvent(profile.id, now)];
      } else {
        const rows = await listBookingRowsForProvider(db, profile.id);
        events = await buildEventsForRows(db, rows, "provider", now);
      }
    }
  } else {
    const rows = await listBookingRowsForClient(db, token.walletAddress);
    events = await buildEventsForRows(db, rows, "client", now);
  }

  const body = buildCalendarFeed(events, calendarName);
  const etag = `"${createHash("sha256").update(body, "utf8").digest("hex")}"`;
  await touchCalendarFeedToken(db, token.id, now);
  return { body, etag, tokenId: token.id, role: token.role };
}

/** A single informational event shown instead of bookings while a shop is
 * suspended. Its start is the current time rounded down to the hour. */
export function suspendedShopEvent(providerProfileId: string, now: number): string[] {
  const startsAt = Math.floor(now / 3600) * 3600;
  return [
    "BEGIN:VEVENT",
    `UID:suspended-${providerProfileId}@pactly`,
    `DTSTAMP:${formatIcsTime(now)}`,
    `DTSTART:${formatIcsTime(startsAt)}`,
    `DTEND:${formatIcsTime(startsAt + 3600)}`,
    "SEQUENCE:0",
    "STATUS:CONFIRMED",
    `SUMMARY:${escapeIcsText("Pactly shop suspended")}`,
    `DESCRIPTION:${escapeIcsText("Your shop is suspended, so bookings are hidden from this calendar feed until it is reactivated.")}`,
    "END:VEVENT",
  ];
}

async function buildEventsForRows(
  db: Db,
  rows: Array<{ booking: import("../db/bookings.js").BookingRow; slotStartsAt: number | null }>,
  role: CalendarFeedRole,
  now: number,
): Promise<string[][]> {
  const earliest = now - FEED_WINDOW_BACK_SECONDS;
  const latest = now + FEED_WINDOW_AHEAD_SECONDS;
  const candidates = rows
    .filter((row) => row.slotStartsAt !== null)
    .filter((row) => {
      const startsAt = row.slotStartsAt as number;
      if (startsAt < earliest || startsAt > latest) return false;
      if (isCalendarCancelled(row.booking)) {
        // Cancelled bookings stay only for a bounded period after their last change.
        const changedAt = row.booking.calendarUpdatedAt ?? row.booking.createdAt;
        return changedAt >= now - CANCELLED_FEED_RETENTION_SECONDS;
      }
      return true;
    })
    .sort((a, b) => (a.slotStartsAt as number) - (b.slotStartsAt as number))
    .slice(0, MAX_FEED_EVENTS);

  const profileCache = new Map<string, Awaited<ReturnType<typeof getProviderProfileById>>>();
  const events: string[][] = [];
  for (const row of candidates) {
    let profile = profileCache.get(row.booking.providerProfileId);
    if (!profileCache.has(row.booking.providerProfileId)) {
      profile = await getProviderProfileById(db, row.booking.providerProfileId);
      profileCache.set(row.booking.providerProfileId, profile);
    }
    events.push(
      buildBookingCalendarEvent({
        booking: row.booking,
        profile: profile ?? null,
        startsAt: row.slotStartsAt as number,
        role,
        now,
      }),
    );
  }
  return events;
}
