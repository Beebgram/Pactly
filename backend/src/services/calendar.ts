/**
 * Issue #352: the single place calendar (ICS) text is produced.
 *
 * A calendar entry is built from a booking row and its shop profile, emits
 * RFC 5545-compliant CRLF text, escapes text values, folds every content line
 * at 75 octets on UTF-8 character boundaries, and uses the booking's own
 * revision counter as SEQUENCE so a re-downloaded file after a reschedule or
 * cancellation updates the same event (same UID) instead of duplicating it.
 *
 * Times stay in UTC (`...Z`); the shop's timezone is added only as a display
 * hint in the description, never as a floating time.
 */
import { config } from "../config.js";
import type { BookingRow } from "../db/bookings.js";
import type { ProviderProfileRow } from "../db/providerProfiles.js";

export const ICS_CRLF = "\r\n";
const MAX_LINE_OCTETS = 75;

export type CalendarRole = "client" | "provider";

/** Escapes a text value for an ICS property (RFC 5545 §3.3.11). */
export function escapeIcsText(text: string): string {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/\r\n|\r|\n/g, "\\n")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,");
}

/** UTC `YYYYMMDDTHHMMSSZ` value for an epoch-seconds instant. */
export function formatIcsTime(epochSeconds: number): string {
  const d = new Date(epochSeconds * 1000);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
}

/**
 * Folds one content line at 75 octets (excluding CRLF). Continuation lines
 * begin with a single space, which counts toward their own 75-octet budget.
 * Splitting walks Unicode code points so a multi-byte character is never cut
 * in half.
 */
export function foldIcsLine(line: string): string {
  if (Buffer.byteLength(line, "utf8") <= MAX_LINE_OCTETS) {
    return line;
  }
  const parts: string[] = [];
  let current = "";
  let currentOctets = 0;
  let limit = MAX_LINE_OCTETS;
  for (const char of line) {
    const charOctets = Buffer.byteLength(char, "utf8");
    if (currentOctets + charOctets > limit && current.length > 0) {
      parts.push(current);
      current = "";
      currentOctets = 0;
      limit = MAX_LINE_OCTETS - 1; // continuation lines start with a space
    }
    current += char;
    currentOctets += charOctets;
  }
  if (current.length > 0) {
    parts.push(current);
  }
  return parts.map((part, index) => (index === 0 ? part : ` ${part}`)).join(ICS_CRLF);
}

/** Joins content lines with CRLF, folding each line per RFC 5545. */
export function serializeIcsLines(lines: string[]): string {
  return lines.map(foldIcsLine).join(ICS_CRLF) + ICS_CRLF;
}

/** A short wallet label safe to show in the shop's copy: never the full address. */
export function shortWalletLabel(walletAddress: string): string {
  const trimmed = walletAddress.trim();
  if (trimmed.length <= 8) {
    return "client";
  }
  return `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}`;
}

/** Whether the booking's appointment has been called off. */
export function isCalendarCancelled(booking: Pick<BookingRow, "escrowState" | "declinedAt" | "holdReleasedAt" | "holdReleaseReason">): boolean {
  return (
    booking.escrowState === "refunded" ||
    booking.declinedAt !== null ||
    booking.holdReleasedAt !== null ||
    booking.holdReleaseReason !== null
  );
}

/** Names the escrow path the booking actually uses. */
export function describeEscrowPath(booking: Pick<BookingRow, "escrowContractId" | "escrowState">): string {
  if (booking.escrowContractId && config.escrowContractId && booking.escrowContractId === config.escrowContractId) {
    return "Deposit held in escrow by the Pactly escrow contract.";
  }
  if (booking.escrowContractId) {
    return "Deposit held in escrow by Trustless Work.";
  }
  if (booking.escrowState) {
    return "Deposit held in escrow by the Pactly escrow contract.";
  }
  return "No deposit has been locked in escrow yet.";
}

export interface BookingCalendarInput {
  booking: BookingRow;
  /** The booking's shop profile, when it can be read; its absence simply
   * omits the shop name, location and reminder alarm. */
  profile?: Pick<ProviderProfileRow, "displayName" | "id" | "location" | "sessionFormat" | "sessionLengthMinutes" | "reminderTiming" | "timezone"> | null;
  startsAt: number;
  role: CalendarRole;
  /** Server clock at render time (UTC epoch seconds). */
  now?: number;
}

/** Builds a single VEVENT block (method, alarm included) from a booking. */
export function buildBookingCalendarEvent(input: BookingCalendarInput): string[] {
  const { booking, profile, startsAt, role } = input;
  const now = input.now ?? Math.floor(Date.now() / 1000);
  const cancelled = isCalendarCancelled(booking);
  const durationMinutes = profile?.sessionLengthMinutes ?? 60;
  const endsAt = startsAt + durationMinutes * 60;
  const shopName = profile?.displayName || profile?.id || booking.providerProfileId;
  const summary =
    role === "provider"
      ? `Pactly appointment — client ${shortWalletLabel(booking.clientWalletAddress)}`
      : `Pactly appointment — ${shopName}`;
  const descriptionParts = [`Pactly booking ${booking.id}.`];
  if (role === "provider") {
    descriptionParts.push(`Client: ${shortWalletLabel(booking.clientWalletAddress)}.`);
  } else {
    descriptionParts.push(`Shop: ${shopName}.`);
  }
  descriptionParts.push(describeEscrowPath(booking));
  if (profile?.timezone) {
    descriptionParts.push(`Shop time zone: ${profile.timezone}.`);
  }
  const location =
    profile && profile.sessionFormat === "in_person" && profile.location.trim() !== ""
      ? profile.location.trim()
      : undefined;
  const sequence = Math.max(0, Number(booking.calendarRevision) || 0);
  const dtstamp = booking.calendarUpdatedAt ?? booking.createdAt ?? now;
  const lines: string[] = [
    "BEGIN:VEVENT",
    `UID:${booking.id}@pactly`,
    `DTSTAMP:${formatIcsTime(dtstamp)}`,
    `DTSTART:${formatIcsTime(startsAt)}`,
    `DTEND:${formatIcsTime(endsAt)}`,
    `SEQUENCE:${sequence}`,
    `STATUS:${cancelled ? "CANCELLED" : "CONFIRMED"}`,
    `SUMMARY:${escapeIcsText(summary)}`,
    `DESCRIPTION:${escapeIcsText(descriptionParts.join(" "))}`,
  ];
  if (location) {
    lines.push(`LOCATION:${escapeIcsText(location)}`);
  }
  lines.push(`URL:https://${config.pactlyHomeDomain}/book/${booking.providerProfileId}?slot=${startsAt}`);
  if (!cancelled && profile?.reminderTiming) {
    // "day-before" reminds a day ahead; "same-morning" reminds a few hours ahead.
    const trigger = profile.reminderTiming === "same-morning" ? "-PT3H" : "-P1D";
    lines.push(
      "BEGIN:VALARM",
      "ACTION:DISPLAY",
      `DESCRIPTION:${escapeIcsText(`Reminder: ${summary}`)}`,
      `TRIGGER:${trigger}`,
      "END:VALARM",
    );
  }
  lines.push("END:VEVENT");
  return lines;
}

/** Builds a complete VCALENDAR file for one booking. */
export function buildBookingCalendarFile(input: BookingCalendarInput): string {
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Pactly//Booking//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    ...buildBookingCalendarEvent(input),
    "END:VCALENDAR",
  ];
  return serializeIcsLines(lines);
}

/** Builds a subscription feed VCALENDAR from several bookings. Each event is
 * already shaped by {@link buildBookingCalendarEvent}, so single-file and
 * feed output can never drift apart. */
export function buildCalendarFeed(events: string[][], calendarName: string): string {
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Pactly//Calendar Feed//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${escapeIcsText(calendarName)}`,
    ...events.flat(),
    "END:VCALENDAR",
  ];
  return serializeIcsLines(lines);
}
