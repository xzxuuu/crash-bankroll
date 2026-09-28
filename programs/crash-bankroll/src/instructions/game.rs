use anchor_lang::prelude::*;
use anchor_lang::system_program::System;

use crate::errors::CrashBankrollError;
use crate::events::{
    RoundCommitted, RoundCrashed, RoundFinalized, RoundStarted, RoundVoided,
};
use crate::math;
use crate::state::{
    GameRound, HousePool, RoundStatus, RoundTiming, VOID_ROUND_GRACE_MS,
};

use super::map_math_result;

#[derive(Accounts)]
#[instruction(
    round_id: u64,
    server_hash_commit: [u8; 32],
    client_seed_commit: [u8; 32]
)]
pub struct CommitGameRound<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(
        mut,
        seeds = [b"house-pool"],
        bump = house_pool.bump,
        has_one = authority
    )]
    pub house_pool: Account<'info, HousePool>,
    #[account(
        init,
        payer = authority,
        seeds = [b"round", round_id.to_le_bytes().as_ref()],
        bump,
        space = 8 + GameRound::LEN
    )]
    pub round: Account<'info, GameRound>,
    pub system_program: Program<'info, System>,
}

pub fn commit_game_round(
    ctx: Context<CommitGameRound>,
    round_id: u64,
    server_hash_commit: [u8; 32],
    client_seed_commit: [u8; 32],
) -> Result<()> {
    require!(
        !ctx.accounts.house_pool.is_paused,
        CrashBankrollError::PoolPaused
    );
    require!(
        !ctx.accounts.house_pool.has_active_round,
        CrashBankrollError::RoundAlreadyActive
    );
    require!(
        round_id == ctx.accounts.house_pool.next_round_id,
        CrashBankrollError::InvalidRoundId
    );
    let next_round_id = ctx
        .accounts
        .house_pool
        .next_round_id
        .checked_add(1)
        .ok_or_else(|| error!(CrashBankrollError::ArithmeticOverflow))?;

    let round = &mut ctx.accounts.round;
    round.round_id = round_id;
    round.server_hash_commit = server_hash_commit;
    round.client_seed_commit = client_seed_commit;
    round.revealed_seed = [0u8; 32];
    round.crash_multiplier = 0;
    round.total_wagered = 0;
    round.total_payout = 0;
    round.total_profit_reserved = 0;
     round.total_cashed_staked = 0;
     round.client_seed = [0u8; 32];
     round.start_slot = 0;
     round.bump = ctx.bumps.round;
     round.status = RoundStatus::Waiting;
    ctx.accounts.house_pool.next_round_id = next_round_id;
    ctx.accounts.house_pool.has_active_round = true;
    ctx.accounts.house_pool.active_round_id = round_id;

    emit!(RoundCommitted {
        round_id,
        server_hash_commit,
        client_seed_commit,
    });

    Ok(())
}

#[derive(Accounts)]
#[instruction(round_id: u64, client_seed: [u8; 32])]
pub struct StartRound<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(
        mut,
        seeds = [b"house-pool"],
        bump = house_pool.bump,
        has_one = authority
    )]
    pub house_pool: Account<'info, HousePool>,
    #[account(
        mut,
        seeds = [b"round", round_id.to_le_bytes().as_ref()],
        bump = round.bump
    )]
    pub round: Account<'info, GameRound>,
    #[account(
        init,
        payer = authority,
        seeds = [b"round-timing", round_id.to_le_bytes().as_ref()],
        bump,
        space = 8 + RoundTiming::LEN
    )]
    pub round_timing: Account<'info, RoundTiming>,
    pub system_program: Program<'info, System>,
    pub clock: Sysvar<'info, Clock>,
}

pub fn start_round(
    ctx: Context<StartRound>,
    round_id: u64,
    client_seed: [u8; 32],
) -> Result<()> {
    require!(
        !ctx.accounts.house_pool.is_paused,
        CrashBankrollError::PoolPaused
    );
    require!(
        ctx.accounts.house_pool.has_active_round
            && ctx.accounts.house_pool.active_round_id == round_id,
        CrashBankrollError::ActiveRoundMismatch
    );
    require!(
        ctx.accounts.round.status == RoundStatus::Waiting,
        CrashBankrollError::RoundNotWaiting
    );
    require!(
        ctx.accounts.round.round_id == round_id,
        CrashBankrollError::InvalidRoundId
    );
    require!(
        client_seed != [0u8; 32],
        CrashBankrollError::InvalidClientSeed
    );
    require!(
        math::sha256_bytes(&client_seed) == ctx.accounts.round.client_seed_commit,
        CrashBankrollError::InvalidClientSeed
    );
    let start_slot = ctx.accounts.clock.slot;
    let start_timestamp = ctx.accounts.clock.unix_timestamp;
    require!(
        start_timestamp > 0,
        CrashBankrollError::InvalidElapsed
    );
    ctx.accounts.round.client_seed = client_seed;
    ctx.accounts.round.start_slot = start_slot;
    ctx.accounts.round_timing.start_timestamp = start_timestamp;
    ctx.accounts.round_timing.bump = ctx.bumps.round_timing;
    ctx.accounts.round.status = RoundStatus::Active;
    ctx.accounts.house_pool.has_active_round = true;
    ctx.accounts.house_pool.active_round_id = round_id;

    emit!(RoundStarted {
        round_id,
        client_seed,
        start_slot,
    });

    Ok(())
}

#[derive(Accounts)]
#[instruction(round_id: u64)]
pub struct InitializeRoundTiming<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(
        mut,
        seeds = [b"house-pool"],
        bump = house_pool.bump,
        has_one = authority
    )]
    pub house_pool: Account<'info, HousePool>,
    #[account(
        seeds = [b"round", round_id.to_le_bytes().as_ref()],
        bump = round.bump
    )]
    pub round: Account<'info, GameRound>,
    #[account(
        init,
        payer = authority,
        seeds = [b"round-timing", round_id.to_le_bytes().as_ref()],
        bump,
        space = 8 + RoundTiming::LEN
    )]
    pub round_timing: Account<'info, RoundTiming>,
    pub system_program: Program<'info, System>,
    pub clock: Sysvar<'info, Clock>,
}

pub fn initialize_round_timing(
    ctx: Context<InitializeRoundTiming>,
    round_id: u64,
) -> Result<()> {
    require!(
        ctx.accounts.house_pool.has_active_round
            && ctx.accounts.house_pool.active_round_id == round_id,
        CrashBankrollError::ActiveRoundMismatch
    );
    require!(
        ctx.accounts.round.status == RoundStatus::Active,
        CrashBankrollError::RoundNotActive
    );
    require!(
        ctx.accounts.clock.unix_timestamp > 0,
        CrashBankrollError::InvalidElapsed
    );
    ctx.accounts.round_timing.start_timestamp = ctx.accounts.clock.unix_timestamp;
    ctx.accounts.round_timing.bump = ctx.bumps.round_timing;
    Ok(())
}

#[derive(Accounts)]
#[instruction(round_id: u64)]
pub struct MarkCrashed<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(
        seeds = [b"house-pool"],
        bump = house_pool.bump,
        has_one = authority
    )]
    pub house_pool: Account<'info, HousePool>,
    #[account(
        mut,
        seeds = [b"round", round_id.to_le_bytes().as_ref()],
        bump = round.bump
    )]
    pub round: Account<'info, GameRound>,
}

pub fn mark_crashed(ctx: Context<MarkCrashed>, round_id: u64, crash_multiplier: u32) -> Result<()> {
    require!(
        ctx.accounts.house_pool.has_active_round
            && ctx.accounts.house_pool.active_round_id == round_id,
        CrashBankrollError::ActiveRoundMismatch
    );
    require!(
        ctx.accounts.round.status == RoundStatus::Active,
        CrashBankrollError::RoundNotActive
    );
    require!(
        ctx.accounts.round.round_id == round_id,
        CrashBankrollError::InvalidRoundId
    );
    require!(
        crash_multiplier >= crate::state::ONE_X,
        CrashBankrollError::InvalidStatus
    );
    ctx.accounts.round.status = RoundStatus::Crashed;
    // The crash point is published here, not at commit, because publishing it earlier
    // would hand the outcome to players while the round is still open. Once the round
    // has crashed no further bets are accepted, so this is the point at which the
    // outcome may become public, and it is what a cashout arriving after the crash is
    // capped at. finalize recomputes the outcome from the seed and refuses to settle if
    // this does not match, so the announced point cannot be used to overpay.
    ctx.accounts.round.crash_multiplier = crash_multiplier;

    emit!(RoundCrashed { round_id });

    Ok(())
}

#[derive(Accounts)]
#[instruction(round_id: u64, revealed_seed: [u8; 32])]
pub struct FinalizeRound<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(
        mut,
        seeds = [b"house-pool"],
        bump = house_pool.bump,
        has_one = authority
    )]
    pub house_pool: Account<'info, HousePool>,
    #[account(
        mut,
        seeds = [b"round", round_id.to_le_bytes().as_ref()],
        bump = round.bump
    )]
    pub round: Account<'info, GameRound>,
    pub previous_round: Option<Account<'info, GameRound>>,
}

/// Authority-only recovery for a round that can never be settled, for example when the
/// engine that committed it lost its server seed. The grace period keeps a merely stalled
/// engine safe, and revealing the committed seed keeps the seed chain verifiable.
#[derive(Accounts)]
#[instruction(round_id: u64, revealed_seed: [u8; 32])]
pub struct VoidRound<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(
        mut,
        seeds = [b"house-pool"],
        bump = house_pool.bump,
        has_one = authority
    )]
    pub house_pool: Account<'info, HousePool>,
    #[account(
        mut,
        seeds = [b"round", round_id.to_le_bytes().as_ref()],
        bump = round.bump
    )]
    pub round: Account<'info, GameRound>,
    #[account(
        seeds = [b"round-timing", round_id.to_le_bytes().as_ref()],
        bump
    )]
    pub round_timing: UncheckedAccount<'info>,
    pub clock: Sysvar<'info, Clock>,
}

fn void_grace_ms(now_timestamp: i64, start_timestamp: i64) -> Result<i64> {
    require!(start_timestamp > 0, CrashBankrollError::InvalidElapsed);
    let elapsed_ms = now_timestamp
        .checked_sub(start_timestamp)
        .ok_or_else(|| error!(CrashBankrollError::InvalidElapsed))?;
    let grace_ms = elapsed_ms
        .checked_mul(1_000)
        .ok_or_else(|| error!(CrashBankrollError::ArithmeticOverflow))?;
    require!(
        grace_ms >= VOID_ROUND_GRACE_MS,
        CrashBankrollError::VoidGracePeriodActive
    );
    Ok(grace_ms)
}

pub fn void_round(ctx: Context<VoidRound>, round_id: u64, revealed_seed: [u8; 32]) -> Result<()> {
    require!(
        ctx.accounts.house_pool.has_active_round
            && ctx.accounts.house_pool.active_round_id == round_id,
        CrashBankrollError::ActiveRoundMismatch
    );
    require!(
        ctx.accounts.round.round_id == round_id,
        CrashBankrollError::InvalidRoundId
    );
    require!(
        matches!(
            ctx.accounts.round.status,
            RoundStatus::Waiting | RoundStatus::Active | RoundStatus::Crashed
        ),
        CrashBankrollError::InvalidStatus
    );
    require!(
        math::sha256_bytes(&revealed_seed) == ctx.accounts.round.server_hash_commit,
        CrashBankrollError::InvalidCommitment
    );

    // A round that was committed but never started has no timing to measure against, and
    // a round that has already crashed is closed to further bets. Neither exposes player
    // funds, so both are voidable without waiting out a grace period. This is what lets an
    // operator reclaim a round the engine announced a crash point for but can never settle,
    // such as a crash point the seed does not produce, without stalling the pool.
    let timing_data = ctx.accounts.round_timing.try_borrow_data()?;
    let start_timestamp = if timing_data.len() == 8 + RoundTiming::LEN {
        i64::from_le_bytes(
            timing_data[8..16]
                .try_into()
                .map_err(|_| error!(CrashBankrollError::InvalidElapsed))?,
        )
    } else {
        0
    };
    let closable_without_grace = (ctx.accounts.round.status == RoundStatus::Waiting
        && start_timestamp <= 0)
        || ctx.accounts.round.status == RoundStatus::Crashed;
    if closable_without_grace {
        require!(
            ctx.accounts.round.total_wagered == 0 && ctx.accounts.round.total_cashed_staked == 0,
            CrashBankrollError::VoidHasWagers
        );
    }
    let grace_ms = if closable_without_grace {
        VOID_ROUND_GRACE_MS
    } else {
        void_grace_ms(ctx.accounts.clock.unix_timestamp, start_timestamp)?
    };

    let mut total_sol_staked = ctx.accounts.house_pool.total_sol_staked;
    let mut active_wager_reserve = ctx.accounts.house_pool.active_wager_reserve;
    let mut active_profit_reserve = ctx.accounts.house_pool.active_profit_reserve;
    let uncashed_stakes = map_math_result(math::apply_finalize_accounting(
        &mut total_sol_staked,
        &mut active_wager_reserve,
        &mut active_profit_reserve,
        ctx.accounts.round.total_wagered,
        ctx.accounts.round.total_cashed_staked,
        ctx.accounts.round.total_profit_reserved,
    ))?;
    map_math_result(math::validate_profit_reserve(
        total_sol_staked,
        active_profit_reserve,
    ))?;

    ctx.accounts.house_pool.total_sol_staked = total_sol_staked;
    ctx.accounts.house_pool.active_wager_reserve = active_wager_reserve;
    ctx.accounts.house_pool.active_profit_reserve = active_profit_reserve;
    ctx.accounts.round.total_profit_reserved = 0;
    ctx.accounts.round.revealed_seed = revealed_seed;
    ctx.accounts.round.crash_multiplier = 0;
    ctx.accounts.round.status = RoundStatus::Voided;
    ctx.accounts.house_pool.has_active_round = false;
    ctx.accounts.house_pool.active_round_id = 0;

    emit!(RoundVoided {
        round_id,
        authority: ctx.accounts.authority.key(),
        revealed_seed,
        total_wagered: ctx.accounts.round.total_wagered,
        total_payout: ctx.accounts.round.total_payout,
        uncashed_stakes,
        grace_ms,
    });

    Ok(())
}

pub fn finalize_round(
    ctx: Context<FinalizeRound>,
    round_id: u64,
    revealed_seed: [u8; 32],
) -> Result<()> {
    require!(
        ctx.accounts.house_pool.has_active_round
            && ctx.accounts.house_pool.active_round_id == round_id,
        CrashBankrollError::ActiveRoundMismatch
    );
    require!(
        ctx.accounts.round.status == RoundStatus::Crashed,
        CrashBankrollError::RoundNotCrashed
    );
    require!(
        ctx.accounts.round.round_id == round_id,
        CrashBankrollError::InvalidRoundId
    );
    require!(
        math::sha256_bytes(&revealed_seed) == ctx.accounts.round.server_hash_commit,
        CrashBankrollError::InvalidCommitment
    );

    if round_id == 0 {
        require!(
            ctx.accounts.previous_round.is_none(),
            CrashBankrollError::InvalidPreviousRound
        );
    } else {
        let previous_id = round_id
            .checked_sub(1)
            .ok_or_else(|| error!(CrashBankrollError::InvalidRoundId))?;
        let previous = ctx
            .accounts
            .previous_round
            .as_ref()
            .ok_or_else(|| error!(CrashBankrollError::InvalidPreviousRound))?;
        let previous_seed = previous_id.to_le_bytes();
        let (expected_previous, _) = Pubkey::find_program_address(
            &[b"round", previous_seed.as_ref()],
            ctx.program_id,
        );
        require_keys_eq!(
            previous.key(),
            expected_previous,
            CrashBankrollError::InvalidPreviousRound
        );
        require!(
            previous.round_id == previous_id
                && matches!(
                    previous.status,
                    RoundStatus::Settled | RoundStatus::Voided
                ),
            CrashBankrollError::PreviousRoundNotSettled
        );
        require!(
            math::seed_chain_matches(&previous.revealed_seed, &revealed_seed),
            CrashBankrollError::SeedChainMismatch
        );
    }

    let digest = map_math_result(math::hmac_outcome_digest(
        &revealed_seed,
        round_id,
        &ctx.accounts.round.client_seed,
    ))?;
    let crash_multiplier = map_math_result(math::crash_multiplier_from_digest(
        &digest,
        ctx.accounts.house_pool.house_edge_bps,
    ))?;

    // The crash point the engine announced has to be the one the seed produces. This
    // is what makes a late cashout capped at that point meaningful, and it also means
    // the engine cannot announce a crash other than the one it settles.
    require!(
        ctx.accounts.round.crash_multiplier == crash_multiplier,
        CrashBankrollError::CrashMultiplierMismatch
    );

    require!(
        ctx.accounts.round.total_cashed_staked <= ctx.accounts.round.total_wagered,
        CrashBankrollError::VaultAccountingMismatch
    );
    require!(
        ctx.accounts.round.total_payout >= ctx.accounts.round.total_cashed_staked,
        CrashBankrollError::VaultAccountingMismatch
    );

    let mut total_sol_staked = ctx.accounts.house_pool.total_sol_staked;
    let mut active_wager_reserve = ctx.accounts.house_pool.active_wager_reserve;
    let mut active_profit_reserve = ctx.accounts.house_pool.active_profit_reserve;
    let remaining_profit_reserved = ctx.accounts.round.total_profit_reserved;
    let uncashed_stakes = map_math_result(math::apply_finalize_accounting(
        &mut total_sol_staked,
        &mut active_wager_reserve,
        &mut active_profit_reserve,
        ctx.accounts.round.total_wagered,
        ctx.accounts.round.total_cashed_staked,
        remaining_profit_reserved,
    ))?;
    map_math_result(math::validate_profit_reserve(
        total_sol_staked,
        active_profit_reserve,
    ))?;

    ctx.accounts.house_pool.total_sol_staked = total_sol_staked;
    ctx.accounts.house_pool.active_wager_reserve = active_wager_reserve;
    ctx.accounts.house_pool.active_profit_reserve = active_profit_reserve;
    ctx.accounts.round.total_profit_reserved = 0;
    ctx.accounts.round.revealed_seed = revealed_seed;
    ctx.accounts.round.crash_multiplier = crash_multiplier;
    ctx.accounts.round.status = RoundStatus::Settled;
    ctx.accounts.house_pool.has_active_round = false;
    ctx.accounts.house_pool.active_round_id = 0;

    emit!(RoundFinalized {
        round_id,
        revealed_seed,
        crash_multiplier,
        total_wagered: ctx.accounts.round.total_wagered,
        total_payout: ctx.accounts.round.total_payout,
        total_cashed_staked: ctx.accounts.round.total_cashed_staked,
        uncashed_stakes,
    });

    Ok(())

}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn void_grace_period_maths_rejects_a_recent_round() {
        let start_timestamp = 1_000;
        assert!(void_grace_ms(start_timestamp, start_timestamp).is_err());
        assert!(
            void_grace_ms(start_timestamp + (VOID_ROUND_GRACE_MS / 1_000) - 1, start_timestamp)
                .is_err()
        );
        assert!(
            void_grace_ms(start_timestamp + (VOID_ROUND_GRACE_MS / 1_000), start_timestamp).is_ok()
        );
        assert!(void_grace_ms(start_timestamp + 10_000, start_timestamp).is_ok());
    }
}
