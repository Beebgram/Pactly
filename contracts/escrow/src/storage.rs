//! The single place the escrow contract touches storage.
//!
//! Every read and write goes through a helper here, so the storage keys, the
//! persistent/instance choice and the TTL policy are decided once instead of at
//! each call site in Stories 1.3 to 1.5.
//!
//! TTL policy: only the write helpers bump. Reads stay read-only so a view call
//! never has to write to the ledger. A booking's entry must outlive its
//! `cancel_deadline` — an archived entry would strand a locked deposit — so
//! `create_booking` (Story 1.3) must reject a `cancel_deadline` further out than
//! [`BUMP_LEDGERS`] worth of time from now.
//!
//! Versioned layout (issue #351): the current [`Booking`] record is written
//! under [`DataKey::BookingV2`]. A record written before that change sits under
//! [`DataKey::Booking`] in the old [`crate::types::BookingV1`] shape and is
//! still read back, with a late refund share of zero. The first write to such a
//! record moves it to `BookingV2` and removes the old entry, so there is never
//! more than one copy of a booking.

use soroban_sdk::{contracttype, Address, Env};

use crate::error::Error;
use crate::types::{Booking, BookingId, BookingV1};

/// The network's target ledger close time, in seconds.
///
/// The single source of the seconds-per-ledger assumption: [`DAY_IN_LEDGERS`]
/// is derived from it below, and `lib.rs` imports it to turn [`BUMP_LEDGERS`]
/// back into a span of wall-clock time. Two copies of this number could drift
/// apart and silently widen the deadline window past the TTL it is bounded by.
pub const LEDGER_CLOSE_SECONDS: u64 = 5;

/// Ledgers closed in roughly one day at the target close time.
const DAY_IN_LEDGERS: u32 = (86_400 / LEDGER_CLOSE_SECONDS) as u32;

/// How far ahead a persistent entry's TTL is pushed when it is written.
///
/// 120 days: long enough that a booking outlives a far-out `cancel_deadline`,
/// and still under the 3_110_400-ledger network maximum.
pub const BUMP_LEDGERS: u32 = 120 * DAY_IN_LEDGERS;

/// Bump only once an entry has less than this much life left, so a hot entry is
/// not re-extended on every single call.
pub const BUMP_THRESHOLD_LEDGERS: u32 = BUMP_LEDGERS - DAY_IN_LEDGERS;

/// Keys of every entry the contract stores.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    /// The contract administrator, first written by `initialize`.
    Admin,
    /// Version-1 booking record, kept only so records written before issue
    /// #351 still decode. No new record is ever written under this key.
    Booking(BookingId),
    /// The address that can accept the next administrator role.
    PendingAdmin,
    /// Current booking record (issue #351: includes `late_refund_share_bps`).
    BookingV2(BookingId),
    /// Whether new deposits are temporarily disabled.
    Paused,
}

/// Whether `initialize` has already run.
pub fn has_admin(env: &Env) -> bool {
    env.storage().persistent().has(&DataKey::Admin)
}

/// Store the administrator. Authorization is checked by the caller.
pub fn set_admin(env: &Env, admin: &Address) {
    let key = DataKey::Admin;
    env.storage().persistent().set(&key, admin);
    bump(env, &key);
}

/// Read the administrator. Does not write, so a view call stays read-only.
///
/// Returns [`Error::NotInitialized`] when `initialize` has not run yet.
pub fn get_admin(env: &Env) -> Result<Address, Error> {
    env.storage()
        .persistent()
        .get(&DataKey::Admin)
        .ok_or(Error::NotInitialized)
}

/// Read a proposed administrator without changing storage.
pub fn get_pending_admin(env: &Env) -> Option<Address> {
    env.storage().persistent().get(&DataKey::PendingAdmin)
}

/// Create or replace the pending proposal.
pub fn set_pending_admin(env: &Env, admin: &Address) {
    let key = DataKey::PendingAdmin;
    env.storage().persistent().set(&key, admin);
    bump(env, &key);
}

/// Clear the pending proposal after acceptance or cancellation.
pub fn clear_pending_admin(env: &Env) {
    env.storage().persistent().remove(&DataKey::PendingAdmin);
}

/// An unset pause flag means the contract accepts new bookings.
pub fn is_paused(env: &Env) -> bool {
    env.storage()
        .persistent()
        .get(&DataKey::Paused)
        .unwrap_or(false)
}

pub fn set_paused(env: &Env, paused: bool) {
    let key = DataKey::Paused;
    env.storage().persistent().set(&key, &paused);
    bump(env, &key);
}

/// Whether a booking is already stored under `booking_id`.

/// Whether a booking is already stored under `booking_id`, in either layout.
pub fn has_booking(env: &Env, booking_id: &BookingId) -> bool {
    env.storage()
        .persistent()
        .has(&DataKey::BookingV2(booking_id.clone()))
        || env
            .storage()
            .persistent()
            .has(&DataKey::Booking(booking_id.clone()))
}

/// Write a booking record in the current layout, creating or replacing it.
/// A legacy version-1 entry for the same id is removed so only one copy exists.
pub fn set_booking(env: &Env, booking_id: &BookingId, booking: &Booking) {
    let legacy_key = DataKey::Booking(booking_id.clone());
    if env.storage().persistent().has(&legacy_key) {
        env.storage().persistent().remove(&legacy_key);
    }
    let key = DataKey::BookingV2(booking_id.clone());
    env.storage().persistent().set(&key, booking);
    bump(env, &key);
}

/// Read a booking record. Does not write, so a view call stays read-only.
///
/// Reads the current layout first, then the legacy version-1 layout, which
/// decodes with a late refund share of zero. Returns
/// [`Error::BookingNotFound`] when nothing is stored under `booking_id`.
pub fn get_booking(env: &Env, booking_id: &BookingId) -> Result<Booking, Error> {
    if let Some(booking) = env
        .storage()
        .persistent()
        .get::<_, Booking>(&DataKey::BookingV2(booking_id.clone()))
    {
        return Ok(booking);
    }
    if let Some(old) = env
        .storage()
        .persistent()
        .get::<_, BookingV1>(&DataKey::Booking(booking_id.clone()))
    {
        return Ok(old.into());
    }
    Err(Error::BookingNotFound)
}

/// Push a persistent entry's TTL out so an active booking is not archived.
fn bump(env: &Env, key: &DataKey) {
    env.storage()
        .persistent()
        .extend_ttl(key, BUMP_THRESHOLD_LEDGERS, BUMP_LEDGERS);
}
