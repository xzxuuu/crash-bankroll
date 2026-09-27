use anchor_lang::prelude::*;

use crate::errors::CrashBankrollError;
use crate::events::{PauseChanged, UnbondingPeriodChanged};
use crate::state::{HousePool, MAX_UNBONDING_SECONDS, MIN_UNBONDING_SECONDS};

#[derive(Accounts)]
pub struct SetPause<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(
        mut,
        seeds = [b"house-pool"],
        bump = house_pool.bump,
        has_one = authority
    )]
    pub house_pool: Account<'info, HousePool>,
}

pub fn set_pause(ctx: Context<SetPause>, is_paused: bool) -> Result<()> {
    require!(
        ctx.accounts.house_pool.authority == ctx.accounts.authority.key(),
        CrashBankrollError::InvalidAuthority
    );
    ctx.accounts.house_pool.is_paused = is_paused;
    emit!(PauseChanged { is_paused });
    Ok(())
}

#[derive(Accounts)]
pub struct SetUnbondingPeriod<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(
        mut,
        seeds = [b"house-pool"],
        bump = house_pool.bump,
        has_one = authority
    )]
    pub house_pool: Account<'info, HousePool>,
}

pub fn set_unbonding_period(ctx: Context<SetUnbondingPeriod>, unbonding_seconds: i64) -> Result<()> {
    require!(
        (MIN_UNBONDING_SECONDS..=MAX_UNBONDING_SECONDS).contains(&unbonding_seconds),
        CrashBankrollError::InvalidUnbondingPeriod
    );
    require!(
        ctx.accounts.house_pool.total_queued_withdrawals == 0,
        CrashBankrollError::WithdrawalQueueMismatch
    );
    let previous = ctx.accounts.house_pool.unbonding_seconds;
    ctx.accounts.house_pool.unbonding_seconds = unbonding_seconds;
    emit!(UnbondingPeriodChanged {
        previous_unbonding_seconds: previous,
        unbonding_seconds,
    });
    Ok(())
}
