use anchor_lang::prelude::Pubkey;

use crate::state::RoundStatus;
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};

pub const MULTIPLIER_SCALE_U128: u128 = 100;
pub const BPS_SCALE_U128: u128 = 10_000;
pub const UINT64_SCALE_U128: u128 = 1u128 << 64;
pub const INSTANT_CRASH_BPS_U128: u128 = 100;
pub const ONE_X_U32: u32 = 100;
pub const MAX_MULTIPLIER_U32: u32 = u32::MAX;

type HmacSha256 = Hmac<Sha256>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MathError {
    ArithmeticOverflow,
    DivisionByZero,
    InvalidMultiplier,
    InvalidHouseEdge,
    InvalidKeyLength,
    AccountingUnderflow,
}

pub fn mul_div_floor_u64(left: u64, right: u64, divisor: u64) -> Result<u64, MathError> {
    if divisor == 0 {
        return Err(MathError::DivisionByZero);
    }
    let product = (left as u128)
        .checked_mul(right as u128)
        .ok_or(MathError::ArithmeticOverflow)?;
    let result = product
        .checked_div(divisor as u128)
        .ok_or(MathError::DivisionByZero)?;
    u64::try_from(result).map_err(|_| MathError::ArithmeticOverflow)
}

pub fn mint_amount_for_deposit(
    deposit_lamports: u64,
    bankroll_lamports: u64,
    lp_supply: u64,
) -> Result<u64, MathError> {
    if lp_supply == 0 || bankroll_lamports == 0 {
        return Ok(deposit_lamports);
    }
    mul_div_floor_u64(deposit_lamports, lp_supply, bankroll_lamports)
}

pub fn withdrawal_amount(
    lp_amount: u64,
    bankroll_lamports: u64,
    lp_supply: u64,
) -> Result<u64, MathError> {
    if lp_supply == 0 || bankroll_lamports == 0 {
        return Ok(0);
    }
    mul_div_floor_u64(lp_amount, bankroll_lamports, lp_supply)
}

pub fn payout_lamports(amount_lamports: u64, multiplier: u32) -> Result<u64, MathError> {
    if multiplier < ONE_X_U32 {
        return Err(MathError::InvalidMultiplier);
    }
    mul_div_floor_u64(
        amount_lamports,
        multiplier as u64,
        MULTIPLIER_SCALE_U128 as u64,
    )
}

pub fn profit_lamports(amount_lamports: u64, multiplier: u32) -> Result<u64, MathError> {
    let payout = payout_lamports(amount_lamports, multiplier)?;
    payout
        .checked_sub(amount_lamports)
        .ok_or(MathError::AccountingUnderflow)
}

pub fn max_profit_for_ratio(
    total_sol_staked: u64,
    max_payout_ratio_bps: u16,
) -> Result<u64, MathError> {
    mul_div_floor_u64(
        total_sol_staked,
        max_payout_ratio_bps as u64,
        BPS_SCALE_U128 as u64,
    )
}

pub fn max_gross_payout_for_ratio(
    total_sol_staked: u64,
    max_payout_ratio_bps: u16,
) -> Result<u64, MathError> {
    mul_div_floor_u64(
        total_sol_staked,
        max_payout_ratio_bps as u64,
        BPS_SCALE_U128 as u64,
    )
}

/// Whether the authority may void a round without waiting out the grace period.
///
/// A round that was committed but never started has no timing to measure against, and a
/// round that has already crashed is closed to further bets. Neither exposes player funds,
/// so neither needs the grace period. That is what lets the authority reclaim a round the
/// engine announced a crash point for but can never settle, such as a crash point the
/// seed does not produce, instead of stalling every later round behind it for an hour.
pub fn voidable_without_grace(status: &RoundStatus, start_timestamp: i64) -> bool {
    match status {
        // a waiting round has only ever run if it carries a start timestamp
        RoundStatus::Waiting => start_timestamp <= 0,
        RoundStatus::Crashed => true,
        // active still takes bets, and settled or voided is not voidable at all
        _ => false,
    }
}

pub fn validate_profit_reserve(
    total_sol_staked: u64,
    active_profit_reserve: u64,
) -> Result<(), MathError> {
    if active_profit_reserve > total_sol_staked {
        return Err(MathError::AccountingUnderflow);
    }
    Ok(())
}

pub fn sha256_bytes(value: &[u8]) -> [u8; 32] {
    Sha256::digest(value).into()
}

pub fn seed_chain_matches(
    previous_revealed_seed: &[u8; 32],
    current_revealed_seed: &[u8; 32],
) -> bool {
    sha256_bytes(current_revealed_seed) == *previous_revealed_seed
}

pub fn tick_multiplier_upper_bound(elapsed_ms: u64) -> u32 {
    let elapsed_seconds = elapsed_ms as f64 / 1_000.0;
    let curve_value = 100.0 * (0.06 * elapsed_seconds).exp();
    if !curve_value.is_finite() || curve_value >= MAX_MULTIPLIER_U32 as f64 {
        return MAX_MULTIPLIER_U32;
    }
    let truncated = curve_value as u32;
    truncated.saturating_add(1).min(MAX_MULTIPLIER_U32)
}

pub fn outcome_message(round_id: u64, client_seed: &[u8; 32]) -> Vec<u8> {
    let mut message = Vec::new();
    message.extend_from_slice(b"sol-crash:outcome:v1");
    message.extend_from_slice(&round_id.to_le_bytes());
    message.extend_from_slice(client_seed);
    message
}

pub fn hmac_outcome_digest(
    revealed_seed: &[u8; 32],
    round_id: u64,
    client_seed: &[u8; 32],
) -> Result<[u8; 32], MathError> {
    let mut mac =
        HmacSha256::new_from_slice(revealed_seed).map_err(|_| MathError::InvalidKeyLength)?;
    let message = outcome_message(round_id, client_seed);
    mac.update(&message);
    Ok(mac.finalize().into_bytes().into())
}

pub fn crash_multiplier_from_digest(
    digest: &[u8; 32],
    house_edge_bps: u16,
) -> Result<u32, MathError> {
    if !(1..=2_000).contains(&house_edge_bps) {
        return Err(MathError::InvalidHouseEdge);
    }

    let mut first_eight = [0u8; 8];
    first_eight.copy_from_slice(&digest[..8]);
    let random_fraction = u64::from_be_bytes(first_eight);
    let random_u128 = random_fraction as u128;

    let instant_threshold = random_u128
        .checked_mul(INSTANT_CRASH_BPS_U128)
        .ok_or(MathError::ArithmeticOverflow)?;
    if instant_threshold < UINT64_SCALE_U128 {
        return Ok(ONE_X_U32);
    }

    let edge_factor = BPS_SCALE_U128
        .checked_sub(house_edge_bps as u128)
        .ok_or(MathError::InvalidHouseEdge)?;
    let numerator = MULTIPLIER_SCALE_U128
        .checked_mul(edge_factor)
        .and_then(|value| value.checked_mul(UINT64_SCALE_U128))
        .ok_or(MathError::ArithmeticOverflow)?;
    let denominator = UINT64_SCALE_U128
        .checked_sub(random_u128)
        .and_then(|value| BPS_SCALE_U128.checked_mul(value))
        .ok_or(MathError::ArithmeticOverflow)?;
    let raw_multiplier = numerator
        .checked_div(denominator)
        .ok_or(MathError::DivisionByZero)?;
    let capped = if raw_multiplier > MAX_MULTIPLIER_U32 as u128 {
        MAX_MULTIPLIER_U32
    } else {
        raw_multiplier.max(ONE_X_U32 as u128) as u32
    };
    Ok(capped)
}

pub fn tick_proof_message(
    program_id: &Pubkey,
    house_pool: &Pubkey,
    round_id: u64,
    player: &Pubkey,
    multiplier: u32,
    elapsed_ms: u64,
) -> Vec<u8> {
    let mut message = Vec::new();
    message.extend_from_slice(b"sol-crash:tick-proof:v1");
    message.extend_from_slice(program_id.as_ref());
    message.extend_from_slice(house_pool.as_ref());
    message.extend_from_slice(&round_id.to_le_bytes());
    message.extend_from_slice(player.as_ref());
    message.extend_from_slice(&multiplier.to_le_bytes());
    message.extend_from_slice(&elapsed_ms.to_le_bytes());
    message
}

pub fn apply_cashout_accounting(
    total_sol_staked: &mut u64,
    active_wager_reserve: &mut u64,
    active_profit_reserve: &mut u64,
    stake: u64,
    reserved_profit: u64,
    actual_profit: u64,
) -> Result<(), MathError> {
    *active_wager_reserve = active_wager_reserve
        .checked_sub(stake)
        .ok_or(MathError::AccountingUnderflow)?;
    *active_profit_reserve = active_profit_reserve
        .checked_sub(reserved_profit)
        .ok_or(MathError::AccountingUnderflow)?;
    *total_sol_staked = total_sol_staked
        .checked_sub(actual_profit)
        .ok_or(MathError::AccountingUnderflow)?;
    Ok(())
}

pub fn apply_finalize_accounting(
    total_sol_staked: &mut u64,
    active_wager_reserve: &mut u64,
    active_profit_reserve: &mut u64,
    total_wagered: u64,
    total_cashed_staked: u64,
    remaining_profit_reserved: u64,
) -> Result<u64, MathError> {
    if total_cashed_staked > total_wagered {
        return Err(MathError::AccountingUnderflow);
    }
    let uncashed_stakes = total_wagered
        .checked_sub(total_cashed_staked)
        .ok_or(MathError::AccountingUnderflow)?;
    *total_sol_staked = total_sol_staked
        .checked_add(uncashed_stakes)
        .ok_or(MathError::ArithmeticOverflow)?;
    *active_wager_reserve = active_wager_reserve
        .checked_sub(uncashed_stakes)
        .ok_or(MathError::AccountingUnderflow)?;
    *active_profit_reserve = active_profit_reserve
        .checked_sub(remaining_profit_reserved)
        .ok_or(MathError::AccountingUnderflow)?;
    Ok(uncashed_stakes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_seed_commitment() {
        let seed = [0u8; 32];
        let commitment = sha256_bytes(&seed);
        assert_eq!(
            commitment,
            [
                0x66, 0x68, 0x7a, 0xad, 0xf8, 0x62, 0xbd, 0x77, 0x6c, 0x8f, 0xc1, 0x8b, 0x8e, 0x9f,
                0x8e, 0x20, 0x08, 0x97, 0x14, 0x85, 0x6e, 0xe2, 0x33, 0xb3, 0x90, 0x2a, 0x59, 0x1d,
                0x0d, 0x5f, 0x29, 0x25,
            ]
        );
    }

    #[test]
    fn outcome_and_tick_domains_are_exact() {
        let round_id = 0x0102_0304_0506_0708;
        let client_seed = [0xab; 32];
        let outcome = outcome_message(round_id, &client_seed);
        let outcome_domain = b"sol-crash:outcome:v1";
        assert_eq!(&outcome[..outcome_domain.len()], &outcome_domain[..]);
        assert_eq!(
            &outcome[outcome_domain.len()..outcome_domain.len() + 8],
            &round_id.to_le_bytes()[..]
        );
        assert_eq!(&outcome[outcome_domain.len() + 8..], &client_seed[..]);

        let program_id = Pubkey::new_unique();
        let house_pool = Pubkey::new_unique();
        let player = Pubkey::new_unique();
        let elapsed_ms = 0x1112_1314_1516_1718;
        let tick = tick_proof_message(&program_id, &house_pool, round_id, &player, 123, elapsed_ms);
        let tick_domain = b"sol-crash:tick-proof:v1";
        assert_eq!(&tick[..tick_domain.len()], &tick_domain[..]);
        assert_eq!(&tick[tick.len() - 8..], &elapsed_ms.to_le_bytes()[..]);
    }

    #[test]
    fn seed_chain_uses_current_reveal_to_derive_previous_reveal() {
        let current_revealed_seed = [0x5a; 32];
        let previous_revealed_seed = sha256_bytes(&current_revealed_seed);
        assert!(seed_chain_matches(
            &previous_revealed_seed,
            &current_revealed_seed
        ));
        assert!(!seed_chain_matches(&[0u8; 32], &current_revealed_seed));
    }

    #[test]
    fn tick_curve_bound_is_conservative_and_caps() {
        assert_eq!(tick_multiplier_upper_bound(0), 101);
        assert_eq!(tick_multiplier_upper_bound(1_000), 107);
        assert_eq!(tick_multiplier_upper_bound(10_000), 183);
        assert_eq!(tick_multiplier_upper_bound(60_000), 3_660);
        assert_eq!(tick_multiplier_upper_bound(86_400_000), MAX_MULTIPLIER_U32);
    }

    #[test]
    fn payout_caps_and_reserve_invariants_are_checked() {
        assert_eq!(max_profit_for_ratio(10_000, 100), Ok(100));
        assert_eq!(max_profit_for_ratio(100_000, 200), Ok(2_000));
        assert_eq!(max_gross_payout_for_ratio(10_000, 100), Ok(100));
        assert_eq!(max_gross_payout_for_ratio(12_345, 250), Ok(308));
        assert_eq!(validate_profit_reserve(100, 100), Ok(()));
        assert_eq!(
            validate_profit_reserve(100, 101),
            Err(MathError::AccountingUnderflow)
        );
    }

    #[test]
    fn instant_crash_uses_strict_one_percent_boundary() {
        let mut digest = [0u8; 32];
        digest[7] = 2;
        assert_eq!(crash_multiplier_from_digest(&digest, 200), Ok(100));

        let below_boundary = ((UINT64_SCALE_U128 - 1) / 100) as u64;
        let mut boundary_digest = [0u8; 32];
        boundary_digest[..8].copy_from_slice(&below_boundary.to_be_bytes());
        assert_eq!(crash_multiplier_from_digest(&boundary_digest, 200), Ok(100));
    }

    #[test]
    fn fixed_point_multiplier_matches_shared_math() {
        let mut digest = [0u8; 32];
        digest[0] = 0x80;
        assert_eq!(crash_multiplier_from_digest(&digest, 200), Ok(196));
    }

    #[test]
    fn multiplier_is_capped() {
        let digest = [0xffu8; 32];
        assert_eq!(
            crash_multiplier_from_digest(&digest, 200),
            Ok(MAX_MULTIPLIER_U32)
        );
    }

    #[test]
    fn payout_and_profit_use_floor_division() {
        assert_eq!(payout_lamports(101, 196), Ok(197));
        assert_eq!(profit_lamports(101, 196), Ok(96));
        assert_eq!(max_profit_for_ratio(10_000, 100), Ok(100));
    }

    #[test]
    fn deposit_and_withdrawal_prices_use_fixed_point() {
        assert_eq!(mint_amount_for_deposit(100, 0, 0), Ok(100));
        assert_eq!(mint_amount_for_deposit(100, 0, 1), Ok(100));
        assert_eq!(mint_amount_for_deposit(100, 1_000, 500), Ok(50));
        assert_eq!(withdrawal_amount(50, 1_000, 500), Ok(100));
    }

    #[test]
    fn accounting_helpers_reject_underflow() {
        let mut total = 100;
        let mut wager = 20;
        let mut profit = 5;
        assert_eq!(
            apply_finalize_accounting(&mut total, &mut wager, &mut profit, 20, 30, 5),
            Err(MathError::AccountingUnderflow)
        );

        let mut total = 100;
        let mut wager = 20;
        let mut profit = 5;
        assert_eq!(
            apply_finalize_accounting(&mut total, &mut wager, &mut profit, 20, 10, 5),
            Ok(10)
        );
        assert_eq!(total, 110);
        assert_eq!(wager, 10);
        assert_eq!(profit, 0);
    }

    #[test]
    fn voiding_a_round_releases_its_reserves_into_the_bankroll() {
        // a void settles nothing, so every wager is an uncashed stake and the whole
        // reserved profit returns to the bankroll, exactly like a finalize with no cashouts
        let mut total_sol_staked = 1_000_000_000u64;
        let mut active_wager_reserve = 400_000_000u64;
        let mut active_profit_reserve = 300_000_000u64;
        let uncashed = apply_finalize_accounting(
            &mut total_sol_staked,
            &mut active_wager_reserve,
            &mut active_profit_reserve,
            400_000_000,
            0,
            300_000_000,
        )
        .expect("void accounting should succeed");
        assert_eq!(uncashed, 400_000_000);
        assert_eq!(total_sol_staked, 1_400_000_000);
        assert_eq!(active_wager_reserve, 0);
        assert_eq!(active_profit_reserve, 0);
        assert!(validate_profit_reserve(total_sol_staked, active_profit_reserve).is_ok());
    }

    #[test]
    fn voiding_a_partially_cashed_round_keeps_only_the_uncashed_remainder() {
        let mut total_sol_staked = 1_000_000_000u64;
        let mut active_wager_reserve = 400_000_000u64;
        let mut active_profit_reserve = 300_000_000u64;
        let uncashed = apply_finalize_accounting(
            &mut total_sol_staked,
            &mut active_wager_reserve,
            &mut active_profit_reserve,
            400_000_000,
            150_000_000,
            300_000_000,
        )
        .expect("void accounting should succeed");
        assert_eq!(uncashed, 250_000_000);
        assert_eq!(total_sol_staked, 1_250_000_000);
        assert_eq!(active_wager_reserve, 150_000_000);
        assert_eq!(active_profit_reserve, 0);
    }

    #[test]
    fn voiding_cannot_exceed_the_wagered_total() {
        let mut total_sol_staked = 1_000_000u64;
        let mut active_wager_reserve = 1_000_000u64;
        let mut active_profit_reserve = 0u64;
        assert!(apply_finalize_accounting(
            &mut total_sol_staked,
            &mut active_wager_reserve,
            &mut active_profit_reserve,
            500_000,
            900_000,
            0,
        )
        .is_err());
    }

    #[test]
    fn a_round_that_never_started_needs_no_grace() {
        assert!(voidable_without_grace(&RoundStatus::Waiting, 0));
        assert!(voidable_without_grace(&RoundStatus::Waiting, -1));
    }

    #[test]
    fn a_waiting_round_that_carries_a_start_timestamp_still_waits() {
        assert!(!voidable_without_grace(
            &RoundStatus::Waiting,
            1_700_000_000
        ));
    }

    #[test]
    fn a_crashed_round_needs_no_grace_because_it_is_closed_to_bets() {
        // this is what makes an unsettleable round cheap to reclaim
        assert!(voidable_without_grace(&RoundStatus::Crashed, 0));
        assert!(voidable_without_grace(&RoundStatus::Crashed, 1_700_000_000));
    }

    #[test]
    fn a_live_or_finished_round_always_waits() {
        assert!(!voidable_without_grace(&RoundStatus::Active, 0));
        assert!(!voidable_without_grace(&RoundStatus::Active, 1_700_000_000));
        assert!(!voidable_without_grace(
            &RoundStatus::Settled,
            1_700_000_000
        ));
        assert!(!voidable_without_grace(&RoundStatus::Voided, 1_700_000_000));
    }

    #[test]
    fn a_void_leaves_the_vault_solvent_while_withdrawals_are_queued() {
        // the void grows the bankroll by uncashed stakes and zeroes the reserves, so the
        // solvency floor must still be covered by lamports already sitting in the vault
        let total_sol_staked = 1_000_000_000u64;
        let queued_withdrawals = 400_000_000u64;
        let total_wagered = 250_000_000u64;
        let active_profit_reserve = 100_000_000u64;
        let active_wager_reserve = total_wagered;
        let vault = total_sol_staked
            .checked_add(active_wager_reserve)
            .and_then(|value| value.checked_add(queued_withdrawals))
            .expect("vault floor");

        let mut staked = total_sol_staked;
        let mut wager_reserve = active_wager_reserve;
        let mut profit_reserve = active_profit_reserve;
        let uncashed = apply_finalize_accounting(
            &mut staked,
            &mut wager_reserve,
            &mut profit_reserve,
            total_wagered,
            0,
            active_profit_reserve,
        )
        .expect("void accounting should succeed");

        let required = staked
            .checked_add(wager_reserve)
            .and_then(|value| value.checked_add(queued_withdrawals))
            .expect("post void floor");
        assert_eq!(uncashed, total_wagered);
        assert!(
            vault >= required,
            "vault {vault} must cover {required} after the void"
        );
        assert!(validate_profit_reserve(staked, profit_reserve).is_ok());
    }

    #[test]
    fn finalizing_a_round_leaves_the_vault_solvency_floor_unchanged() {
        // finalize moves uncashed stakes from the wager reserve into the bankroll, so the
        // solvency floor is invariant and the instruction does not need its own vault check
        let total_sol_staked = 2_000_000_000u64;
        let active_wager_reserve = 300_000_000u64;
        let active_profit_reserve = 120_000_000u64;
        let queued_withdrawals = 500_000_000u64;
        let total_wagered = 300_000_000u64;
        let total_cashed_staked = 100_000_000u64;
        let remaining_profit_reserved = 40_000_000u64;
        let floor = |staked: u64, wager: u64, queued: u64| staked + wager + queued;

        let before = floor(total_sol_staked, active_wager_reserve, queued_withdrawals);
        let mut staked = total_sol_staked;
        let mut wager_reserve = active_wager_reserve;
        let mut profit_reserve = active_profit_reserve;
        let uncashed = apply_finalize_accounting(
            &mut staked,
            &mut wager_reserve,
            &mut profit_reserve,
            total_wagered,
            total_cashed_staked,
            remaining_profit_reserved,
        )
        .expect("finalize accounting should succeed");
        let after = floor(staked, wager_reserve, queued_withdrawals);

        assert_eq!(uncashed, 200_000_000);
        assert_eq!(
            before, after,
            "the solvency floor must not move across finalize"
        );
        assert!(validate_profit_reserve(staked, profit_reserve).is_ok());
    }
}

#[cfg(test)]
mod shared_vector_tests {
    use anchor_lang::prelude::Pubkey;
    use serde_json::Value;

    use super::{
        crash_multiplier_from_digest, hmac_outcome_digest, max_profit_for_ratio,
        mint_amount_for_deposit, outcome_message, payout_lamports, profit_lamports,
        tick_multiplier_upper_bound, tick_proof_message, withdrawal_amount, MathError, ONE_X_U32,
    };

    const VECTORS: &str = include_str!("../../../packages/shared/test-vectors/math-vectors.json");

    fn hex_to_digest(hex: &str) -> [u8; 32] {
        let bytes: Vec<u8> = (0..hex.len() / 2)
            .map(|index| u8::from_str_radix(&hex[index * 2..index * 2 + 2], 16).expect("hex"))
            .collect();
        bytes.try_into().expect("digest length")
    }

    fn as_u64(value: &Value, key: &str) -> u64 {
        value[key]
            .as_str()
            .expect("vector field is a string")
            .parse()
            .expect("vector field parses as u64")
    }

    fn as_u16(value: &Value, key: &str) -> u16 {
        value[key].as_u64().expect("vector field is a number") as u16
    }

    #[test]
    fn crash_multipliers_match_the_shared_fixture() {
        let parsed: Value = serde_json::from_str(VECTORS).expect("shared math vectors parse");
        let vectors = parsed["crashMultipliers"]
            .as_array()
            .expect("crash multipliers");
        assert!(!vectors.is_empty(), "fixture must not be empty");
        for vector in vectors {
            let name = vector["name"].as_str().expect("vector name");
            let digest = hex_to_digest(vector["digestHex"].as_str().expect("digest hex"));
            let expected = vector["crashMultiplier"]
                .as_u64()
                .expect("crash multiplier");
            assert_eq!(
                crash_multiplier_from_digest(&digest, as_u16(vector, "houseEdgeBps")),
                Ok(expected as u32),
                "crash multiplier vector {name}"
            );
        }
    }

    #[test]
    fn a_payout_that_cannot_be_represented_refuses_rather_than_wrapping() {
        // Every payout vector divides comfortably inside u64, so the overflow path was reachable
        // but never reached by the fixture, which cannot express an error. A payout that wrapped
        // would be a small number handed to a player who staked a large one, so this is the one
        // payout case worth pinning by hand.
        assert_eq!(
            payout_lamports(u64::MAX, u32::MAX),
            Err(MathError::ArithmeticOverflow),
            "a payout beyond u64 must be refused, not truncated"
        );
        assert_eq!(
            payout_lamports(u64::MAX, ONE_X_U32),
            Ok(u64::MAX),
            "one times must return the stake itself"
        );
        assert_eq!(
            payout_lamports(1_000, ONE_X_U32 - 1),
            Err(MathError::InvalidMultiplier),
            "paying out at a loss must be refused before any arithmetic"
        );
    }

    #[test]
    fn the_single_bet_profit_cap_floors_exactly_as_the_client_mirrors() {
        // The client checks the cap with an exact comparison while the program floors it. They
        // agree for whole lamports, but only as long as the floor is there. Dropping it would let
        // a bet through that exceeds the cap by up to one lamport, on every bet, silently.
        let parsed: Value = serde_json::from_str(VECTORS).expect("shared math vectors parse");
        let cases = parsed["riskLimits"]["maxNetProfitCases"]
            .as_array()
            .expect("maxNetProfitCases");
        assert!(
            !cases.is_empty(),
            "the cap needs at least one boundary case"
        );
        for vector in cases {
            let total: u64 = vector["totalSolStaked"]
                .as_str()
                .expect("totalSolStaked")
                .parse()
                .expect("total parses");
            let bps: u16 = vector["maxNetProfitBps"].as_u64().expect("maxNetProfitBps") as u16;
            let expected: u64 = vector["maxNetProfit"]
                .as_str()
                .expect("maxNetProfit")
                .parse()
                .expect("maxNetProfit parses");
            assert_eq!(
                max_profit_for_ratio(total, bps),
                Ok(expected),
                "cap for {total} at {bps} bps"
            );
        }
    }

    #[test]
    fn lp_decimals_match_the_shared_fixture() {
        // The program sets the hSOL mint decimals from this constant and the client renders
        // balances with its own copy. They agreed at 9 and nothing made that a fact, so a change
        // on either side would have left the client rendering a balance a thousand times out with
        // no test objecting. Both now read it from the fixture they already share.
        let parsed: Value = serde_json::from_str(VECTORS).expect("shared math vectors parse");
        assert_eq!(
            parsed["lpDecimals"].as_u64().expect("lpDecimals") as u8,
            crate::state::LP_DECIMALS,
            "the program and the client must agree on the hSOL decimals"
        );
        assert_eq!(
            parsed["houseEdgeBps"]["min"]
                .as_u64()
                .expect("houseEdgeBps.min") as u16,
            crate::state::HOUSE_EDGE_MIN_BPS,
            "the client guards against its own copy of this range, so the two must agree"
        );
        assert_eq!(
            parsed["houseEdgeBps"]["max"]
                .as_u64()
                .expect("houseEdgeBps.max") as u16,
            crate::state::HOUSE_EDGE_MAX_BPS,
            "the client guards against its own copy of this range, so the two must agree"
        );
        assert_eq!(
            parsed["payoutRatioBps"]["min"]
                .as_u64()
                .expect("payoutRatioBps.min") as u16,
            crate::state::MIN_MAX_PAYOUT_RATIO_BPS,
            "the client accepts ratios against its own copy of this floor"
        );
        assert_eq!(
            parsed["payoutRatioBps"]["max"]
                .as_u64()
                .expect("payoutRatioBps.max") as u16,
            crate::state::MAX_MAX_PAYOUT_RATIO_BPS,
            "the client accepts ratios against its own copy of this ceiling"
        );
        assert_eq!(
            parsed["unbondingSeconds"]["min"]
                .as_u64()
                .expect("unbondingSeconds.min") as i64,
            crate::state::MIN_UNBONDING_SECONDS,
            "the client validates a reported unbonding period against its own copy of this floor"
        );
        assert_eq!(
            parsed["unbondingSeconds"]["max"]
                .as_u64()
                .expect("unbondingSeconds.max") as i64,
            crate::state::MAX_UNBONDING_SECONDS,
            "the client validates a reported unbonding period against its own copy of this ceiling"
        );
    }

    #[test]
    fn payouts_and_profits_match_the_shared_fixture() {
        let parsed: Value = serde_json::from_str(VECTORS).expect("shared math vectors parse");
        for vector in parsed["payouts"].as_array().expect("payout vectors") {
            let amount = as_u64(vector, "amountLamports");
            let multiplier = vector["multiplier"].as_u64().expect("multiplier") as u32;
            assert_eq!(
                payout_lamports(amount, multiplier),
                Ok(as_u64(vector, "payout")),
                "payout vector for {amount} at {multiplier}"
            );
            assert_eq!(
                profit_lamports(amount, multiplier),
                Ok(as_u64(vector, "profit")),
                "profit vector for {amount} at {multiplier}"
            );
        }
    }

    #[test]
    fn deposit_and_withdrawal_pricing_match_the_shared_fixture() {
        let parsed: Value = serde_json::from_str(VECTORS).expect("shared math vectors parse");
        for vector in parsed["deposits"].as_array().expect("deposit vectors") {
            assert_eq!(
                mint_amount_for_deposit(
                    as_u64(vector, "depositLamports"),
                    as_u64(vector, "bankrollLamports"),
                    as_u64(vector, "lpSupply"),
                ),
                Ok(as_u64(vector, "mintAmount")),
                "deposit vector for {}",
                as_u64(vector, "depositLamports")
            );
        }
        for vector in parsed["withdrawals"]
            .as_array()
            .expect("withdrawal vectors")
        {
            assert_eq!(
                withdrawal_amount(
                    as_u64(vector, "lpLamports"),
                    as_u64(vector, "bankrollLamports"),
                    as_u64(vector, "lpSupply"),
                ),
                Ok(as_u64(vector, "withdrawalAmount")),
                "withdrawal vector for {}",
                as_u64(vector, "lpLamports")
            );
        }
    }

    fn as_bytes(value: &Value, key: &str) -> Vec<u8> {
        (0..value[key].as_str().expect("hex field").len() / 2)
            .map(|index| {
                u8::from_str_radix(
                    &value[key].as_str().expect("hex field")[index * 2..index * 2 + 2],
                    16,
                )
                .expect("hex")
            })
            .collect()
    }

    fn as_array32(value: &Value, key: &str) -> [u8; 32] {
        as_bytes(value, key).try_into().expect("32 bytes")
    }

    #[test]
    fn outcome_messages_and_digests_match_the_shared_fixture() {
        let parsed: Value = serde_json::from_str(VECTORS).expect("shared math vectors parse");
        for vector in parsed["outcomeMessages"]
            .as_array()
            .expect("outcome messages")
        {
            let round_id: u64 = vector["roundId"]
                .as_str()
                .expect("round id")
                .parse()
                .expect("round id parses");
            let client_seed = as_array32(vector, "clientSeedHex");
            assert_eq!(
                outcome_message(round_id, &client_seed),
                as_bytes(vector, "messageHex"),
                "outcome message for round {round_id}"
            );
        }
        for vector in parsed["digests"].as_array().expect("digests") {
            let round_id: u64 = vector["roundId"]
                .as_str()
                .expect("round id")
                .parse()
                .expect("round id parses");
            let revealed = as_array32(vector, "serverSeedHex");
            let client_seed = as_array32(vector, "clientSeedHex");
            assert_eq!(
                hmac_outcome_digest(&revealed, round_id, &client_seed)
                    .map(|digest| digest.to_vec()),
                Ok(as_bytes(vector, "digestHex")),
                "outcome digest for round {round_id}"
            );
        }
    }

    #[test]
    fn tick_multiplier_bounds_match_the_shared_fixture() {
        let parsed: Value = serde_json::from_str(VECTORS).expect("shared math vectors parse");
        for vector in parsed["tickMultiplierUpperBounds"]
            .as_array()
            .expect("tick multiplier bounds")
        {
            let elapsed_ms: u64 = vector["elapsedMs"]
                .as_str()
                .expect("elapsed")
                .parse()
                .expect("elapsed parses");
            let expected: u32 = vector["upperBound"]
                .as_str()
                .expect("upper bound")
                .parse()
                .expect("upper bound parses");
            assert_eq!(
                tick_multiplier_upper_bound(elapsed_ms),
                expected,
                "bound differs from the shared implementation at {elapsed_ms}ms"
            );
        }
    }

    #[test]
    fn tick_proof_messages_match_the_shared_fixture() {
        let parsed: Value = serde_json::from_str(VECTORS).expect("shared math vectors parse");
        for vector in parsed["tickProofs"].as_array().expect("tick proofs") {
            let round_id: u64 = vector["roundId"]
                .as_str()
                .expect("round id")
                .parse()
                .expect("round id parses");
            let elapsed_ms: u64 = vector["elapsedMs"]
                .as_str()
                .expect("elapsed")
                .parse()
                .expect("elapsed parses");
            let program_id = Pubkey::new_from_array(as_array32(vector, "programIdHex"));
            let house_pool = Pubkey::new_from_array(as_array32(vector, "housePoolHex"));
            let player = Pubkey::new_from_array(as_array32(vector, "playerHex"));
            let message = tick_proof_message(
                &program_id,
                &house_pool,
                round_id,
                &player,
                vector["cashoutMultiplier"].as_u64().expect("multiplier") as u32,
                elapsed_ms,
            );
            assert_eq!(
                message,
                as_bytes(vector, "messageHex"),
                "tick proof message for round {round_id}"
            );
        }
    }
}

#[cfg(test)]
mod math_property_tests {
    const VECTORS: &str = include_str!("../../../packages/shared/test-vectors/math-vectors.json");

    use super::{
        crash_multiplier_from_digest, max_profit_for_ratio, mint_amount_for_deposit,
        mul_div_floor_u64, payout_lamports, profit_lamports, tick_multiplier_upper_bound,
        withdrawal_amount, MathError, BPS_SCALE_U128, MAX_MULTIPLIER_U32, MULTIPLIER_SCALE_U128,
        ONE_X_U32,
    };

    // The TypeScript side of this money is property tested in
    // packages/shared/test/math-properties.test.ts. These are the same properties stated
    // here, because the program and the engine have to agree lamport for lamport: a
    // disagreement is a bet the engine believes it settled while the chain disagrees, or a
    // crash point the engine cannot reproduce from the seed it was given.
    //
    // The generator is a small xorshift so a failure is reproducible from the seed in the
    // assertion message rather than being a heisenbug.
    struct Rng(u64);

    impl Rng {
        fn new(seed: u64) -> Self {
            Self(seed | 1)
        }

        fn next_u64(&mut self) -> u64 {
            let mut x = self.0;
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            self.0 = x;
            x
        }

        fn range(&mut self, low: u64, high: u64) -> u64 {
            if high <= low {
                return low;
            }
            // a full width range has a span of u64::MAX, and span + 1 would wrap to zero and
            // divide by zero here rather than in the code under test
            let span = high - low;
            if span == u64::MAX {
                return self.next_u64();
            }
            low + self.next_u64() % (span + 1)
        }
    }

    const TRIALS: u64 = 2_000;

    #[test]
    fn the_net_profit_cap_matches_the_shared_fixture() {
        // The client mirrors this cap when it checks a bet before signing. If the two drift,
        // a player fills the form, signs, and has the program refuse the bet, so the value is
        // pinned to the fixture both sides read rather than restated here.
        let parsed: serde_json::Value =
            serde_json::from_str(VECTORS).expect("shared math vectors parse");
        let expected = parsed["riskLimits"]["maxNetProfitBps"]
            .as_u64()
            .expect("maxNetProfitBps is a number");
        assert_eq!(u64::from(crate::state::MAX_NET_PROFIT_BPS), expected);
    }

    #[test]
    fn one_x_pays_back_exactly_what_was_staked() {
        let mut rng = Rng::new(0x5eed_1234_9a1b_0001);
        for trial in 0..TRIALS {
            let amount = rng.range(1, 1_000_000_000_000_000);
            assert_eq!(
                payout_lamports(amount, ONE_X_U32),
                Ok(amount),
                "seed {:#x} trial {trial}",
                rng.0
            );
        }
    }

    #[test]
    fn payouts_truncate_and_never_exceed_the_exact_value() {
        let mut rng = Rng::new(0x5eed_1234_9a1b_0002);
        for trial in 0..TRIALS {
            let amount = rng.range(1, 1_000_000_001);
            let multiplier = rng.range(100, 100_000) as u32;
            let payout = payout_lamports(amount, multiplier).expect("valid multiplier");
            let exact = (amount as u128) * (multiplier as u128);
            // Rounding up would pay a player a lamport the chain will not, which is a bet
            // the engine records as settled and the chain refuses to honour.
            assert_eq!(
                (payout as u128) * MULTIPLIER_SCALE_U128,
                exact - exact % MULTIPLIER_SCALE_U128,
                "seed {:#x} trial {trial}",
                rng.0
            );
        }
    }

    #[test]
    fn profit_follows_the_multiplier() {
        let mut rng = Rng::new(0x5eed_1234_9a1b_0003);
        for trial in 0..TRIALS {
            let amount = rng.range(1, 1_000_000_000_000);
            let multiplier = rng.range(100, 1_000_000) as u32;
            let profit = profit_lamports(amount, multiplier).expect("valid multiplier");
            if multiplier == ONE_X_U32 {
                assert_eq!(profit, 0, "seed {:#x} trial {trial}", rng.0);
            } else {
                assert!(profit > 0, "seed {:#x} trial {trial}", rng.0);
            }
        }
    }

    #[test]
    fn a_multiplier_below_one_x_is_refused_rather_than_rounded() {
        let mut rng = Rng::new(0x5eed_1234_9a1b_0004);
        for trial in 0..TRIALS {
            let amount = rng.range(0, 1_000_000);
            for bad in [0u32, 1, 99] {
                assert_eq!(
                    payout_lamports(amount, bad),
                    Err(MathError::InvalidMultiplier),
                    "seed {:#x} trial {trial}",
                    rng.0
                );
            }
        }
    }

    #[test]
    fn the_tick_bound_is_the_truncated_curve_plus_one_and_never_lower() {
        // Asserting only that the bound sits at or above the curve would pass with the plus
        // one removed, which is the off by one that strands a target sitting exactly on the
        // curve. The value is pinned instead, because the engine mirrors this exactly.
        let mut rng = Rng::new(0x5eed_1234_9a1b_0005);
        for trial in 0..TRIALS {
            let elapsed_ms = rng.range(0, 86_400_000);
            let bound = tick_multiplier_upper_bound(elapsed_ms);
            let seconds = elapsed_ms as f64 / 1_000.0;
            let curve = 100.0 * (0.06 * seconds).exp();
            let expected = if !curve.is_finite() || curve >= MAX_MULTIPLIER_U32 as f64 {
                MAX_MULTIPLIER_U32
            } else {
                (curve as u32).saturating_add(1).min(MAX_MULTIPLIER_U32)
            };
            assert_eq!(bound, expected, "seed {:#x} trial {trial}", rng.0);
            assert!(
                bound >= curve as u32 || curve >= MAX_MULTIPLIER_U32 as f64,
                "seed {:#x} trial {trial}",
                rng.0
            );
        }
    }

    #[test]
    fn the_tick_bound_caps_however_long_the_round_runs() {
        let mut rng = Rng::new(0x5eed_1234_9a1b_0006);
        for trial in 0..TRIALS {
            let elapsed_ms = rng.range(0, 365 * 24 * 60 * 60 * 1_000);
            assert!(
                tick_multiplier_upper_bound(elapsed_ms) <= MAX_MULTIPLIER_U32,
                "seed {:#x} trial {trial}",
                rng.0
            );
        }
    }

    #[test]
    fn a_crash_multiplier_is_always_within_the_protocol_range() {
        let mut rng = Rng::new(0x5eed_1234_9a1b_0007);
        for trial in 0..TRIALS {
            let mut digest = [0u8; 32];
            for byte in digest.iter_mut() {
                *byte = rng.next_u64() as u8;
            }
            let edge = rng.range(1, 2_000) as u16;
            let multiplier = crash_multiplier_from_digest(&digest, edge).expect("valid edge");
            assert!(
                (ONE_X_U32..=MAX_MULTIPLIER_U32).contains(&multiplier),
                "seed {:#x} trial {trial} gave {multiplier}",
                rng.0
            );
        }
    }

    #[test]
    fn a_house_edge_outside_the_range_is_refused() {
        let mut rng = Rng::new(0x5eed_1234_9a1b_0008);
        let digest = [0x11u8; 32];
        for _ in 0..TRIALS {
            for bad in [0u16, 2_001, u16::MAX] {
                assert_eq!(
                    crash_multiplier_from_digest(&digest, bad),
                    Err(MathError::InvalidHouseEdge)
                );
            }
            assert!(crash_multiplier_from_digest(&digest, rng.range(1, 2_000) as u16).is_ok());
        }
    }

    #[test]
    fn floor_division_refuses_a_zero_divisor_and_never_rounds_up() {
        let mut rng = Rng::new(0x5eed_1234_9a1b_0009);
        for trial in 0..TRIALS {
            assert_eq!(
                mul_div_floor_u64(1, 1, 0),
                Err(MathError::DivisionByZero),
                "seed {:#x} trial {trial}",
                rng.0
            );
            // Full width on the left, so the quotient can exceed a u64. The function must
            // refuse that rather than wrap, because a wrapped quotient is a payout that is
            // quietly wrong rather than one that is refused. Refusing is the whole point of
            // the checked arithmetic in here.
            let left = rng.range(0, u64::MAX);
            let right = rng.range(0, 1_000_000);
            let divisor = rng.range(1, 1_000_000);
            let exact = (left as u128) * (right as u128);
            let floor = exact / (divisor as u128);
            match mul_div_floor_u64(left, right, divisor) {
                Ok(result) => {
                    assert!(
                        floor <= u64::MAX as u128,
                        "seed {:#x} trial {trial} returned {result} for a quotient of {floor}",
                        rng.0
                    );
                    assert_eq!(
                        (result as u128) * (divisor as u128),
                        exact - exact % (divisor as u128),
                        "seed {:#x} trial {trial}",
                        rng.0
                    );
                }
                Err(MathError::ArithmeticOverflow) => assert!(
                    floor > u64::MAX as u128,
                    "seed {:#x} trial {trial} refused a quotient of {floor} that fits",
                    rng.0
                ),
                Err(other) => panic!("seed {:#x} trial {trial} gave {other:?}", rng.0),
            }
        }
    }

    #[test]
    fn deposit_and_withdrawal_pricing_are_floors_and_never_overpay() {
        let mut rng = Rng::new(0x5eed_1234_9a1b_000a);
        for trial in 0..TRIALS {
            let deposit = rng.range(1, 1_000_000_000_000);
            let bankroll = rng.range(0, 1_000_000_000_000);
            let supply = rng.range(0, 1_000_000_000_000);
            let minted = mint_amount_for_deposit(deposit, bankroll, supply).expect("valid");
            // an empty bankroll or supply mints one for one, which is the bootstrap case
            if bankroll == 0 || supply == 0 {
                assert_eq!(minted, deposit, "seed {:#x} trial {trial}", rng.0);
            } else {
                let exact = (deposit as u128) * (supply as u128);
                assert_eq!(
                    (minted as u128) * (bankroll as u128),
                    exact - exact % (bankroll as u128),
                    "seed {:#x} trial {trial}",
                    rng.0
                );
            }

            let lp = rng.range(0, 1_000_000_000_000);
            let bankroll = rng.range(0, 1_000_000_000_000);
            let supply = rng.range(0, 1_000_000_000_000);
            let withdrawn = withdrawal_amount(lp, bankroll, supply).expect("valid");
            if bankroll == 0 || supply == 0 {
                assert_eq!(withdrawn, 0, "seed {:#x} trial {trial}", rng.0);
            } else {
                let exact = (lp as u128) * (bankroll as u128);
                assert_eq!(
                    (withdrawn as u128) * (supply as u128),
                    exact - exact % (supply as u128),
                    "seed {:#x} trial {trial}",
                    rng.0
                );
            }
        }
    }

    #[test]
    fn the_payout_ratio_never_exceeds_the_cap() {
        let mut rng = Rng::new(0x5eed_1234_9a1b_000b);
        for trial in 0..TRIALS {
            let staked = rng.range(0, u64::MAX / 2);
            let ratio = rng.range(0, 20_000) as u16;
            let cap = max_profit_for_ratio(staked, ratio).expect("valid");
            // a player cannot take out more than the configured share of the bankroll, and
            // the floor means the cap is never a lamport generous
            let exact = (staked as u128) * (ratio as u128) / (BPS_SCALE_U128 as u128);
            assert!(
                (cap as u128) <= exact + 1,
                "seed {:#x} trial {trial} gave {cap} against {exact}",
                rng.0
            );
        }
    }
}
