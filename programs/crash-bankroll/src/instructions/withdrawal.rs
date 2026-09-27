use anchor_lang::prelude::*;
use anchor_lang::system_program::System;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{Mint, Token, TokenAccount};

use crate::errors::CrashBankrollError;
use crate::events::{WithdrawalClaimed, WithdrawalRequested};
use crate::math;
use crate::state::{BankrollVault, HousePool, WithdrawalRequest};

use super::{
    map_math_result, require_vault_solvency, token_burn_cpi, transfer_from_vault,
};

#[derive(Accounts)]
pub struct WithdrawBankroll<'info> {
    #[account(
        mut,
        seeds = [b"house-pool"],
        bump = house_pool.bump
    )]
    pub house_pool: Account<'info, HousePool>,
    #[account(mut, address = house_pool.lp_mint)]
    pub lp_mint: Account<'info, Mint>,
    #[account(mut)]
    pub player: Signer<'info>,
    #[account(
        init_if_needed,
        payer = player,
        associated_token::mint = lp_mint,
        associated_token::authority = player
    )]
    pub player_lp_token_account: Account<'info, TokenAccount>,
    #[account(
        init_if_needed,
        payer = player,
        seeds = [b"withdrawal", house_pool.key().as_ref(), player.key().as_ref()],
        bump,
        space = 8 + WithdrawalRequest::LEN
    )]
    pub withdrawal_request: Account<'info, WithdrawalRequest>,
    #[account(
        mut,
        seeds = [b"house-vault", house_pool.key().as_ref()],
        bump = bankroll_vault.bump
    )]
    pub bankroll_vault: Account<'info, BankrollVault>,
    pub system_program: Program<'info, System>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub rent: Sysvar<'info, Rent>,
}

pub fn withdraw_bankroll(ctx: Context<WithdrawBankroll>, lp_amount: u64) -> Result<()> {
    require!(
        !ctx.accounts.house_pool.is_paused,
        CrashBankrollError::PoolPaused
    );
    require!(
        ctx.accounts.house_pool.unbonding_seconds > 0,
        CrashBankrollError::InvalidUnbondingPeriod
    );
    require!(
        ctx.accounts.withdrawal_request.unbond_at == 0,
        CrashBankrollError::ActiveWithdrawalExists
    );

    require!(lp_amount > 0, CrashBankrollError::InvalidAmount);
    require!(
        lp_amount <= ctx.accounts.player_lp_token_account.amount,
        CrashBankrollError::InvalidAmount
    );
    let amount = map_math_result(math::withdrawal_amount(
        lp_amount,
        ctx.accounts.house_pool.total_sol_staked,
        ctx.accounts.lp_mint.supply,
    ))?;
    require!(amount > 0, CrashBankrollError::InvalidAmount);

    let next_total = ctx
        .accounts
        .house_pool
        .total_sol_staked
        .checked_sub(amount)
        .ok_or_else(|| error!(CrashBankrollError::ArithmeticOverflow))?;
    let unbond_at = Clock::get()?
        .unix_timestamp
        .checked_add(ctx.accounts.house_pool.unbonding_seconds)
        .ok_or_else(|| error!(CrashBankrollError::ArithmeticOverflow))?;
    let next_queued = ctx
        .accounts
        .house_pool
        .total_queued_withdrawals
        .checked_add(amount)
        .ok_or_else(|| error!(CrashBankrollError::ArithmeticOverflow))?;
    map_math_result(math::validate_profit_reserve(
        next_total,
        ctx.accounts.house_pool.active_profit_reserve,
    ))?;
    require_vault_solvency(
        &ctx.accounts.bankroll_vault,
        &ctx.accounts.rent,
        next_total,
        ctx.accounts.house_pool.active_wager_reserve,
        ctx.accounts.house_pool.active_profit_reserve,
        next_queued,
    )?;

    token_burn_cpi(
        &ctx.accounts.lp_mint,
        &ctx.accounts.player_lp_token_account,
        &ctx.accounts.player,
        &ctx.accounts.token_program,
        lp_amount,
    )?;

    ctx.accounts.house_pool.total_sol_staked = next_total;
    ctx.accounts.house_pool.total_queued_withdrawals = next_queued;
    ctx.accounts.withdrawal_request.player = ctx.accounts.player.key();
    ctx.accounts.withdrawal_request.amount = amount;
    ctx.accounts.withdrawal_request.unbond_at = unbond_at;
    ctx.accounts.withdrawal_request.bump = ctx.bumps.withdrawal_request;

    emit!(WithdrawalRequested {
        player: ctx.accounts.player.key(),
        amount,
        unbond_at,
        total_queued_withdrawals: next_queued,
    });

    Ok(())
}

#[derive(Accounts)]
pub struct ClaimWithdrawal<'info> {
    #[account(
        mut,
        seeds = [b"house-pool"],
        bump = house_pool.bump
    )]
    pub house_pool: Account<'info, HousePool>,
    #[account(mut)]
    pub player: Signer<'info>,
    #[account(
        mut,
        seeds = [b"withdrawal", house_pool.key().as_ref(), player.key().as_ref()],
        bump = withdrawal_request.bump,
        close = player,
        has_one = player
    )]
    pub withdrawal_request: Account<'info, WithdrawalRequest>,
    #[account(
        mut,
        seeds = [b"house-vault", house_pool.key().as_ref()],
        bump = bankroll_vault.bump
    )]
    pub bankroll_vault: Account<'info, BankrollVault>,
    pub system_program: Program<'info, System>,
    pub rent: Sysvar<'info, Rent>,
}

pub fn claim_withdrawal(ctx: Context<ClaimWithdrawal>) -> Result<()> {
    let amount = ctx.accounts.withdrawal_request.amount;
    require!(amount > 0, CrashBankrollError::WithdrawalQueueMismatch);
    require!(
        Clock::get()?.unix_timestamp >= ctx.accounts.withdrawal_request.unbond_at,
        CrashBankrollError::WithdrawalNotMature
    );
    let next_queued = ctx
        .accounts
        .house_pool
        .total_queued_withdrawals
        .checked_sub(amount)
        .ok_or_else(|| error!(CrashBankrollError::WithdrawalQueueMismatch))?;

    require_vault_solvency(
        &ctx.accounts.bankroll_vault,
        &ctx.accounts.rent,
        ctx.accounts.house_pool.total_sol_staked,
        ctx.accounts.house_pool.active_wager_reserve,
        ctx.accounts.house_pool.active_profit_reserve,
        next_queued,
    )?;

    ctx.accounts.house_pool.total_queued_withdrawals = next_queued;
    let destination = ctx.accounts.player.to_account_info();
    transfer_from_vault(
        &ctx.accounts.house_pool,
        &ctx.accounts.bankroll_vault,
        &destination,
        &ctx.accounts.system_program,
        amount,
    )?;

    emit!(WithdrawalClaimed {
        player: ctx.accounts.player.key(),
        amount,
        total_queued_withdrawals: next_queued,
    });

    Ok(())
}
