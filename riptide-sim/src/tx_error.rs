//! Names for a failed transaction's custom program error, so a run says
//! which rule refused a transaction (`DepositTooSmall`,
//! `TokenError::InsufficientFunds`) rather than a bare `Custom(6002)`.

use solana_sdk::pubkey::Pubkey;

use crate::spl::{token_2022_program_id, token_program_id};

/// Names a program-under-test error from its custom code, from the IDL.
pub type ErrorNamer = fn(u32) -> Option<&'static str>;

/// SPL Token-2022's `TokenError`, by code (spl-token-2022-interface 2.1.0).
/// The legacy Token program's 20 errors are its first 20 entries.
const TOKEN_ERRORS: [&str; 69] = [
    "NotRentExempt",
    "InsufficientFunds",
    "InvalidMint",
    "MintMismatch",
    "OwnerMismatch",
    "FixedSupply",
    "AlreadyInUse",
    "InvalidNumberOfProvidedSigners",
    "InvalidNumberOfRequiredSigners",
    "UninitializedState",
    "NativeNotSupported",
    "NonNativeHasBalance",
    "InvalidInstruction",
    "InvalidState",
    "Overflow",
    "AuthorityTypeNotSupported",
    "MintCannotFreeze",
    "AccountFrozen",
    "MintDecimalsMismatch",
    "NonNativeNotSupported",
    "ExtensionTypeMismatch",
    "ExtensionBaseMismatch",
    "ExtensionAlreadyInitialized",
    "ConfidentialTransferAccountHasBalance",
    "ConfidentialTransferAccountNotApproved",
    "ConfidentialTransferDepositsAndTransfersDisabled",
    "ConfidentialTransferElGamalPubkeyMismatch",
    "ConfidentialTransferBalanceMismatch",
    "MintHasSupply",
    "NoAuthorityExists",
    "TransferFeeExceedsMaximum",
    "MintRequiredForTransfer",
    "FeeMismatch",
    "FeeParametersMismatch",
    "ImmutableOwner",
    "AccountHasWithheldTransferFees",
    "NoMemo",
    "NonTransferable",
    "NonTransferableNeedsImmutableOwnership",
    "MaximumPendingBalanceCreditCounterExceeded",
    "MaximumDepositAmountExceeded",
    "CpiGuardSettingsLocked",
    "CpiGuardTransferBlocked",
    "CpiGuardBurnBlocked",
    "CpiGuardCloseAccountBlocked",
    "CpiGuardApproveBlocked",
    "CpiGuardSetAuthorityBlocked",
    "CpiGuardOwnerChangeBlocked",
    "ExtensionNotFound",
    "NonConfidentialTransfersDisabled",
    "ConfidentialTransferFeeAccountHasWithheldFee",
    "InvalidExtensionCombination",
    "InvalidLengthForAlloc",
    "AccountDecryption",
    "ProofGeneration",
    "InvalidProofInstructionOffset",
    "HarvestToMintDisabled",
    "SplitProofContextStateAccountsNotSupported",
    "NotEnoughProofContextStateAccounts",
    "MalformedCiphertext",
    "CiphertextArithmeticFailed",
    "PedersenCommitmentMismatch",
    "RangeProofLengthMismatch",
    "IllegalBitLength",
    "FeeCalculation",
    "IllegalMintBurnConversion",
    "InvalidScale",
    "MintPaused",
    "PendingBalanceNonZero",
];

/// The program that raised a transaction's custom error, and the code: the
/// first `Program <id> failed: custom program error: 0x<code>` line, which is
/// the innermost program when the error rose through a CPI.
fn failing_program(logs: &[String]) -> Option<(Pubkey, u32)> {
    logs.iter().find_map(|line| {
        let rest = line.strip_prefix("Program ")?;
        let (id, hex) = rest.split_once(" failed: custom program error: 0x")?;
        Some((id.parse().ok()?, u32::from_str_radix(hex.trim(), 16).ok()?))
    })
}

/// What kind of refusal a failed transaction was, from its logs:
/// - `account`: an Anchor account or constraint check of the program under
///   test (error 2000–3999), raised before its own logic ran;
/// - `program`: the program's own error, its logic refusing;
/// - `framework`: another Anchor error of the program (instruction data,
///   program id and the like);
/// - `token`: a token program refusing through a CPI;
/// - `runtime`: no program raised a custom error (missing lamports, an account
///   the runtime could not find, a failed CPI to another program).
///
/// Anchor's codes mean what they do only when Anchor raised them, which it
/// always logs: a native program numbers its own errors from 0.
///
/// With the account Anchor names as the cause, when its log names one.
pub fn classify_refusal(logs: &[String], program_id: &Pubkey) -> Refusal {
    let account = logs.iter().find_map(|line| {
        let (_, after) = line.split_once("AnchorError caused by account: ")?;
        let (name, _) = after.split_once('.')?;
        Some(name.to_owned())
    });
    let kind = match failing_program(logs) {
        Some((program, code)) if program == *program_id => match code {
            _ if !raised_by_anchor(logs, code) => "program",
            2000..=3999 => "account",
            6000.. => "program",
            _ => "framework",
        },
        Some((program, _))
            if program == token_program_id() || program == token_2022_program_id() =>
        {
            "token"
        }
        _ => "runtime",
    };
    Refusal {
        kind: kind.to_owned(),
        account,
    }
}

fn raised_by_anchor(logs: &[String], code: u32) -> bool {
    let number = format!("Error Number: {code}.");
    logs.iter()
        .any(|line| line.contains("AnchorError ") && line.contains(&number))
}

/// See [`classify_refusal`].
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct Refusal {
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
}

/// The name of the custom error a failed transaction's logs report, if it can
/// be named: the program under test's error from `namer` or Anchor's own
/// `Error Code:` log line, or a token program's `TokenError`.
pub fn name_custom_error(
    logs: &[String],
    program_id: &Pubkey,
    namer: Option<ErrorNamer>,
) -> Option<String> {
    let (program, code) = failing_program(logs)?;
    if program == *program_id {
        if let Some(name) = namer.and_then(|namer| namer(code)) {
            return Some(name.to_owned());
        }
        let number = format!("Error Number: {code}.");
        return logs.iter().find_map(|line| {
            if !line.contains(&number) {
                return None;
            }
            let (_, after) = line.split_once("Error Code: ")?;
            let (name, _) = after.split_once('.')?;
            Some(name.to_owned())
        });
    }
    if program == token_program_id() || program == token_2022_program_id() {
        let name = TOKEN_ERRORS.get(usize::try_from(code).ok()?)?;
        return Some(format!("TokenError::{name}"));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn logs(lines: &[&str]) -> Vec<String> {
        lines.iter().map(|line| (*line).to_owned()).collect()
    }

    #[test]
    fn a_program_error_is_named_from_the_idl_namer_first() {
        let program = Pubkey::new_unique();
        let failed = logs(&[&format!(
            "Program {program} failed: custom program error: 0x1772"
        )]);
        let namer: ErrorNamer = |code| (code == 6002).then_some("DepositTooSmall");
        assert_eq!(
            name_custom_error(&failed, &program, Some(namer)).as_deref(),
            Some("DepositTooSmall")
        );
    }

    #[test]
    fn a_refusal_says_whether_an_account_check_or_the_programs_logic_refused() {
        let program = Pubkey::new_unique();
        let account_check = logs(&[
            "Program log: AnchorError caused by account: depositor_account_liquidity. Error Code: AccountNotInitialized. Error Number: 3012. Error Message: The program expected this account to be already initialized.",
            &format!("Program {program} failed: custom program error: 0xbc4"),
        ]);
        assert_eq!(
            classify_refusal(&account_check, &program),
            Refusal {
                kind: "account".into(),
                account: Some("depositor_account_liquidity".into())
            }
        );
        let logic = logs(&[&format!(
            "Program {program} failed: custom program error: 0x1772"
        )]);
        assert_eq!(classify_refusal(&logic, &program).kind, "program");
        let token = logs(&[&format!(
            "Program {} failed: custom program error: 0x1",
            token_program_id()
        )]);
        assert_eq!(classify_refusal(&token, &program).kind, "token");
        let framework = logs(&[
            "Program log: AnchorError occurred. Error Code: InstructionDidNotDeserialize. Error Number: 102. Error Message: The program could not deserialize the given instruction.",
            &format!("Program {program} failed: custom program error: 0x66"),
        ]);
        assert_eq!(classify_refusal(&framework, &program).kind, "framework");
        assert_eq!(
            classify_refusal(&logs(&["Transfer: insufficient lamports"]), &program).kind,
            "runtime"
        );
    }

    #[test]
    fn a_native_programs_own_error_is_its_logic_refusing_whatever_its_code() {
        let program = Pubkey::new_unique();
        // Native programs number their errors from 0; any code may be theirs.
        for code in [0, 6, 102, 2001, 3012, 6000] {
            let failed = logs(&[
                "Program log: Error: position is liquidated",
                &format!("Program {program} failed: custom program error: {code:#x}"),
            ]);
            assert_eq!(
                classify_refusal(&failed, &program),
                Refusal {
                    kind: "program".into(),
                    account: None
                },
                "code {code}"
            );
        }
    }

    #[test]
    fn an_anchor_programs_own_error_and_anchors_checks_are_told_apart() {
        let program = Pubkey::new_unique();
        let refused = |code: u32, name: &str| {
            let failed = logs(&[
                &format!("Program log: AnchorError thrown in programs/bank/src/lib.rs:9. Error Code: {name}. Error Number: {code}. Error Message: refused."),
                &format!("Program {program} failed: custom program error: {code:#x}"),
            ]);
            classify_refusal(&failed, &program).kind
        };
        assert_eq!(refused(6002, "DepositTooSmall"), "program");
        assert_eq!(refused(2003, "ConstraintRaw"), "account");
        assert_eq!(refused(101, "InstructionFallbackNotFound"), "framework");
    }

    #[test]
    fn an_anchor_framework_error_is_named_from_anchors_log() {
        let program = Pubkey::new_unique();
        let failed = logs(&[
            "Program log: AnchorError caused by account: depositor_account_liquidity. Error Code: AccountNotInitialized. Error Number: 3012. Error Message: The program expected this account to be already initialized.",
            &format!("Program {program} failed: custom program error: 0xbc4"),
        ]);
        assert_eq!(
            name_custom_error(&failed, &program, None).as_deref(),
            Some("AccountNotInitialized")
        );
    }

    #[test]
    fn a_token_error_raised_through_a_cpi_is_named_for_the_token_program() {
        let program = Pubkey::new_unique();
        let failed = logs(&[
            "Program log: Error: insufficient funds",
            &format!(
                "Program {} failed: custom program error: 0x1",
                token_program_id()
            ),
            &format!("Program {program} failed: custom program error: 0x1"),
        ]);
        let namer: ErrorNamer = |code| (code == 1).then_some("WrongName");
        assert_eq!(
            name_custom_error(&failed, &program, Some(namer)).as_deref(),
            Some("TokenError::InsufficientFunds")
        );
    }

    #[test]
    fn an_error_from_another_program_or_without_a_custom_code_is_unnamed() {
        let program = Pubkey::new_unique();
        let other = Pubkey::new_unique();
        let failed = logs(&[&format!(
            "Program {other} failed: custom program error: 0x1"
        )]);
        assert_eq!(name_custom_error(&failed, &program, None), None);
        let failed = logs(&[&format!(
            "Program {program} failed: invalid account data for instruction"
        )]);
        assert_eq!(name_custom_error(&failed, &program, None), None);
    }
}
