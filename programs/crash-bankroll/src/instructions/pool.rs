use anchor_lang::prelude::*;
use anchor_lang::system_program::System;
use anchor_spl::token::{Mint, Token};

use crate::errors::CrashBankrollError;
use crate::events::PoolInitialized;
use crate::state::{
    BankrollVault, HousePool, DEFAULT_MAX_PAYOUT_RATIO_BPS, DEFAULT_UNBONDING_SECONDS,
    HOUSE_EDGE_MAX_BPS, HOUSE_EDGE_MIN_BPS, LP_DECIMALS,
};

pub fn initialize_house_pool(
    ctx: Context<InitializeHousePool>,
    house_edge_bps: u16,
    tick_authority: Pubkey,
) -> Result<()> {
    require!(
        (HOUSE_EDGE_MIN_BPS..=HOUSE_EDGE_MAX_BPS).contains(&house_edge_bps),
        CrashBankrollError::InvalidHouseEdge
    );
    require!(
        tick_authority != Pubkey::default(),
        CrashBankrollError::InvalidAuthority
    );

    let house_pool = &mut ctx.accounts.house_pool;
    house_pool.authority = ctx.accounts.authority.key();
    house_pool.tick_authority = tick_authority;
    house_pool.total_sol_staked = 0;
    house_pool.lp_mint = ctx.accounts.lp_mint.key();
    house_pool.house_edge_bps = house_edge_bps;
    house_pool.max_payout_ratio_bps = DEFAULT_MAX_PAYOUT_RATIO_BPS;
    house_pool.unbonding_seconds = DEFAULT_UNBONDING_SECONDS;
    house_pool.active_wager_reserve = 0;
    house_pool.active_profit_reserve = 0;
    house_pool.total_queued_withdrawals = 0;
    house_pool.next_round_id = 0;
    house_pool.has_active_round = false;
    house_pool.active_round_id = 0;
    house_pool.is_paused = false;
    house_pool.bump = ctx.bumps.house_pool;

    ctx.accounts.bankroll_vault.bump = ctx.bumps.bankroll_vault;

    emit!(PoolInitialized {
        authority: house_pool.authority,
        tick_authority: house_pool.tick_authority,
        lp_mint: house_pool.lp_mint,
        house_edge_bps,
    });

    Ok(())
}

#[derive(Accounts)]
pub struct InitializeHousePool<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    pub program: Program<'info, crate::CrashBankrollProgram>,
    #[account(
        constraint = program.programdata_address()? == Some(program_data.key()) @ CrashBankrollError::InvalidAuthority,
        constraint = program_data.upgrade_authority_address == Some(authority.key()) @ CrashBankrollError::InvalidAuthority
    )]
    pub program_data: Account<'info, ProgramData>,
    #[account(
        init,
        payer = authority,
        seeds = [b"house-pool"],
        bump,
        space = 8 + HousePool::LEN
    )]
    pub house_pool: Account<'info, HousePool>,
    #[account(
        init,
        payer = authority,
        seeds = [b"house-vault", house_pool.key().as_ref()],
        bump,
        space = 8 + BankrollVault::LEN
    )]
    pub bankroll_vault: Account<'info, BankrollVault>,
    #[account(
        init,
        payer = authority,
        seeds = [b"lp-mint", house_pool.key().as_ref()],
        bump,
        mint::decimals = LP_DECIMALS,
        mint::authority = house_pool
    )]
    pub lp_mint: Account<'info, Mint>,
    pub system_program: Program<'info, System>,
    pub token_program: Program<'info, Token>,
    pub rent: Sysvar<'info, Rent>,
}
