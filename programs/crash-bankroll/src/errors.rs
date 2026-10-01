use anchor_lang::prelude::*;

#[error_code]
pub enum CrashBankrollError {
    InvalidAuthority,
    InvalidHouseEdge,
    InvalidMaxPayoutRatio,
    InvalidUnbondingPeriod,
    InvalidAmount,
    InvalidAutoCashout,
    ArithmeticOverflow,
    BankrollAccountingMismatch,
    InvalidMint,
    PoolPaused,
    InvalidRound,
    InvalidRoundId,
    RoundNotWaiting,
    RoundNotActive,
    RoundNotCrashed,
    RoundAlreadySettled,
    InvalidCommitment,
    InvalidPreviousRound,
    PreviousRoundNotSettled,
    SeedChainMismatch,
    InvalidTickProof,
    InvalidElapsed,
    BetAlreadyClaimed,
    InvalidPlayer,
    ReserveViolation,
    ActiveWithdrawalExists,
    WithdrawalNotMature,
    WithdrawalQueueMismatch,
    InsufficientVaultLiquidity,
    VaultAccountingMismatch,
    InvalidStatus,
    RoundAlreadyActive,
    ActiveRoundMismatch,
    InvalidClientSeed,
    InvalidTickSemantics,
    InvalidPayoutRatio,
    ActiveRoundInProgress,
    CashoutAboveCrash,
    CashoutTargetNotReached,
    CrashMultiplierMismatch,
    VoidGracePeriodActive,
    VoidHasWagers,
}

#[cfg(test)]
mod error_surface_tests {
    use std::collections::BTreeSet;

    /// Declared but never raised anywhere in the program.
    ///
    /// These are reachable from no instruction, so nothing can ever be returned to a client
    /// in their place. They are kept because removing one renumbers every variant declared
    /// after it, and an error code that a client decodes by number is a public interface
    /// whether or not this repository decodes one itself. The list is here so that "kept on
    /// purpose" is written down, and so a variant added later without a matching raise fails
    /// rather than joining the set by accident.
    const RESERVED: &[&str] = &[
        "BankrollAccountingMismatch",
        "InvalidMint",
        "InvalidRound",
        "RoundAlreadySettled",
    ];

    #[test]
    fn every_declared_error_is_raised_somewhere_or_is_reserved() {
        // Only the enum body, since the source also contains this module's own text and a
        // line based read would pick up its quoted names as variants
        let source = super_source();
        let body = source
            .split_once("pub enum CrashBankrollError {")
            .expect("the error enum is declared")
            .1
            .split_once('}')
            .expect("the error enum is closed")
            .0;
        let declared: Vec<String> = body
            .lines()
            .map(str::trim)
            .filter_map(|line| {
                let name = line.trim_end_matches(',');
                let keep = !name.is_empty()
                    && !name.starts_with("//")
                    && !name.starts_with("#[")
                    && !name.contains(' ')
                    && !name.contains('"')
                    && !name.contains('(');
                keep.then(|| name.to_string())
            })
            .collect();
        assert!(!declared.is_empty(), "no error variants were parsed");

        let mut raised = BTreeSet::new();
        for variant in &declared {
            for path in source_files() {
                if path.ends_with("errors.rs") {
                    continue;
                }
                let text = std::fs::read_to_string(&path).unwrap_or_default();
                if raises(&text, variant) {
                    raised.insert(variant.clone());
                    break;
                }
            }
        }

        let unreachable: Vec<&String> = declared
            .iter()
            .filter(|variant| !raised.contains(*variant))
            .collect();
        let reserved: BTreeSet<&str> = RESERVED.iter().copied().collect();
        for variant in &unreachable {
            assert!(
                reserved.contains(variant.as_str()),
                "error variant {variant} is declared but never raised, and is not listed as \
                 reserved. Raise it somewhere or add it to RESERVED with a reason."
            );
        }
        // A reserved name that has since been raised is stale and would hide a real one.
        for name in &reserved {
            assert!(
                unreachable.iter().any(|variant| variant == name),
                "RESERVED lists {name} but the program no longer leaves it unraised"
            );
        }
    }

    /// Whether the program raises this exact variant.
    ///
    /// A plain substring test would match `InvalidRound` inside `InvalidRoundId` and report
    /// an unraised variant as raised, which is the one mistake this test cannot afford: it
    /// would quietly clear a name out of the reserved list.
    fn raises(text: &str, variant: &str) -> bool {
        let needle = format!("CrashBankrollError::{variant}");
        let mut search = text;
        while let Some(start) = search.find(&needle) {
            let rest = &search[start + needle.len()..];
            let ends_here = rest
                .chars()
                .next()
                .map(|next| !next.is_ascii_alphanumeric() && next != '_')
                .unwrap_or(true);
            if ends_here {
                return true;
            }
            search = rest;
        }
        false
    }

    fn super_source() -> &'static str {
        include_str!("errors.rs")
    }

    fn source_files() -> Vec<std::path::PathBuf> {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut files = Vec::new();
        let mut stack = vec![root];
        while let Some(dir) = stack.pop() {
            let entries = match std::fs::read_dir(&dir) {
                Ok(entries) => entries,
                Err(_) => continue,
            };
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_dir() {
                    stack.push(path);
                } else if path.extension().and_then(|value| value.to_str()) == Some("rs") {
                    files.push(path);
                }
            }
        }
        files.sort();
        files
    }
}
