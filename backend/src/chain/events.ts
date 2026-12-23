/**
 * Reads and decodes the escrow contract's money events off the Soroban RPC
 * `getEvents` method. This is the only module that knows the wire shape
 * `contracts/escrow/src/events.rs` promises. Event schema version 2 (issue
 * #351): `locked`, `released`, `refunded` and `cancelled` carry the amount
 * alone, while `forfeited` carries a map with `client_amount` and
 * `provider_amount`. Older `forfeited` events carry the amount alone and are
 * still decoded, for events already on chain before the upgrade.
 * `event-worker.ts` never touches an `ScVal`.
 */
import { rpc, scValToNative } from "@stellar/stellar-sdk";

import { config } from "../config.js";
import { ChainConfigError } from "./errors.js";

/** The five, and only five, names the contract ever emits. */
export const EVENT_NAMES = ["locked", "released", "refunded", "cancelled", "forfeited"] as const;
export type EventName = (typeof EVENT_NAMES)[number];

function isEventName(value: unknown): value is EventName {
  return typeof value === "string" && (EVENT_NAMES as readonly string[]).includes(value);
}

/** One decoded contract event, already stripped of `ScVal` -- `bookingId`
 * as the 32-hex-character shape `db/schema.ts` stores, `amount` as an
 * integer string (AD-7), never a `number` or a float. */
export interface ChainEvent {
  /** The RPC event's own id -- opaque, kept for traceability only; the
   * dedupe key is `(bookingId, eventType)`, not this. */
  id: string;
  ledger: number;
  bookingId: string;
  eventType: EventName;
  /** The total deposit moved by this event. For a `forfeited` split this is
   * `clientAmount + providerAmount`, so every existing consumer keeps one
   * total to store. */
  amount: string;
  /** Issue #351: set on a version-2 `forfeited` event, the two sides of the
   * settlement, each an integer string. Absent on every other event and on a
   * version-1 `forfeited` event. */
  clientAmount?: string;
  providerAmount?: string;
}

export interface FetchEventsResult {
  events: ChainEvent[];
  /** Always present, even for an empty batch -- `getEvents` advances the
   * retention window's cursor regardless of whether anything matched. */
  cursor: string;
}

/** The event worker's one seam onto the network: given the last processed
 * cursor (`undefined` on a first run), returns the next batch and the
 * cursor to resume from. Defaults to the real RPC call. */
export type FetchEvents = (cursor: string | undefined) => Promise<FetchEventsResult>;

/** Exported so `decodeEvent` -- the only code that turns a raw RPC event
 * into the `ChainEvent` the worker consumes -- can be unit-tested on its
 * own, with hand-built `ScVal`s, never a real RPC round trip. */
export function decodeEvent(raw: rpc.Api.EventResponse): ChainEvent | undefined {
  const name = scValToNative(raw.topic[0] as NonNullable<(typeof raw.topic)[0]>);
  if (!isEventName(name)) {
    // Defensive only: the contract's own `events.rs` promises exactly
    // these five topic names, but a consumer should never crash on a
    // topic it does not recognize.
    return undefined;
  }
  const bookingIdBytes = scValToNative(raw.topic[1] as NonNullable<(typeof raw.topic)[1]>) as Uint8Array;
  const nativeValue = scValToNative(raw.value) as unknown;
  const bookingId = Buffer.from(bookingIdBytes).toString("hex");

  // Issue #351: a version-2 `forfeited` event carries both amounts as a map.
  if (name === "forfeited") {
    const split = readForfeitedSplit(nativeValue);
    if (split) {
      return {
        id: raw.id,
        ledger: raw.ledger,
        bookingId,
        eventType: name,
        amount: (split.clientAmount + split.providerAmount).toString(),
        clientAmount: split.clientAmount.toString(),
        providerAmount: split.providerAmount.toString(),
      };
    }
  }

  if (typeof nativeValue !== "bigint") {
    return undefined;
  }
  return {
    id: raw.id,
    ledger: raw.ledger,
    bookingId,
    eventType: name,
    amount: nativeValue.toString(),
  };
}

/** Reads `{ client_amount, provider_amount }` out of a decoded map, whether
 * `scValToNative` handed back a plain object or a `Map`. Returns `undefined`
 * for a version-1 event, whose value is the amount alone. */
function readForfeitedSplit(value: unknown): { clientAmount: bigint; providerAmount: bigint } | undefined {
  let client: unknown;
  let provider: unknown;
  if (value instanceof Map) {
    client = value.get("client_amount");
    provider = value.get("provider_amount");
  } else if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    client = record.client_amount;
    provider = record.provider_amount;
  } else {
    return undefined;
  }
  if (typeof client !== "bigint" || typeof provider !== "bigint") {
    return undefined;
  }
  return { clientAmount: client, providerAmount: provider };
}

/**
 * The real implementation: pages `getEvents` for `contractId`'s events,
 * starting from `cursor` when given, or `startLedger` on a first run.
 *
 * `startLedger` has no configured source yet -- the contract is not
 * deployed, so no deployment ledger exists to seed it with. A later story
 * (once `ESCROW_CONTRACT_ID` is real) supplies the ledger the contract was
 * deployed at; until then this exists so the shape is right; it is never
 * called by anything in this story's own tests.
 */
export function defaultFetchEvents(
  server: rpc.Server,
  contractId: string,
  startLedger = 0,
  limit = 100,
): FetchEvents {
  return async (cursor) => {
    const request: rpc.Api.GetEventsRequest = cursor
      ? { filters: [{ type: "contract", contractIds: [contractId] }], cursor, limit }
      : { filters: [{ type: "contract", contractIds: [contractId] }], startLedger, limit };
    const response = await server.getEvents(request);
    const events: ChainEvent[] = [];
    for (const raw of response.events) {
      const decoded = decodeEvent(raw);
      if (decoded) events.push(decoded);
    }
    return { events, cursor: response.cursor };
  };
}

/** `fetchEvents` bound to `config`'s RPC url and contract id -- what the
 * real process wires the event worker to. Never constructed by a test. */
export function realFetchEvents(): FetchEvents {
  if (!config.escrowContractId) {
    // Refuse before constructing the RPC server -- that itself makes no
    // network call, but should not be reached either, for the same reason
    // `chain/client.ts`'s `invoke` refuses before its own network stages:
    // name the setup step instead of failing deeper in, against a
    // contract id that was never configured.
    throw new ChainConfigError(
      "ESCROW_CONTRACT_ID is empty. Deploy the escrow contract and set ESCROW_CONTRACT_ID " +
        "before starting the event worker (see `npm run setup:testnet`).",
    );
  }
  const server = new rpc.Server(config.sorobanRpcUrl);
  return defaultFetchEvents(server, config.escrowContractId);
}
