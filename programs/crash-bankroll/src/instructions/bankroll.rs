use anchor_lang::prelude::*;
use anchor_lang::system_program::System;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{Mint, Token, TokenAccount};

use crate::errors::CrashBankrollError;
use crate::events::PoolDeposited;
use crate::math;
use crate::state::{BankrollVault, HousePool};

use super::{
    map_math_result, token_mint_cpi, transfer_lamports_from_player,
};

#[derive(Accounts)]
pub struct Deposit<'info> {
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

pub fn deposit_bankroll(ctx: Context<Deposit>, amount: u64) -> Result<()> {
    require!(amount > 0, CrashBankrollError::InvalidAmount);
    require!(
        !ctx.accounts.house_pool.is_paused,
        CrashBankrollError::PoolPaused
    );

    let lp_supply = ctx.accounts.lp_mint.supply;
    let old_total = ctx.accounts.house_pool.total_sol_staked;
    let lp_minted = map_math_result(math::mint_amount_for_deposit(
        amount,
        old_total,
        lp_supply,
    ))?;
    require!(lp_minted > 0, CrashBankrollError::InvalidAmount);
    let new_total = old_total
        .checked_add(amount)
        .ok_or_else(|| error!(CrashBankrollError::ArithmeticOverflow))?;

    transfer_lamports_from_player(
        &ctx.accounts.player,
        &ctx.accounts.bankroll_vault,
        &ctx.accounts.system_program,
        amount,
    )?;
    ctx.accounts.house_pool.total_sol_staked = new_total;

    token_mint_cpi(
        &ctx.accounts.house_pool,
        &ctx.accounts.lp_mint,
        &ctx.accounts.player_lp_token_account,
        &ctx.accounts.token_program,
        lp_minted,
    )?;

    emit!(PoolDeposited {
        player: ctx.accounts.player.key(),
        amount,
        lp_minted,
        total_sol_staked: new_total,
    });

    Ok(())
}
