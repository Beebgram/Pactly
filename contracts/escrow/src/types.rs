//! On-chain data model for the escrow contract.
//!
//! Story 1.2 defines these shapes once; Stories 1.3 to 1.5 import them and must
//! not redefine any field, unit or variant.
//!
//! Issue #351: `Booking` gained `late_refund_share_bps`. The version-1 layout
//! stays here as [`BookingV1`] and is still decoded from its old storage key
//! (see `storage.rs`), so a booking written before this change reads back with
//! a share of zero and behaves exactly as it did before.

use soroban_sdk::{contracttype, Address, BytesN};

/// The greatest share a booking may carry: 10000 basis points is 100 percent.
pub const MAX_REFUND_SHARE_BPS: u32 = 10_000;

/// Where a booking's deposit stands.
///
/// `Locked` is the only state a booking is created in. `Released` and
/// `Refunded` are terminal: once a booking reaches either one, no further
/// transition is legal.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum BookingState {
    /// The deposit is held by the contract.
    Locked = 0,
    /// The deposit was transferred to the professional.
    Released = 1,
    /// The deposit was returned to the client.
    Refunded = 2,
}

/// A single escrowed booking.
///
/// Field order and units are fixed by the epic context:
/// - `amount` is in the asset's smallest unit (7 decimals for USDC); nothing in
///   this layer formats or converts currency.
/// - `cancel_deadline` is UTC epoch seconds, the same unit as the ledger
///   timestamp it is compared against.
/// - The booking id is supplied by the caller as `BytesN<16>` (an off-chain
///   ULID) and is the storage key, so it is not repeated inside the record.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Booking {
    /// Receives the deposit when the booking is released or the client is a no-show.
    pub professional: Address,
    /// Paid the deposit; receives it back on an on-time cancellation.
    pub client: Address,
    /// Address of the token contract the deposit is denominated in.
    pub token: Address,
    /// Deposit amount in the token's smallest unit.
    pub amount: i128,
    /// UTC epoch seconds; before it the client may cancel for a refund.
    pub cancel_deadline: u64,
    /// Current state of the deposit.
    pub state: BookingState,
    /// Issue #351: share of the deposit, in basis points (0 to 10000), that
    /// returns to the client when they cancel after `cancel_deadline`. Zero
    /// means the whole deposit is forfeited to the professional (the old
    /// behaviour); 10000 means the whole deposit returns to the client.
    pub late_refund_share_bps: u32,
}

/// The version-1 stored layout, kept only so records written before issue #351
/// still decode. A record read from this shape is treated as carrying a late
/// refund share of zero, the old "all or nothing" rule.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BookingV1 {
    pub professional: Address,
    pub client: Address,
    pub token: Address,
    pub amount: i128,
    pub cancel_deadline: u64,
    pub state: BookingState,
}

impl From<BookingV1> for Booking {
    fn from(old: BookingV1) -> Self {
        Booking {
            professional: old.professional,
            client: old.client,
            token: old.token,
            amount: old.amount,
            cancel_deadline: old.cancel_deadline,
            state: old.state,
            late_refund_share_bps: 0,
        }
    }
}

/// The id a booking is stored under: a 16-byte off-chain ULID.
pub type BookingId = BytesN<16>;
