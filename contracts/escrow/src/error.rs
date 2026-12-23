//! Foreseeable failures of the escrow contract.
//!
//! Discriminants are explicit and stable: clients off chain map these numbers to
//! messages, so new variants use unused numbers and never renumber an existing
//! one.

use soroban_sdk::contracterror;

#[contracterror]
#[derive(Clone, Copy, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    /// `initialize` was called on a contract that already has an admin.
    AlreadyInitialized = 1,
    /// A contract function was called before `initialize`.
    NotInitialized = 2,
    /// A booking already exists under the supplied id.
    BookingExists = 3,
    /// No booking exists under the supplied id.
    BookingNotFound = 4,
    /// The deposit amount is not a positive number in the token's smallest unit.
    InvalidAmount = 5,
    /// The booking is not in a state that allows the requested transition.
    InvalidState = 6,
    /// The cancellation deadline is not inside the window the contract accepts:
    /// it is already in the past, or further out than a stored booking's TTL.
    InvalidDeadline = 7,
    /// The professional and the client are the same address, or a party is the
    /// escrow contract itself. Neither describes a real booking.
    InvalidParties = 8,
    /// A no-show was claimed while the free-cancellation window was still open.
    /// A timing refusal, not an illegal state: the same call becomes legal once
    /// the booking's `cancel_deadline` has passed.
    TooEarly = 9,
    // Keep new codes clear of the Stellar Asset Contract's BalanceError (10):
    // the generated client otherwise decodes an underfunded transfer as ours.
    /// No administrator proposal exists to accept or cancel.
    NoPendingAdmin = 100,
    /// A proposal cannot name the current admin or this contract.
    InvalidAdmin = 101,
    /// New bookings are disabled until the administrator resumes them.
    Paused = 102,
    /// Issue #351: the late-cancellation refund share is outside the accepted
    /// range of 0 to 10000 basis points.
    InvalidRefundShare = 103,
}
