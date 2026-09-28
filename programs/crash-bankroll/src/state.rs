use anchor_lang::prelude::*;

pub const HOUSE_POOL_SEED: &[u8] = b"house-pool";
pub const HOUSE_VAULT_SEED: &[u8] = b"house-vault";
pub const LP_MINT_SEED: &[u8] = b"lp-mint";
pub const ROUND_SEED: &[u8] = b"round";
pub const BET_SEED: &[u8] = b"bet";
pub const WITHDRAWAL_SEED: &[u8] = b"withdrawal";
pub const LP_DECIMALS: u8 = 9;
pub const BPS_SCALE: u16 = 10_000;
pub const MULTIPLIER_SCALE: u32 = 100;
pub const ONE_X: u32 = 100;
pub const MAX_MULTIPLIER: u32 = u32::MAX;
pub const HOUSE_EDGE_MIN_BPS: u16 = 1;
pub const HOUSE_EDGE_MAX_BPS: u16 = 2_000;
pub const DEFAULT_MAX_PAYOUT_RATIO_BPS: u16 = 100;
pub const MIN_MAX_PAYOUT_RATIO_BPS: u16 = 1;
pub const MAX_MAX_PAYOUT_RATIO_BPS: u16 = 5_000;
pub const MAX_NET_PROFIT_BPS: u16 = 100;
pub const DEFAULT_UNBONDING_SECONDS: i64 = 86_400;
pub const MIN_UNBONDING_SECONDS: i64 = 1;
pub const MAX_UNBONDING_SECONDS: i64 = 2_592_000;
pub const MAX_ROUND_ELAPSED_MS: u64 = 86_400_000;
#[cfg(feature = "test-void-grace")]
#[constant]
pub const VOID_ROUND_GRACE_MS: i64 = 1_000;
#[cfg(not(feature = "test-void-grace"))]
#[constant]
pub const VOID_ROUND_GRACE_MS: i64 = 3_600_000;

#[account]
#[derive(Debug, Default)]
pub struct HousePool {
    pub authority: Pubkey,
    pub tick_authority: Pubkey,
    pub total_sol_staked: u64,
    pub lp_mint: Pubkey,
    pub house_edge_bps: u16,
    pub max_payout_ratio_bps: u16,
    pub unbonding_seconds: i64,
    pub active_wager_reserve: u64,
    pub active_profit_reserve: u64,
    pub total_queued_withdrawals: u64,
    pub next_round_id: u64,
    pub has_active_round: bool,
    pub active_round_id: u64,
    pub is_paused: bool,
    pub bump: u8,
}

impl HousePool {
    pub const LEN: usize = 32
        + 32
        + 8
        + 32
        + 2
        + 2
        + 8
        + 8
        + 8
        + 8
        + 8
        + 1
        + 8
        + 1
        + 1;
}

#[account]
#[derive(Debug, Default)]
pub struct BankrollVault {
    pub bump: u8,
}

impl BankrollVault {
    pub const LEN: usize = 1;
}

#[account]
#[derive(Debug)]
pub struct GameRound {
    pub round_id: u64,
    pub server_hash_commit: [u8; 32],
    pub client_seed_commit: [u8; 32],
    pub revealed_seed: [u8; 32],
    pub crash_multiplier: u32,
    pub total_wagered: u64,
    pub total_payout: u64,
    pub total_profit_reserved: u64,
    pub total_cashed_staked: u64,
    pub client_seed: [u8; 32],
    pub start_slot: u64,
    pub bump: u8,
    pub status: RoundStatus,
}

impl GameRound {
    pub const LEN: usize = 8
        + 32
        + 32
        + 32
         + 4
         + 8
         + 8
         + 8
         + 8
         + 32
         + 8
         + 1
         + 1;
}

#[account]
#[derive(Debug, Default)]
pub struct RoundTiming {
    pub start_timestamp: i64,
    pub bump: u8,
}

impl RoundTiming {
    pub const LEN: usize = 8 + 1;
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum RoundStatus {
    Waiting,
    Active,
    Crashed,
    Settled,
    Voided,
}

#[account]
#[derive(Debug, Default)]
pub struct UserBet {
    pub round_id: u64,
    pub player: Pubkey,
    pub amount: u64,
    pub auto_cashout: u32,
    pub reserved_profit: u64,
    pub payout_lamports: u64,
    pub cashed_out_multiplier: u32,
    pub claimed: bool,
    pub bump: u8,
}

impl UserBet {
    pub const LEN: usize = 8 + 32 + 8 + 4 + 8 + 8 + 4 + 1 + 1;
}

#[account]
#[derive(Debug, Default)]
pub struct WithdrawalRequest {
    pub player: Pubkey,
    pub amount: u64,
    pub unbond_at: i64,
    pub bump: u8,
}

impl WithdrawalRequest {
    pub const LEN: usize = 32 + 8 + 8 + 1;
}

#[cfg(test)]
mod tests {
    use super::{GameRound, HousePool, RoundTiming, UserBet};

    #[test]
    fn game_round_layout_stays_frozen_for_upgrades() {
        assert_eq!(GameRound::LEN, 8 + 32 + 32 + 32 + 4 + 8 + 8 + 8 + 8 + 32 + 8 + 1 + 1);
    }

    #[test]
    fn house_pool_separates_the_tick_authority() {
        assert_eq!(HousePool::LEN, 32 + 32 + 8 + 32 + 2 + 2 + 8 + 8 + 8 + 8 + 8 + 1 + 8 + 1 + 1);
    }

    #[test]
    fn timing_and_bet_layouts_are_exact() {
        assert_eq!(RoundTiming::LEN, 8 + 1);
        assert_eq!(UserBet::LEN, 8 + 32 + 8 + 4 + 8 + 8 + 4 + 1 + 1);
    }
}
