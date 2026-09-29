use anchor_lang::prelude::*;
use anchor_lang::solana_program::sysvar::instructions as instructions_sysvar;
use anchor_lang::system_program::System;
use solana_sdk_ids::ed25519_program;

use crate::errors::CrashBankrollError;
use crate::events::CashoutSettled;
use crate::math;
use crate::state::{
    BankrollVault, GameRound, HousePool, RoundStatus, RoundTiming, UserBet, MAX_ROUND_ELAPSED_MS,
};

use super::{map_math_result, require_vault_solvency, transfer_from_vault};

const TICK_TIMING_TOLERANCE_MS: i64 = 2_000;

fn validate_tick_elapsed(
    elapsed_ms: u64,
    start_timestamp: i64,
    now_timestamp: i64,
) -> Result<()> {
    require!(
        start_timestamp > 0,
        CrashBankrollError::InvalidElapsed
    );
    require!(
        now_timestamp >= start_timestamp,
        CrashBankrollError::InvalidElapsed
    );
    let elapsed_seconds = now_timestamp
        .checked_sub(start_timestamp)
        .ok_or_else(|| error!(CrashBankrollError::InvalidElapsed))?;
    let maximum_elapsed_ms = elapsed_seconds
        .saturating_mul(1_000)
        .saturating_add(TICK_TIMING_TOLERANCE_MS);
    let elapsed_ms = i64::try_from(elapsed_ms)
        .map_err(|_| error!(CrashBankrollError::InvalidElapsed))?;
    require!(
        elapsed_ms <= maximum_elapsed_ms,
        CrashBankrollError::InvalidElapsed
    );
    Ok(())
}

fn validate_tick_verification_instruction(
    data: &[u8],
    authority: &Pubkey,
    message: &[u8],
    signature: &[u8; 64],
) -> Result<()> {
    const PUBLIC_KEY_OFFSET: usize = 16;
    const SIGNATURE_OFFSET: usize = 48;
    const MESSAGE_OFFSET: usize = 112;
    let message_size = u16::try_from(message.len())
        .map_err(|_| error!(CrashBankrollError::InvalidTickProof))?;
    let expected_len = MESSAGE_OFFSET
        .checked_add(message.len())
        .ok_or(error!(CrashBankrollError::InvalidTickProof))?;
    if data.len() != expected_len
        || data[0] != 1
        || data[1] != 0
        || u16::from_le_bytes([data[2], data[3]]) != SIGNATURE_OFFSET as u16
        || u16::from_le_bytes([data[4], data[5]]) != u16::MAX
        || u16::from_le_bytes([data[6], data[7]]) != PUBLIC_KEY_OFFSET as u16
        || u16::from_le_bytes([data[8], data[9]]) != u16::MAX
        || u16::from_le_bytes([data[10], data[11]]) != MESSAGE_OFFSET as u16
        || u16::from_le_bytes([data[12], data[13]]) != message_size
        || u16::from_le_bytes([data[14], data[15]]) != u16::MAX
        || &data[PUBLIC_KEY_OFFSET..SIGNATURE_OFFSET] != authority.as_ref()
        || &data[SIGNATURE_OFFSET..MESSAGE_OFFSET] != signature.as_slice()
        || &data[MESSAGE_OFFSET..] != message
    {
        return Err(error!(CrashBankrollError::InvalidTickProof));
    }
    Ok(())
}

#[derive(Accounts)]
#[instruction(round_id: u64, multiplier: u32, elapsed_ms: u64, tick_proof: [u8; 64])]
pub struct SettleCashout<'info> {
    #[account(
        mut,
        seeds = [b"house-pool"],
        bump = house_pool.bump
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
        bump = round_timing.bump
    )]
    pub round_timing: Account<'info, RoundTiming>,
    #[account(mut)]
    pub player: SystemAccount<'info>,
    #[account(
        mut,
        seeds = [b"bet", round_id.to_le_bytes().as_ref(), player.key().as_ref()],
        bump = user_bet.bump,
        has_one = player
    )]
    pub user_bet: Account<'info, UserBet>,
    #[account(
        mut,
        seeds = [b"house-vault", house_pool.key().as_ref()],
        bump = bankroll_vault.bump
    )]
    pub bankroll_vault: Account<'info, BankrollVault>,
    pub system_program: Program<'info, System>,
    pub rent: Sysvar<'info, Rent>,
    pub clock: Sysvar<'info, Clock>,
    #[account(address = instructions_sysvar::id())]
    pub instruction_sysvar: UncheckedAccount<'info>,
}

pub fn settle_cashout(
    ctx: Context<SettleCashout>,
    round_id: u64,
    multiplier: u32,
    elapsed_ms: u64,
    tick_proof: [u8; 64],
) -> Result<()> {
    require!(
        ctx.accounts.house_pool.has_active_round
            && ctx.accounts.house_pool.active_round_id == round_id,
        CrashBankrollError::ActiveRoundMismatch
    );
    // A round that has crashed has a known, fixed outcome, so a payout that was in
    // flight when it crashed can still be made. It is capped at the crash multiplier
    // below, which means a late cashout is worth exactly what it would have been
    // worth had it landed a moment earlier, and can never take more than the round
    // paid out. Without this, a bet the engine happened not to see before the crash
    // would be silently forfeited.
    let crashed = ctx.accounts.round.status == RoundStatus::Crashed;
    require!(
        ctx.accounts.round.status == RoundStatus::Active || crashed,
        CrashBankrollError::RoundNotActive
    );
    require!(
        ctx.accounts.round.round_id == round_id,
        CrashBankrollError::InvalidRoundId
    );
    require!(
        ctx.accounts.user_bet.round_id == round_id
            && ctx.accounts.user_bet.player == ctx.accounts.player.key(),
        CrashBankrollError::InvalidPlayer
    );
    require!(
        !ctx.accounts.user_bet.claimed,
        CrashBankrollError::BetAlreadyClaimed
    );
    require!(
        ctx.accounts.user_bet.amount > 0,
        CrashBankrollError::InvalidAmount
    );
    require!(
        multiplier >= crate::state::MULTIPLIER_SCALE,
        CrashBankrollError::InvalidAutoCashout
    );
    require!(
        multiplier <= ctx.accounts.user_bet.auto_cashout,
        CrashBankrollError::InvalidAutoCashout
    );
    require!(
        elapsed_ms > 0,
        CrashBankrollError::InvalidElapsed
    );
     require!(
         elapsed_ms <= MAX_ROUND_ELAPSED_MS,
         CrashBankrollError::InvalidElapsed
     );
     validate_tick_elapsed(
         elapsed_ms,
         ctx.accounts.round_timing.start_timestamp,
         ctx.accounts.clock.unix_timestamp,
     )?;

     let house_pool_key = ctx.accounts.house_pool.key();
    let player_key = ctx.accounts.player.key();
    let message = math::tick_proof_message(
        ctx.program_id,
        &house_pool_key,
        round_id,
        &player_key,
        multiplier,
        elapsed_ms,
    );
    let verification_instruction = instructions_sysvar::get_instruction_relative(
        -1,
        &ctx.accounts.instruction_sysvar.to_account_info(),
    )
    .map_err(|_| error!(CrashBankrollError::InvalidTickProof))?;
    require_keys_eq!(
        verification_instruction.program_id,
        ed25519_program::id(),
        CrashBankrollError::InvalidTickProof
    );
    require!(
        verification_instruction.accounts.is_empty(),
        CrashBankrollError::InvalidTickProof
    );
    require!(
        ctx.accounts.house_pool.tick_authority != Pubkey::default(),
        CrashBankrollError::InvalidAuthority
    );
    validate_tick_verification_instruction(
        &verification_instruction.data,
        &ctx.accounts.house_pool.tick_authority,
        &message,
        &tick_proof,
    )?;
    let tick_upper_bound = math::tick_multiplier_upper_bound(elapsed_ms);
    require!(
        multiplier <= tick_upper_bound,
        CrashBankrollError::InvalidTickSemantics
    );
    if crashed {
        // Capping the payout at the outcome is not on its own enough. A bet whose target
        // is above the outcome never reached its target, so the player lost that bet, and
        // letting them take the outcome anyway means the highest target always wins: set
        // a target nothing will reach, wait for the crash, and collect. A target at or
        // below the crash point was genuinely reached on the way there, which is the only
        // thing this window is for.
        require!(
            ctx.accounts.user_bet.auto_cashout <= ctx.accounts.round.crash_multiplier,
            CrashBankrollError::CashoutTargetNotReached
        );
        require!(
            multiplier <= ctx.accounts.round.crash_multiplier,
            CrashBankrollError::CashoutAboveCrash
        );
    }

    let payout = map_math_result(math::payout_lamports(
        ctx.accounts.user_bet.amount,
        multiplier,
    ))?;
    let actual_profit = payout
        .checked_sub(ctx.accounts.user_bet.amount)
        .ok_or_else(|| error!(CrashBankrollError::ArithmeticOverflow))?;
    require!(
        ctx.accounts.house_pool.active_wager_reserve >= ctx.accounts.user_bet.amount,
        CrashBankrollError::ReserveViolation
    );
    require!(
        ctx.accounts.house_pool.active_profit_reserve >= ctx.accounts.user_bet.reserved_profit,
        CrashBankrollError::ReserveViolation
    );
    require!(
        ctx.accounts.round.total_profit_reserved >= ctx.accounts.user_bet.reserved_profit,
        CrashBankrollError::ReserveViolation
    );
    require!(
        ctx.accounts.house_pool.total_sol_staked >= actual_profit,
        CrashBankrollError::ReserveViolation
    );

    let next_wager_reserve = ctx
        .accounts
        .house_pool
        .active_wager_reserve
        .checked_sub(ctx.accounts.user_bet.amount)
        .ok_or_else(|| error!(CrashBankrollError::ReserveViolation))?;
    let next_profit_reserve = ctx
        .accounts
        .house_pool
        .active_profit_reserve
        .checked_sub(ctx.accounts.user_bet.reserved_profit)
        .ok_or_else(|| error!(CrashBankrollError::ReserveViolation))?;
    let next_total = ctx
        .accounts
        .house_pool
        .total_sol_staked
        .checked_sub(actual_profit)
        .ok_or_else(|| error!(CrashBankrollError::ReserveViolation))?;
    map_math_result(math::validate_profit_reserve(
        next_total,
        next_profit_reserve,
    ))?;
    let next_round_cashed = ctx
        .accounts
        .round
        .total_cashed_staked
        .checked_add(ctx.accounts.user_bet.amount)
        .ok_or_else(|| error!(CrashBankrollError::ArithmeticOverflow))?;
    let next_round_payout = ctx
        .accounts
        .round
        .total_payout
        .checked_add(payout)
        .ok_or_else(|| error!(CrashBankrollError::ArithmeticOverflow))?;
    let next_round_profit = ctx
        .accounts
        .round
        .total_profit_reserved
        .checked_sub(ctx.accounts.user_bet.reserved_profit)
        .ok_or_else(|| error!(CrashBankrollError::ReserveViolation))?;

    require_vault_solvency(
        &ctx.accounts.bankroll_vault,
        &ctx.accounts.rent,
        next_total,
        next_wager_reserve,
        next_profit_reserve,
        ctx.accounts.house_pool.total_queued_withdrawals,
    )?;

    ctx.accounts.house_pool.active_wager_reserve = next_wager_reserve;
    ctx.accounts.house_pool.active_profit_reserve = next_profit_reserve;
    ctx.accounts.house_pool.total_sol_staked = next_total;
    ctx.accounts.round.total_cashed_staked = next_round_cashed;
    ctx.accounts.round.total_payout = next_round_payout;
    ctx.accounts.round.total_profit_reserved = next_round_profit;
    ctx.accounts.user_bet.payout_lamports = payout;
    ctx.accounts.user_bet.cashed_out_multiplier = multiplier;
    ctx.accounts.user_bet.claimed = true;

    let destination = ctx.accounts.player.to_account_info();
    transfer_from_vault(
        &ctx.accounts.house_pool,
        &ctx.accounts.bankroll_vault,
        &destination,
        &ctx.accounts.system_program,
        payout,
    )?;

    emit!(CashoutSettled {
        round_id,
        player: ctx.accounts.player.key(),
        multiplier,
        amount: ctx.accounts.user_bet.amount,
        payout_lamports: payout,
        actual_profit,
        elapsed_ms,
    });

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn canonical_instruction_data(
        authority: &Pubkey,
        message: &[u8],
        signature: &[u8; 64],
    ) -> Vec<u8> {
        let mut data = vec![
            1, 0, 48, 0, 255, 255, 16, 0, 255, 255, 112, 0,
        ];
        data.extend_from_slice(&(message.len() as u16).to_le_bytes());
        data.extend_from_slice(&[255, 255]);
        data.extend_from_slice(authority.as_ref());
        data.extend_from_slice(signature);
        data.extend_from_slice(message);
        data
    }

    #[test]
    fn accepts_canonical_ed25519_verification_data() {
        let authority = Pubkey::new_unique();
        let message = b"sol-crash:tick-proof:v1";
        let signature = [7u8; 64];
        let data = canonical_instruction_data(&authority, message, &signature);
        assert!(validate_tick_verification_instruction(&data, &authority, message, &signature).is_ok());
    }

    #[test]
    fn timing_bound_rejects_future_elapsed_values() {
        assert!(validate_tick_elapsed(1_000, 100, 101).is_ok());
        assert!(validate_tick_elapsed(3_000, 100, 101).is_ok());
        assert!(validate_tick_elapsed(3_001, 100, 101).is_err());
        assert!(validate_tick_elapsed(1_000, 0, 101).is_err());
        assert!(validate_tick_elapsed(1_000, 101, 100).is_err());
    }

    #[test]
    fn rejects_noncanonical_ed25519_verification_data() {
        let authority = Pubkey::new_unique();
        let message = b"sol-crash:tick-proof:v1";
        let signature = [7u8; 64];
        let mut data = canonical_instruction_data(&authority, message, &signature);
        data[0] = 2;
        assert!(validate_tick_verification_instruction(&data, &authority, message, &signature).is_err());
    }
}
