pub mod bankroll;
pub mod bet;
pub mod cashout;
pub mod game;
pub mod pause;
pub mod pool;
pub mod withdrawal;

use anchor_lang::prelude::*;
use anchor_lang::system_program;
use anchor_spl::token;

use crate::errors::CrashBankrollError;
use crate::math::MathError;
use crate::state::{BankrollVault, HousePool};

pub(crate) fn map_math_result<T>(
    result: std::result::Result<T, MathError>,
) -> Result<T> {
    result.map_err(|error| {
        let mapped_error = match error {
            MathError::InvalidHouseEdge => CrashBankrollError::InvalidHouseEdge,
            MathError::InvalidMultiplier => CrashBankrollError::InvalidAutoCashout,
            MathError::AccountingUnderflow => CrashBankrollError::ReserveViolation,
            _ => CrashBankrollError::ArithmeticOverflow,
        };
        error!(mapped_error)
    })
}

pub(crate) fn transfer_to_vault<'info>(
    player: &AccountInfo<'info>,
    vault: &Account<'info, BankrollVault>,
    system_program_account: &Program<'info, System>,
    amount: u64,
) -> Result<()> {
    let cpi_accounts = system_program::Transfer {
        from: player.clone(),
        to: vault.to_account_info(),
    };
    let cpi_context = CpiContext::new(
        system_program_account.to_account_info(),
        cpi_accounts,
    );
    system_program::transfer(cpi_context, amount)
}

pub(crate) fn transfer_from_vault<'info>(
    _house_pool: &Account<'info, HousePool>,
    vault: &Account<'info, BankrollVault>,
    destination: &AccountInfo<'info>,
    _system_program_account: &Program<'info, System>,
    amount: u64,
) -> Result<()> {
    let vault_account = vault.to_account_info();
    let mut vault_lamports = vault_account.try_borrow_mut_lamports()?;
    let mut destination_lamports = destination.try_borrow_mut_lamports()?;
    let next_vault_lamports = (*vault_lamports)
        .checked_sub(amount)
        .ok_or_else(|| error!(CrashBankrollError::InsufficientVaultLiquidity))?;
    let next_destination_lamports = (*destination_lamports)
        .checked_add(amount)
        .ok_or_else(|| error!(CrashBankrollError::ArithmeticOverflow))?;
    **vault_lamports = next_vault_lamports;
    **destination_lamports = next_destination_lamports;
    Ok(())
}

pub(crate) fn require_vault_solvency(
    vault: &Account<'_, BankrollVault>,
    rent: &Rent,
    total_sol_staked: u64,
    active_wager_reserve: u64,
    active_profit_reserve: u64,
    queued_withdrawals: u64,
) -> Result<()> {
    let data_len = vault.to_account_info().try_data_len()?;
    let rent_reserve = rent.minimum_balance(data_len);
    let required = total_sol_staked
        .checked_add(active_wager_reserve)
        .and_then(|value| value.checked_add(queued_withdrawals))
        .and_then(|value| value.checked_add(rent_reserve))
        .ok_or_else(|| error!(CrashBankrollError::ArithmeticOverflow))?;
    if active_profit_reserve > total_sol_staked {
        return Err(error!(CrashBankrollError::ReserveViolation));
    }
    if vault.to_account_info().lamports() < required {
        return Err(error!(CrashBankrollError::InsufficientVaultLiquidity));
    }
    Ok(())
}

pub(crate) fn transfer_lamports_from_player<'info>(
    player: &Signer<'info>,
    vault: &Account<'info, BankrollVault>,
    system_program_account: &Program<'info, System>,
    amount: u64,
) -> Result<()> {
    transfer_to_vault(
        &player.to_account_info(),
        vault,
        system_program_account,
        amount
    )
}

pub(crate) fn token_mint_cpi<'info>(
    house_pool: &Account<'info, HousePool>,
    lp_mint: &Account<'info, token::Mint>,
    destination: &Account<'info, token::TokenAccount>,
    token_program_account: &Program<'info, token::Token>,
    amount: u64,
) -> Result<()> {
    let bump = [house_pool.bump];
    let signer_seeds: &[&[&[u8]]] = &[&[b"house-pool".as_ref(), bump.as_slice()]];
    let cpi_accounts = token::MintTo {
        mint: lp_mint.to_account_info(),
        to: destination.to_account_info(),
        authority: house_pool.to_account_info(),
    };
    let cpi_context = CpiContext::new(
        token_program_account.to_account_info(),
        cpi_accounts,
    )
    .with_signer(signer_seeds);
    token::mint_to(cpi_context, amount)
}

pub(crate) fn token_burn_cpi<'info>(
    lp_mint: &Account<'info, token::Mint>,
    source: &Account<'info, token::TokenAccount>,
    player: &Signer<'info>,
    token_program_account: &Program<'info, token::Token>,
    amount: u64,
) -> Result<()> {
    let cpi_accounts = token::Burn {
        mint: lp_mint.to_account_info(),
        from: source.to_account_info(),
        authority: player.to_account_info(),
    };
    let cpi_context = CpiContext::new(
        token_program_account.to_account_info(),
        cpi_accounts,
    );
    token::burn(cpi_context, amount)
}
