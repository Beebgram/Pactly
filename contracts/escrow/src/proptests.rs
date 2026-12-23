//! Property-based invariant sequences for the escrow contract.
//!
//! Example-based tests in `test.rs` walk one hand-picked path each. This module
//! keeps a plain model of every booking and drives random sequences of create,
//! release, both cancels, no-show claims and time jumps, then asserts the
//! properties that must hold after every step.

extern crate std;

use std::collections::BTreeMap;
use std::eprintln;
use std::format;
use std::string::String;
use std::time::{SystemTime, UNIX_EPOCH};
use std::vec::Vec as StdVec;

use proptest::prelude::*;
use proptest::test_runner::{Config, RngSeed, TestCaseError, TestRunner};
use soroban_sdk::{
    testutils::{Address as _, EnvTestConfig, Ledger as _, MockAuth, MockAuthInvoke},
    token::{StellarAssetClient, TokenClient},
    Address, BytesN, Env, IntoVal, Val, Vec,
};

use crate::storage;
use crate::types::{Booking, BookingId, BookingState};
use crate::{Error, EscrowContract, EscrowContractClient, MAX_DEADLINE_AHEAD_SECONDS};

/// Ledger timestamp far enough from zero that "before now" is expressible.
const NOW: u64 = 1_767_225_600;

/// Parties 0 and 1 swap roles across bookings. Each holds half of `i128::MAX`
/// so a deposit can sit near the top of the amount range without overflowing
/// the token's total supply.
const FUNDING_HALF: i128 = i128::MAX / 2;
/// Party 2 can still lock a unit deposit.
const FUNDING_SMALL: i128 = 1;

const ID_COUNT: u8 = 4;
const PARTY_COUNT: u8 = 4; // 0,1,2 funded roles + 3 outsider with no tokens

const DEFAULT_CASES: u32 = 64;
const DEFAULT_LARGE_CASES: u32 = 512;
const CASES_ENV: &str = "ESCROW_PROPTEST_CASES";
const LARGE_CASES_ENV: &str = "ESCROW_PROPTEST_LARGE_CASES";
const SEED_ENV: &str = "ESCROW_PROPTEST_SEED";

#[derive(Clone, Debug)]
enum DeadlineSpec {
    /// `cancel_deadline <= now`, which `create_booking` rejects.
    AlreadyDue,
    /// Seconds after the ledger clock at the moment of the call.
    Ahead(u64),
    /// Past the window a stored record can outlive.
    BeyondMax,
}

#[derive(Clone, Debug)]
enum Op {
    Create {
        id: u8,
        professional: u8,
        client: u8,
        signer: u8,
        amount: i128,
        deadline: DeadlineSpec,
    },
    Release {
        id: u8,
        signer: u8,
    },
    CancelByProfessional {
        id: u8,
        signer: u8,
    },
    CancelByClient {
        id: u8,
        signer: u8,
    },
    ClaimNoShow {
        id: u8,
        signer: u8,
    },
    TimeJump {
        seconds: u64,
    },
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct ModelBooking {
    professional: u8,
    client: u8,
    amount: i128,
    cancel_deadline: u64,
    state: BookingState,
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct WorldSnap {
    balances: [i128; 6],
    bookings: [Option<Booking>; ID_COUNT as usize],
}

struct Harness {
    env: Env,
    contract_id: Address,
    client: EscrowContractClient<'static>,
    token: Address,
    token_admin: Address,
    parties: [Address; PARTY_COUNT as usize],
    model: BTreeMap<u8, ModelBooking>,
    expected_balances: [i128; PARTY_COUNT as usize],
    minted: i128,
}

impl Harness {
    fn new() -> Self {
        let mut env = Env::default();
        env.set_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        env.ledger().set_timestamp(NOW);

        let contract_id = env.register(EscrowContract, ());
        let client = EscrowContractClient::new(&env, &contract_id);
        let admin = Address::generate(&env);
        env.mock_all_auths();
        client.initialize(&admin);

        let token_admin = Address::generate(&env);
        let token = env
            .register_stellar_asset_contract_v2(token_admin.clone())
            .address();

        let parties = [
            Address::generate(&env),
            Address::generate(&env),
            Address::generate(&env),
            Address::generate(&env),
        ];
        let sac = StellarAssetClient::new(&env, &token);
        sac.mint(&parties[0], &FUNDING_HALF);
        sac.mint(&parties[1], &FUNDING_HALF);
        sac.mint(&parties[2], &FUNDING_SMALL);

        let minted = FUNDING_HALF + FUNDING_HALF + FUNDING_SMALL;
        Self {
            env,
            contract_id,
            client,
            token,
            token_admin,
            parties,
            model: BTreeMap::new(),
            expected_balances: [FUNDING_HALF, FUNDING_HALF, FUNDING_SMALL, 0],
            minted,
        }
    }

    fn now(&self) -> u64 {
        self.env.ledger().timestamp()
    }

    fn booking_id(&self, id: u8) -> BookingId {
        BytesN::from_array(&self.env, &[id; 16])
    }

    fn token_client(&self) -> TokenClient<'_> {
        TokenClient::new(&self.env, &self.token)
    }

    fn party(&self, idx: u8) -> &Address {
        &self.parties[idx as usize]
    }

    fn stored(&self, id: u8) -> Option<Booking> {
        let booking_id = self.booking_id(id);
        self.env.as_contract(&self.contract_id, || {
            storage::get_booking(&self.env, &booking_id).ok()
        })
    }

    fn snapshot(&self) -> WorldSnap {
        let token = self.token_client();
        WorldSnap {
            balances: [
                token.balance(&self.parties[0]),
                token.balance(&self.parties[1]),
                token.balance(&self.parties[2]),
                token.balance(&self.parties[3]),
                token.balance(&self.contract_id),
                token.balance(&self.token_admin),
            ],
            bookings: [
                self.stored(0),
                self.stored(1),
                self.stored(2),
                self.stored(3),
            ],
        }
    }

    fn locked_sum(&self) -> i128 {
        self.model
            .values()
            .filter(|b| b.state == BookingState::Locked)
            .map(|b| b.amount)
            .sum()
    }

    fn authorize(
        &self,
        signer: &Address,
        fn_name: &'static str,
        args: Vec<Val>,
        sub_invokes: &[MockAuthInvoke<'_>],
    ) {
        self.env.mock_auths(&[MockAuth {
            address: signer,
            invoke: &MockAuthInvoke {
                contract: &self.contract_id,
                fn_name,
                args,
                sub_invokes,
            },
        }]);
    }

    fn apply(&mut self, op: &Op) -> Result<(), String> {
        let before = self.snapshot();
        let terminal_before: StdVec<(u8, Booking)> = (0..ID_COUNT)
            .filter_map(|id| {
                let booking = self.stored(id)?;
                matches!(
                    booking.state,
                    BookingState::Released | BookingState::Refunded
                )
                .then_some((id, booking))
            })
            .collect();

        let accepted = self.execute(op)?;
        if !accepted {
            let after = self.snapshot();
            if after != before {
                return Err(format!("rejected call changed storage or balances: {op:?}"));
            }
        }

        for (id, previous) in terminal_before {
            let current = self
                .stored(id)
                .ok_or_else(|| format!("terminal booking {id} disappeared"))?;
            if current != previous {
                return Err(format!("terminal booking {id} changed after {op:?}"));
            }
        }

        self.assert_invariants()
    }

    /// Run `op` against the contract and the model. `Ok(true)` means the call
    /// succeeded; `Ok(false)` means it was rejected.
    fn execute(&mut self, op: &Op) -> Result<bool, String> {
        match op {
            Op::Create {
                id,
                professional,
                client,
                signer,
                amount,
                deadline,
            } => self.exec_create(*id, *professional, *client, *signer, *amount, deadline),
            Op::Release { id, signer } => self.exec_release(*id, *signer),
            Op::CancelByProfessional { id, signer } => {
                self.exec_cancel_by_professional(*id, *signer)
            }
            Op::CancelByClient { id, signer } => self.exec_cancel_by_client(*id, *signer),
            Op::ClaimNoShow { id, signer } => self.exec_claim_no_show(*id, *signer),
            Op::TimeJump { seconds } => {
                let next = self.now().saturating_add(*seconds);
                self.env.ledger().set_timestamp(next);
                Ok(true)
            }
        }
    }

    fn exec_create(
        &mut self,
        id: u8,
        professional: u8,
        client: u8,
        signer: u8,
        amount: i128,
        deadline: &DeadlineSpec,
    ) -> Result<bool, String> {
        let now = self.now();
        let cancel_deadline = match deadline {
            DeadlineSpec::AlreadyDue => now,
            DeadlineSpec::Ahead(offset) => now.saturating_add(*offset),
            DeadlineSpec::BeyondMax => now
                .saturating_add(MAX_DEADLINE_AHEAD_SECONDS)
                .saturating_add(1),
        };

        let booking_id = self.booking_id(id);
        let professional_addr = self.party(professional).clone();
        let client_addr = self.party(client).clone();
        let token = self.token.clone();
        let signer_addr = self.party(signer).clone();

        let args: Vec<Val> = (
            booking_id.clone(),
            professional_addr.clone(),
            client_addr.clone(),
            token.clone(),
            amount,
            cancel_deadline,
            0_u32,
        )
            .into_val(&self.env);
        let transfer_args: Vec<Val> =
            (client_addr.clone(), self.contract_id.clone(), amount).into_val(&self.env);
        let sub = [MockAuthInvoke {
            contract: &token,
            fn_name: "transfer",
            args: transfer_args,
            sub_invokes: &[],
        }];
        self.authorize(&signer_addr, "create_booking", args, &sub);

        // Predict from pre-call balances: a successful lock would otherwise
        // make a drained client look underfunded after the fact.
        let predicted = if signer != client {
            Err(ErrPredict::Host)
        } else if amount <= 0 {
            Err(ErrPredict::Contract(Error::InvalidAmount))
        } else if cancel_deadline <= now
            || cancel_deadline > now.saturating_add(MAX_DEADLINE_AHEAD_SECONDS)
        {
            Err(ErrPredict::Contract(Error::InvalidDeadline))
        } else if professional == client {
            Err(ErrPredict::Contract(Error::InvalidParties))
        } else if self.model.contains_key(&id) {
            Err(ErrPredict::Contract(Error::BookingExists))
        } else if self.token_client().balance(&client_addr) < amount {
            Err(ErrPredict::Host)
        } else {
            Ok(())
        };

        let result = self.client.try_create_booking(
            &booking_id,
            &professional_addr,
            &client_addr,
            &token,
            &amount,
            &cancel_deadline,
            &0_u32,
        );

        match (predicted, result) {
            (Ok(()), Ok(Ok(()))) => {
                self.model.insert(
                    id,
                    ModelBooking {
                        professional,
                        client,
                        amount,
                        cancel_deadline,
                        state: BookingState::Locked,
                    },
                );
                self.expected_balances[client as usize] -= amount;
                Ok(true)
            }
            (Ok(()), other) => Err(format!(
                "create should succeed, got {other:?} for id={id} amount={amount}"
            )),
            (Err(_), Ok(Ok(()))) => Err(format!(
                "create should be rejected but succeeded for id={id}"
            )),
            (Err(expected), other) if rejection_matches(&expected, &other) => Ok(false),
            (Err(expected), other) => Err(format!(
                "create rejection mismatch: expected {expected:?}, got {other:?} for id={id}"
            )),
        }
    }

    fn exec_release(&mut self, id: u8, signer: u8) -> Result<bool, String> {
        self.exec_settlement(
            id,
            signer,
            "release",
            |h, booking_id, signer_addr| {
                let args: Vec<Val> = (booking_id.clone(),).into_val(&h.env);
                h.authorize(signer_addr, "release", args, &[]);
                h.client.try_release(booking_id)
            },
            |h, id, now| {
                let Some(booking) = h.model.get(&id) else {
                    return Err(ErrPredict::Contract(Error::BookingNotFound));
                };
                if signer != booking.client {
                    return Err(ErrPredict::Host);
                }
                if booking.state != BookingState::Locked {
                    return Err(ErrPredict::Contract(Error::InvalidState));
                }
                let _ = now;
                Ok(BookingState::Released)
            },
        )
    }

    fn exec_cancel_by_professional(&mut self, id: u8, signer: u8) -> Result<bool, String> {
        self.exec_settlement(
            id,
            signer,
            "cancel_by_professional",
            |h, booking_id, signer_addr| {
                let args: Vec<Val> = (booking_id.clone(),).into_val(&h.env);
                h.authorize(signer_addr, "cancel_by_professional", args, &[]);
                h.client.try_cancel_by_professional(booking_id)
            },
            |h, id, _now| {
                let Some(booking) = h.model.get(&id) else {
                    return Err(ErrPredict::Contract(Error::BookingNotFound));
                };
                if signer != booking.professional {
                    return Err(ErrPredict::Host);
                }
                if booking.state != BookingState::Locked {
                    return Err(ErrPredict::Contract(Error::InvalidState));
                }
                Ok(BookingState::Refunded)
            },
        )
    }

    fn exec_cancel_by_client(&mut self, id: u8, signer: u8) -> Result<bool, String> {
        self.exec_settlement(
            id,
            signer,
            "cancel_by_client",
            |h, booking_id, signer_addr| {
                let args: Vec<Val> = (booking_id.clone(),).into_val(&h.env);
                h.authorize(signer_addr, "cancel_by_client", args, &[]);
                h.client.try_cancel_by_client(booking_id)
            },
            |h, id, now| {
                let Some(booking) = h.model.get(&id) else {
                    return Err(ErrPredict::Contract(Error::BookingNotFound));
                };
                if signer != booking.client {
                    return Err(ErrPredict::Host);
                }
                if booking.state != BookingState::Locked {
                    return Err(ErrPredict::Contract(Error::InvalidState));
                }
                if now <= booking.cancel_deadline {
                    Ok(BookingState::Refunded)
                } else {
                    Ok(BookingState::Released)
                }
            },
        )
    }

    fn exec_claim_no_show(&mut self, id: u8, signer: u8) -> Result<bool, String> {
        self.exec_settlement(
            id,
            signer,
            "claim_no_show",
            |h, booking_id, signer_addr| {
                let args: Vec<Val> = (booking_id.clone(),).into_val(&h.env);
                h.authorize(signer_addr, "claim_no_show", args, &[]);
                h.client.try_claim_no_show(booking_id)
            },
            |h, id, now| {
                let Some(booking) = h.model.get(&id) else {
                    return Err(ErrPredict::Contract(Error::BookingNotFound));
                };
                if signer != booking.professional {
                    return Err(ErrPredict::Host);
                }
                if booking.state != BookingState::Locked {
                    return Err(ErrPredict::Contract(Error::InvalidState));
                }
                if now <= booking.cancel_deadline {
                    return Err(ErrPredict::Contract(Error::TooEarly));
                }
                Ok(BookingState::Released)
            },
        )
    }

    fn exec_settlement(
        &mut self,
        id: u8,
        signer: u8,
        fn_name: &'static str,
        call: impl FnOnce(
            &Harness,
            &BookingId,
            &Address,
        ) -> Result<
            Result<(), soroban_sdk::ConversionError>,
            Result<Error, soroban_sdk::InvokeError>,
        >,
        predict: impl FnOnce(&Harness, u8, u64) -> Result<BookingState, ErrPredict>,
    ) -> Result<bool, String> {
        let booking_id = self.booking_id(id);
        let signer_addr = self.party(signer).clone();
        let now = self.now();
        let predicted = predict(self, id, now);
        let result = call(self, &booking_id, &signer_addr);

        match (predicted, result) {
            (Ok(next_state), Ok(Ok(()))) => {
                let booking = self
                    .model
                    .get_mut(&id)
                    .expect("predicted success requires a modelled booking");
                let amount = booking.amount;
                let payee = match next_state {
                    BookingState::Released => booking.professional,
                    BookingState::Refunded => booking.client,
                    BookingState::Locked => {
                        return Err(format!("{fn_name} predicted a non-terminal state"));
                    }
                };
                booking.state = next_state;
                self.expected_balances[payee as usize] += amount;
                Ok(true)
            }
            (Ok(_), other) => Err(format!(
                "{fn_name} should succeed, got {other:?} for id={id}"
            )),
            (Err(_), Ok(Ok(()))) => Err(format!(
                "{fn_name} should be rejected but succeeded for id={id}"
            )),
            (Err(expected), other) if rejection_matches(&expected, &other) => Ok(false),
            (Err(expected), other) => Err(format!(
                "{fn_name} rejection mismatch: expected {expected:?}, got {other:?} for id={id}"
            )),
        }
    }

    fn assert_invariants(&self) -> Result<(), String> {
        let token = self.token_client();
        let escrow = token.balance(&self.contract_id);
        let locked = self.locked_sum();
        if escrow != locked {
            return Err(format!("escrow balance {escrow} != locked sum {locked}"));
        }

        let supply = token.balance(&self.parties[0])
            + token.balance(&self.parties[1])
            + token.balance(&self.parties[2])
            + token.balance(&self.parties[3])
            + escrow
            + token.balance(&self.token_admin);
        if supply != self.minted {
            return Err(format!("token supply {supply} != minted {}", self.minted));
        }

        for (idx, expected) in self.expected_balances.iter().enumerate() {
            let actual = token.balance(&self.parties[idx]);
            if actual != *expected {
                return Err(format!(
                    "party {idx} balance {actual} != expected {expected}"
                ));
            }
        }

        for id in 0..ID_COUNT {
            match (self.model.get(&id), self.stored(id)) {
                (None, None) => {}
                (Some(model), Some(stored)) => {
                    if stored.amount != model.amount
                        || stored.state != model.state
                        || stored.cancel_deadline != model.cancel_deadline
                        || stored.client != *self.party(model.client)
                        || stored.professional != *self.party(model.professional)
                        || stored.token != self.token
                    {
                        return Err(format!("stored booking {id} diverged from the model"));
                    }
                }
                (model, stored) => {
                    return Err(format!("booking {id} model={model:?} stored={stored:?}"));
                }
            }
        }
        Ok(())
    }
}

#[derive(Debug)]
enum ErrPredict {
    Host,
    Contract(Error),
}

fn rejection_matches(
    expected: &ErrPredict,
    result: &Result<
        Result<(), soroban_sdk::ConversionError>,
        Result<Error, soroban_sdk::InvokeError>,
    >,
) -> bool {
    match (expected, result) {
        (ErrPredict::Host, Err(Err(_))) => true,
        (ErrPredict::Contract(want), Err(Ok(got))) => want == got,
        _ => false,
    }
}

fn run_sequence(ops: &[Op]) -> Result<(), String> {
    let mut harness = Harness::new();
    harness.assert_invariants()?;
    for op in ops {
        harness.apply(op)?;
    }
    Ok(())
}

fn amount_strategy() -> impl Strategy<Value = i128> {
    prop_oneof![
        3 => Just(1i128),
        2 => Just(FUNDING_HALF),
        2 => Just(FUNDING_SMALL),
        4 => 2i128..10_000i128,
        1 => Just(0i128),
        1 => Just(-1i128),
    ]
}

fn deadline_strategy() -> impl Strategy<Value = DeadlineSpec> {
    prop_oneof![
        1 => Just(DeadlineSpec::AlreadyDue),
        6 => (1u64..3 * 86_400).prop_map(DeadlineSpec::Ahead),
        1 => Just(DeadlineSpec::BeyondMax),
    ]
}

fn plausible_create_strategy() -> impl Strategy<Value = Op> {
    let id = 0u8..ID_COUNT;
    // Parties 0 and 1 hold large balances, so a unit deposit from either side
    // of a swapped-role pair is fundable and can later settle.
    (id, 0u8..2, 0u8..2, amount_strategy(), deadline_strategy()).prop_map(
        |(id, role, other, amount, deadline)| {
            let client = role;
            let professional = if other == client { 1 - client } else { other };
            Op::Create {
                id,
                professional,
                client,
                signer: client,
                amount,
                deadline,
            }
        },
    )
}

fn op_strategy() -> impl Strategy<Value = Op> {
    let id = 0u8..ID_COUNT;
    let party = 0u8..PARTY_COUNT;
    prop_oneof![
        5 => plausible_create_strategy(),
        2 => (id.clone(), party.clone(), party.clone(), party.clone(), amount_strategy(), deadline_strategy())
            .prop_map(|(id, professional, client, signer, amount, deadline)| Op::Create {
                id,
                professional,
                client,
                signer,
                amount,
                deadline,
            }),
        3 => (id.clone(), party.clone()).prop_map(|(id, signer)| Op::Release { id, signer }),
        3 => (id.clone(), party.clone())
            .prop_map(|(id, signer)| Op::CancelByProfessional { id, signer }),
        3 => (id.clone(), party.clone()).prop_map(|(id, signer)| Op::CancelByClient { id, signer }),
        3 => (id.clone(), party).prop_map(|(id, signer)| Op::ClaimNoShow { id, signer }),
        3 => prop_oneof![
            Just(1u64),
            Just(3_600u64),
            Just(86_400u64),
            1u64..3 * 86_400,
        ]
        .prop_map(|seconds| Op::TimeJump { seconds }),
    ]
}

fn sequence_strategy() -> impl Strategy<Value = StdVec<Op>> {
    prop::collection::vec(op_strategy(), 4..24)
}

fn env_u32(name: &str, default: u32) -> u32 {
    std::env::var(name)
        .ok()
        .and_then(|v| v.parse().ok())
        .filter(|&n| n > 0)
        .unwrap_or(default)
}

fn resolve_seed() -> u64 {
    if let Ok(raw) = std::env::var(SEED_ENV) {
        if let Ok(seed) = raw.parse() {
            return seed;
        }
    }
    if let Ok(raw) = std::env::var("PROPTEST_RNG_SEED") {
        if let Ok(seed) = raw.parse() {
            return seed;
        }
    }
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(1)
}

fn runner_config(cases: u32, seed: u64) -> Config {
    Config {
        cases,
        rng_seed: RngSeed::Fixed(seed),
        failure_persistence: None,
        max_shrink_iters: 10_000,
        ..Config::default()
    }
}

fn run_property(cases: u32) {
    let seed = resolve_seed();
    eprintln!("escrow property seed: {seed}");
    let mut runner = TestRunner::new(runner_config(cases, seed));
    let result = runner.run(&sequence_strategy(), |ops| {
        run_sequence(&ops).map_err(TestCaseError::fail)?;
        Ok(())
    });
    if let Err(err) = result {
        eprintln!("escrow property seed: {seed}");
        panic!("{err}");
    }
}

/// Default `cargo test` run: enough cases to exercise settlement, still fast.
/// Override with `ESCROW_PROPTEST_CASES`.
#[test]
fn escrow_invariants_hold_across_random_sequences() {
    run_property(env_u32(CASES_ENV, DEFAULT_CASES));
}

/// Larger scheduled run. Ignored by default; raise the count with
/// `ESCROW_PROPTEST_LARGE_CASES`.
#[test]
#[ignore]
fn escrow_invariants_hold_across_many_random_sequences() {
    run_property(env_u32(LARGE_CASES_ENV, DEFAULT_LARGE_CASES));
}

/// Hand-built sequence that hits every edge the issue names, so those cases
/// do not depend on the random generator drawing them.
#[test]
fn listed_edge_cases_hold_the_invariants() {
    let ops = [
        // Amount 1, then a duplicate id, then a stranger signer.
        Op::Create {
            id: 0,
            professional: 1,
            client: 0,
            signer: 0,
            amount: 1,
            deadline: DeadlineSpec::Ahead(3_600),
        },
        Op::Create {
            id: 0,
            professional: 1,
            client: 0,
            signer: 0,
            amount: 1,
            deadline: DeadlineSpec::Ahead(3_600),
        },
        Op::Release { id: 0, signer: 3 },
        // Near i128 max, swapped roles on a second booking.
        Op::Create {
            id: 1,
            professional: 0,
            client: 1,
            signer: 1,
            amount: FUNDING_HALF,
            deadline: DeadlineSpec::Ahead(60),
        },
        // Time jump that crosses the second booking's deadline.
        Op::TimeJump { seconds: 120 },
        Op::ClaimNoShow { id: 1, signer: 0 },
        Op::Release { id: 0, signer: 0 },
        // Amount 1 on the remaining funded party.
        Op::Create {
            id: 2,
            professional: 0,
            client: 2,
            signer: 2,
            amount: 1,
            deadline: DeadlineSpec::Ahead(86_400),
        },
        Op::CancelByClient { id: 2, signer: 3 },
        Op::CancelByProfessional { id: 2, signer: 0 },
    ];
    run_sequence(&ops).expect("listed edge cases");
}
