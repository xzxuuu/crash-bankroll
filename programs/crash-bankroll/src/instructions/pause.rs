use anchor_lang::prelude::*;

use crate::errors::CrashBankrollError;
use crate::events::{MaxPayoutRatioChanged, PauseChanged, UnbondingPeriodChanged};
use crate::state::{
    HousePool, MAX_MAX_PAYOUT_RATIO_BPS, MAX_UNBONDING_SECONDS, MIN_MAX_PAYOUT_RATIO_BPS,
    MIN_UNBONDING_SECONDS,
};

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

pub fn set_unbonding_period(
    ctx: Context<SetUnbondingPeriod>,
    unbonding_seconds: i64,
) -> Result<()> {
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

#[derive(Accounts)]
pub struct SetMaxPayoutRatio<'info> {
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

/// The house edge stays fixed for the life of the pool because players deposit
/// against it, but the payout ratio is a risk limit that has to track the size of
/// the bankroll. A pool created with too tight a ratio can never accept a normal
/// bet, and without this it could never be widened. The ratio cannot move while a
/// round is live so that a round's terms cannot change under a player.
pub fn set_max_payout_ratio(
    ctx: Context<SetMaxPayoutRatio>,
    max_payout_ratio_bps: u16,
) -> Result<()> {
    require!(
        (MIN_MAX_PAYOUT_RATIO_BPS..=MAX_MAX_PAYOUT_RATIO_BPS).contains(&max_payout_ratio_bps),
        CrashBankrollError::InvalidPayoutRatio
    );
    require!(
        !ctx.accounts.house_pool.has_active_round,
        CrashBankrollError::ActiveRoundInProgress
    );
    let previous_bps = ctx.accounts.house_pool.max_payout_ratio_bps;
    ctx.accounts.house_pool.max_payout_ratio_bps = max_payout_ratio_bps;
    emit!(MaxPayoutRatioChanged {
        previous_bps,
        bps: max_payout_ratio_bps,
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::DEFAULT_MAX_PAYOUT_RATIO_BPS;

    fn is_allowed(bps: u16) -> bool {
        (MIN_MAX_PAYOUT_RATIO_BPS..=MAX_MAX_PAYOUT_RATIO_BPS).contains(&bps)
    }

    #[test]
    fn payout_ratio_bounds_are_enforced() {
        assert!(is_allowed(MIN_MAX_PAYOUT_RATIO_BPS));
        assert!(is_allowed(MAX_MAX_PAYOUT_RATIO_BPS));
        assert!(is_allowed(DEFAULT_MAX_PAYOUT_RATIO_BPS));
        assert!(!is_allowed(0));
        assert!(!is_allowed(MAX_MAX_PAYOUT_RATIO_BPS + 1));
        assert!(!is_allowed(u16::MAX));
    }

    #[test]
    fn a_wider_ratio_admits_a_bet_a_tight_pool_rejects() {
        // the reason the ratio is adjustable: a small bankroll under the default
        // one percent cap cannot accept a bet that is ordinary once it has grown
        let staked = 300_000_000u64;
        let bet = 10_000_000u64;
        let gross = bet * 200 / 100;
        let ceiling = |bps: u16| -> u64 { (staked * bps as u64) / 10_000 };
        assert!(gross > ceiling(DEFAULT_MAX_PAYOUT_RATIO_BPS));
        assert!(gross <= ceiling(1_000));
        assert!(is_allowed(1_000));
    }
}
