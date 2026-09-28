use anchor_lang::prelude::*;

#[event]
pub struct PoolInitialized {
    pub authority: Pubkey,
    pub tick_authority: Pubkey,
    pub lp_mint: Pubkey,
    pub house_edge_bps: u16,
}

#[event]
pub struct PoolDeposited {
    pub player: Pubkey,
    pub amount: u64,
    pub lp_minted: u64,
    pub total_sol_staked: u64,
}

#[event]
pub struct WithdrawalRequested {
    pub player: Pubkey,
    pub amount: u64,
    pub unbond_at: i64,
    pub total_queued_withdrawals: u64,
}

#[event]
pub struct WithdrawalClaimed {
    pub player: Pubkey,
    pub amount: u64,
    pub total_queued_withdrawals: u64,
}

#[event]
pub struct BetPlaced {
    pub round_id: u64,
    pub player: Pubkey,
    pub amount: u64,
    pub auto_cashout: u32,
    pub reserved_profit: u64,
}

#[event]
pub struct RoundVoided {
    pub round_id: u64,
    pub authority: Pubkey,
    pub revealed_seed: [u8; 32],
    pub total_wagered: u64,
    pub total_payout: u64,
    pub uncashed_stakes: u64,
    pub grace_ms: i64,
}

#[event]
pub struct CashoutSettled {
    pub round_id: u64,
    pub player: Pubkey,
    pub multiplier: u32,
    pub amount: u64,
    pub payout_lamports: u64,
    pub actual_profit: u64,
    pub elapsed_ms: u64,
}

#[event]
pub struct RoundCommitted {
    pub round_id: u64,
    pub server_hash_commit: [u8; 32],
    pub client_seed_commit: [u8; 32],
}

#[event]
pub struct RoundStarted {
    pub round_id: u64,
    pub client_seed: [u8; 32],
    pub start_slot: u64,
}

#[event]
pub struct RoundCrashed {
    pub round_id: u64,
}

#[event]
pub struct RoundFinalized {
    pub round_id: u64,
    pub revealed_seed: [u8; 32],
    pub crash_multiplier: u32,
    pub total_wagered: u64,
    pub total_payout: u64,
    pub total_cashed_staked: u64,
    pub uncashed_stakes: u64,
}

#[event]
pub struct PauseChanged {
    pub is_paused: bool,
}

#[event]
pub struct MaxPayoutRatioChanged {
    pub previous_bps: u16,
    pub bps: u16,
}

#[event]
pub struct UnbondingPeriodChanged {
    pub previous_unbonding_seconds: i64,
    pub unbonding_seconds: i64,
}
