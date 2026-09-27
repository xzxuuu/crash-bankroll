use anchor_lang::prelude::*;
use anchor_lang::system_program::System;

use crate::errors::CrashBankrollError;
use crate::events::BetPlaced;
use crate::math;
use crate::state::{BankrollVault, GameRound, HousePool, RoundStatus, UserBet};

use super::{map_math_result, transfer_to_vault};

#[derive(Accounts)]
#[instruction(round_id: u64, amount: u64, auto_cashout: u32)]
pub struct PlaceBet<'info> {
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
    #[account(mut, signer)]
    pub player: SystemAccount<'info>,
    #[account(
        init,
        payer = player,
        seeds = [b"bet", round_id.to_le_bytes().as_ref(), player.key().as_ref()],
        bump,
        space = 8 + UserBet::LEN
    )]
    pub user_bet: Account<'info, UserBet>,
    #[account(
        mut,
        seeds = [b"house-vault", house_pool.key().as_ref()],
        bump = bankroll_vault.bump
    )]
    pub bankroll_vault: Account<'info, BankrollVault>,
    pub system_program: Program<'info, System>,
}

pub fn place_bet(
    ctx: Context<PlaceBet>,
    round_id: u64,
    amount: u64,
    auto_cashout: u32,
) -> Result<()> {
    require!(amount > 0, CrashBankrollError::InvalidAmount);
    require!(
        auto_cashout >= crate::state::MULTIPLIER_SCALE,
        CrashBankrollError::InvalidAutoCashout
    );
    require!(
        !ctx.accounts.house_pool.is_paused,
        CrashBankrollError::PoolPaused
    );
    require!(
        ctx.accounts.house_pool.max_payout_ratio_bps <= crate::state::BPS_SCALE,
        CrashBankrollError::InvalidMaxPayoutRatio
    );
    require!(
        ctx.accounts.house_pool.has_active_round
            && ctx.accounts.house_pool.active_round_id == round_id,
        CrashBankrollError::ActiveRoundMismatch
    );
    require!(
        matches!(
            ctx.accounts.round.status,
            RoundStatus::Waiting | RoundStatus::Active
        ),
        CrashBankrollError::InvalidStatus
    );
    require!(
        ctx.accounts.round.round_id == round_id,
        CrashBankrollError::InvalidRoundId
    );

    let gross_payout = map_math_result(math::payout_lamports(amount, auto_cashout))?;
    let profit = map_math_result(math::profit_lamports(amount, auto_cashout))?;
    let max_profit = map_math_result(math::max_profit_for_ratio(
        ctx.accounts.house_pool.total_sol_staked,
        crate::state::MAX_NET_PROFIT_BPS,
    ))?;
    let max_gross_payout = map_math_result(math::max_gross_payout_for_ratio(
        ctx.accounts.house_pool.total_sol_staked,
        ctx.accounts.house_pool.max_payout_ratio_bps,
    ))?;
    require!(
        profit <= max_profit && gross_payout <= max_gross_payout,
        CrashBankrollError::ReserveViolation
    );
    let next_active_profit = ctx
        .accounts
        .house_pool
        .active_profit_reserve
        .checked_add(profit)
        .ok_or_else(|| error!(CrashBankrollError::ArithmeticOverflow))?;
    let next_active_wager = ctx
        .accounts
        .house_pool
        .active_wager_reserve
        .checked_add(amount)
        .ok_or_else(|| error!(CrashBankrollError::ArithmeticOverflow))?;
    map_math_result(math::validate_profit_reserve(
        ctx.accounts.house_pool.total_sol_staked,
        next_active_profit,
    ))?;
    let next_round_wagered = ctx
        .accounts
        .round
        .total_wagered
        .checked_add(amount)
        .ok_or_else(|| error!(CrashBankrollError::ArithmeticOverflow))?;
    let next_round_profit = ctx
        .accounts
        .round
        .total_profit_reserved
        .checked_add(profit)
        .ok_or_else(|| error!(CrashBankrollError::ArithmeticOverflow))?;

    transfer_to_vault(
        &ctx.accounts.player.to_account_info(),
        &ctx.accounts.bankroll_vault,
        &ctx.accounts.system_program,
        amount,
    )?;

    ctx.accounts.house_pool.active_wager_reserve = next_active_wager;
    ctx.accounts.house_pool.active_profit_reserve = next_active_profit;
    ctx.accounts.round.total_wagered = next_round_wagered;
    ctx.accounts.round.total_profit_reserved = next_round_profit;

    ctx.accounts.user_bet.round_id = round_id;
    ctx.accounts.user_bet.player = ctx.accounts.player.key();
    ctx.accounts.user_bet.amount = amount;
    ctx.accounts.user_bet.auto_cashout = auto_cashout;
    ctx.accounts.user_bet.reserved_profit = profit;
    ctx.accounts.user_bet.payout_lamports = 0;
    ctx.accounts.user_bet.cashed_out_multiplier = 0;
    ctx.accounts.user_bet.claimed = false;
    ctx.accounts.user_bet.bump = ctx.bumps.user_bet;

    emit!(BetPlaced {
        round_id,
        player: ctx.accounts.player.key(),
        amount,
        auto_cashout,
        reserved_profit: profit,
    });

    Ok(())
}
