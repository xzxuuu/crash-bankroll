use anchor_lang::prelude::*;

declare_id!("73fh9mF4FKCx4jsthBTqmXmkaKVoosProuqmxqq9zEmZ");

pub struct CrashBankrollProgram;

impl anchor_lang::Id for CrashBankrollProgram {
    fn id() -> Pubkey {
        ID
    }
}

pub mod errors;
pub mod events;
pub mod instructions;
pub mod math;
pub mod state;

pub use instructions::bankroll::Deposit;
pub use instructions::bet::PlaceBet;
pub use instructions::cashout::SettleCashout;
pub use instructions::game::{
    CommitGameRound, FinalizeRound, InitializeRoundTiming, MarkCrashed, StartRound, VoidRound,
};
pub use instructions::pause::{SetMaxPayoutRatio, SetPause, SetUnbondingPeriod};
pub use instructions::pool::InitializeHousePool;
pub use instructions::withdrawal::{ClaimWithdrawal, WithdrawBankroll};

pub(crate) use instructions::bankroll::__client_accounts_deposit;
pub(crate) use instructions::bet::__client_accounts_place_bet;
pub(crate) use instructions::cashout::__client_accounts_settle_cashout;
pub(crate) use instructions::game::__client_accounts_commit_game_round;
pub(crate) use instructions::game::__client_accounts_finalize_round;
pub(crate) use instructions::game::__client_accounts_initialize_round_timing;
pub(crate) use instructions::game::__client_accounts_mark_crashed;
pub(crate) use instructions::game::__client_accounts_start_round;
pub(crate) use instructions::game::__client_accounts_void_round;
pub(crate) use instructions::pause::__client_accounts_set_max_payout_ratio;
pub(crate) use instructions::pause::__client_accounts_set_pause;
pub(crate) use instructions::pause::__client_accounts_set_unbonding_period;
pub(crate) use instructions::pool::__client_accounts_initialize_house_pool;
pub(crate) use instructions::withdrawal::__client_accounts_claim_withdrawal;
pub(crate) use instructions::withdrawal::__client_accounts_withdraw_bankroll;

#[program]
pub mod crash_bankroll {
    use super::*;

    pub fn initialize_house_pool(
        ctx: Context<InitializeHousePool>,
        house_edge_bps: u16,
        tick_authority: Pubkey,
    ) -> Result<()> {
        instructions::pool::initialize_house_pool(ctx, house_edge_bps, tick_authority)
    }

    pub fn deposit_bankroll(
        ctx: Context<Deposit>,
        amount: u64,
    ) -> Result<()> {
        instructions::bankroll::deposit_bankroll(ctx, amount)
    }

    pub fn withdraw_bankroll(
        ctx: Context<WithdrawBankroll>,
        lp_amount: u64,
    ) -> Result<()> {
        instructions::withdrawal::withdraw_bankroll(ctx, lp_amount)
    }

    pub fn claim_withdrawal(
        ctx: Context<ClaimWithdrawal>,
    ) -> Result<()> {
        instructions::withdrawal::claim_withdrawal(ctx)
    }

    pub fn place_bet(
        ctx: Context<PlaceBet>,
        round_id: u64,
        amount: u64,
        auto_cashout: u32,
    ) -> Result<()> {
        instructions::bet::place_bet(ctx, round_id, amount, auto_cashout)
    }

    pub fn settle_cashout(
        ctx: Context<SettleCashout>,
        round_id: u64,
        multiplier: u32,
        elapsed_ms: u64,
        tick_proof: [u8; 64],
    ) -> Result<()> {
        instructions::cashout::settle_cashout(
            ctx,
            round_id,
            multiplier,
            elapsed_ms,
            tick_proof,
        )
    }

    pub fn commit_game_round(
        ctx: Context<CommitGameRound>,
        round_id: u64,
        server_hash_commit: [u8; 32],
        client_seed_commit: [u8; 32],
    ) -> Result<()> {
        instructions::game::commit_game_round(
            ctx,
            round_id,
            server_hash_commit,
            client_seed_commit,
        )
    }

    pub fn start_round(
        ctx: Context<StartRound>,
        round_id: u64,
        client_seed: [u8; 32],
    ) -> Result<()> {
        instructions::game::start_round(ctx, round_id, client_seed)
    }

    pub fn mark_crashed(
        ctx: Context<MarkCrashed>,
        round_id: u64,
        crash_multiplier: u32,
    ) -> Result<()> {
        instructions::game::mark_crashed(ctx, round_id, crash_multiplier)
    }

    pub fn initialize_round_timing(
        ctx: Context<InitializeRoundTiming>,
        round_id: u64,
    ) -> Result<()> {
        instructions::game::initialize_round_timing(ctx, round_id)
    }

    pub fn void_round(
        ctx: Context<VoidRound>,
        round_id: u64,
        revealed_seed: [u8; 32],
    ) -> Result<()> {
        instructions::game::void_round(ctx, round_id, revealed_seed)
    }

    pub fn finalize_round(
        ctx: Context<FinalizeRound>,
        round_id: u64,
        revealed_seed: [u8; 32],
    ) -> Result<()> {
        instructions::game::finalize_round(ctx, round_id, revealed_seed)
    }

    pub fn set_pause(
        ctx: Context<SetPause>,
        is_paused: bool,
    ) -> Result<()> {
        instructions::pause::set_pause(ctx, is_paused)
    }

    pub fn set_unbonding_period(
        ctx: Context<SetUnbondingPeriod>,
        unbonding_seconds: i64,
    ) -> Result<()> {
        instructions::pause::set_unbonding_period(ctx, unbonding_seconds)
    }

    pub fn set_max_payout_ratio(
        ctx: Context<SetMaxPayoutRatio>,
        max_payout_ratio_bps: u16,
    ) -> Result<()> {
        instructions::pause::set_max_payout_ratio(ctx, max_payout_ratio_bps)
    }
}
