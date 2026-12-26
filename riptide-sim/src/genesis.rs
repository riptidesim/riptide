//! Building blocks for the `src/genesis.rs` a `[genesis]` recipe generates:
//! values named by the recipe and derived from the iteration seed, and the
//! `expect` checks each step makes on the accounts it built.

use std::collections::BTreeMap;

use anyhow::{bail, Result};
use sha2::{Digest, Sha256};
use solana_sdk::{pubkey::Pubkey, signature::Keypair};

use crate::spl::token_program_id;
use crate::world::World;

/// 32 bytes from the seed, a kind and a label. A value depends only on its own
/// name, so adding a step or an actor to a recipe leaves every other value as it was.
fn named_bytes(seed: &[u8; 32], kind: &str, label: &str) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(b"riptide-genesis\0");
    hasher.update(seed);
    hasher.update(kind.as_bytes());
    hasher.update([0]);
    hasher.update(label.as_bytes());
    hasher.finalize().into()
}

/// The keypair a recipe names `label` (an actor id, `fresh:<name>`, `fresh:<name>[ana]`).
pub fn named_keypair(seed: &[u8; 32], label: &str) -> Keypair {
    Keypair::new_from_array(named_bytes(seed, "keypair", label))
}

/// The pubkey a recipe generates as `{ gen = "pubkey", name = label }`.
pub fn named_pubkey(seed: &[u8; 32], label: &str) -> Pubkey {
    Pubkey::new_from_array(named_bytes(seed, "pubkey", label))
}

/// The u64 a recipe generates as `{ gen = "u64", name = label }`.
/// The accounts a recipe's `[[genesis.bindings]]` fix for one actor's actions of
/// one instruction. The generated genesis fills it; the executor reads it ahead
/// of the adapter's exports.
#[derive(Clone, Debug, Default)]
pub struct Bindings {
    accounts: BTreeMap<(Pubkey, String, String), Pubkey>,
    actors: BTreeMap<Pubkey, String>,
}

impl Bindings {
    /// Binds `slot` of `instruction` for the actor the recipe calls `actor_id`.
    pub fn bind(
        &mut self,
        actor: Pubkey,
        actor_id: &str,
        instruction: &str,
        slot: &str,
        account: Pubkey,
    ) {
        self.actors.insert(actor, actor_id.to_owned());
        self.accounts
            .insert((actor, instruction.to_owned(), slot.to_owned()), account);
    }

    pub fn get(&self, actor: &Pubkey, instruction: &str, slot: &str) -> Option<Pubkey> {
        self.accounts
            .get(&(*actor, instruction.to_owned(), slot.to_owned()))
            .copied()
    }

    /// What the bindings of `actor` give `slot`, whatever the instruction:
    /// what an observation of that role reads for the actor. None when no
    /// binding names the slot; `Some(None)` when two name different accounts,
    /// so no one account is the actor's.
    pub fn slot(&self, actor: &Pubkey, slot: &str) -> Option<Option<Pubkey>> {
        the_one(
            self.accounts
                .iter()
                .filter(|((bound, _, name), _)| bound == actor && name == slot)
                .map(|(_, account)| *account),
        )
    }

    /// What the bindings of `actor` give the `(instruction, slot)` seats one
    /// `[accounts]` entry fills, when a mapping's `account_entries` renames
    /// some of them. As [`Bindings::slot`] otherwise.
    pub fn one_of(&self, actor: &Pubkey, seats: &[(&str, &str)]) -> Option<Option<Pubkey>> {
        the_one(
            seats
                .iter()
                .filter_map(|(instruction, slot)| self.get(actor, instruction, slot)),
        )
    }

    /// A binding of a slot the IDL derives must name the account derived from
    /// the others; one that does not is a recipe that contradicts the program.
    pub fn check_derived(
        &self,
        actor: &Pubkey,
        instruction: &str,
        slot: &str,
        derived: &Pubkey,
    ) -> Result<()> {
        match self.get(actor, instruction, slot) {
            Some(bound) if bound != *derived => {
                let who = self
                    .actors
                    .get(actor)
                    .map_or_else(|| actor.to_string(), Clone::clone);
                bail!(
                    "the recipe binds {instruction}.{slot} for `{who}` to {bound}, but the IDL derives {derived} from the other accounts: fix that [[genesis.bindings]] entry"
                )
            }
            _ => Ok(()),
        }
    }
}

/// The account they all are: None for none, `Some(None)` when two differ.
fn the_one(mut accounts: impl Iterator<Item = Pubkey>) -> Option<Option<Pubkey>> {
    let first = accounts.next()?;
    Some(accounts.all(|account| account == first).then_some(first))
}

pub fn named_u64(seed: &[u8; 32], label: &str) -> u64 {
    let bytes = named_bytes(seed, "u64", label);
    u64::from_le_bytes(bytes[..8].try_into().expect("8 bytes"))
}

/// Who a recipe expects to own an account.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExpectedOwner {
    /// The program under test.
    Program,
    /// SPL Token.
    Token,
    /// The system program.
    System,
}

const MINT_LEN: usize = 82;
const TOKEN_ACCOUNT_LEN: usize = 165;

/// The checks one `expect` entry makes on one account, all reported together.
#[must_use = "call check() to run the expectation"]
pub struct AccountExpectation<'a> {
    world: &'a World,
    address: Pubkey,
    label: String,
    problems: Vec<String>,
}

/// Starts the checks of an `expect` entry; `label` names it as the recipe does.
pub fn expect_account<'a>(
    world: &'a World,
    address: &Pubkey,
    label: &str,
) -> AccountExpectation<'a> {
    AccountExpectation {
        world,
        address: *address,
        label: label.to_owned(),
        problems: Vec::new(),
    }
}

impl AccountExpectation<'_> {
    fn account(&self) -> Option<solana_account::Account> {
        self.world
            .get_account(&self.address)
            .filter(|account| account.lamports > 0)
    }

    pub fn exists(mut self) -> Self {
        if self.account().is_none() {
            self.problems.push("does not exist".to_owned());
        }
        self
    }

    pub fn closed(mut self) -> Self {
        if let Some(account) = self.account() {
            self.problems
                .push(format!("still exists ({} lamports)", account.lamports));
        }
        self
    }

    pub fn owner(mut self, expected: ExpectedOwner) -> Self {
        let Some(account) = self.account() else {
            self.problems.push(format!(
                "does not exist, so is not owned by {}",
                owner_name(expected)
            ));
            return self;
        };
        let want = match expected {
            ExpectedOwner::Program => self.world.program_id(),
            ExpectedOwner::Token => token_program_id(),
            ExpectedOwner::System => solana_system_interface::program::ID,
        };
        if account.owner != want {
            self.problems.push(format!(
                "is owned by {}, not {}",
                account.owner,
                owner_name(expected)
            ));
        }
        self
    }

    /// The token account's mint.
    pub fn mint(mut self, mint: &Pubkey) -> Self {
        match self.token_field(0, 32, "mint") {
            Ok(bytes) if bytes == mint.to_bytes() => {}
            Ok(bytes) => self
                .problems
                .push(format!("holds mint {}, not {mint}", pubkey_of(&bytes))),
            Err(problem) => self.problems.push(problem),
        }
        self
    }

    /// A token account's owner, or a mint's mint authority.
    pub fn authority(mut self, authority: &Pubkey) -> Self {
        let Some(account) = self.account() else {
            self.problems
                .push("does not exist, so has no authority".to_owned());
            return self;
        };
        let actual = match (account.owner == token_program_id(), account.data.len()) {
            (true, TOKEN_ACCOUNT_LEN) => Some(pubkey_of(&account.data[32..64])),
            (true, MINT_LEN) if account.data[0..4] == [1, 0, 0, 0] => {
                Some(pubkey_of(&account.data[4..36]))
            }
            (true, MINT_LEN) => {
                self.problems
                    .push("is a mint with no mint authority".to_owned());
                return self;
            }
            _ => None,
        };
        match actual {
            Some(actual) if actual == *authority => {}
            Some(actual) => self
                .problems
                .push(format!("has authority {actual}, not {authority}")),
            None => self.problems.push(
                "is not an SPL Token account or mint, so has no authority to check".to_owned(),
            ),
        }
        self
    }

    /// The token account's balance, exactly.
    pub fn amount(mut self, amount: u64) -> Self {
        match self.token_amount() {
            Ok(actual) if actual == amount => {}
            Ok(actual) => self.problems.push(format!("holds {actual}, not {amount}")),
            Err(problem) => self.problems.push(problem),
        }
        self
    }

    /// The token account's balance, above `floor`.
    pub fn amount_gt(mut self, floor: u64) -> Self {
        match self.token_amount() {
            Ok(actual) if actual > floor => {}
            Ok(actual) => self
                .problems
                .push(format!("holds {actual}, not more than {floor}")),
            Err(problem) => self.problems.push(problem),
        }
        self
    }

    /// Fails naming the account and every check it did not meet.
    pub fn check(self) -> Result<()> {
        if self.problems.is_empty() {
            return Ok(());
        }
        bail!(
            "expect {} ({}): {}",
            self.label,
            self.address,
            self.problems.join("; ")
        )
    }

    fn token_field(
        &self,
        start: usize,
        end: usize,
        what: &str,
    ) -> std::result::Result<Vec<u8>, String> {
        let Some(account) = self.account() else {
            return Err(format!("does not exist, so has no {what}"));
        };
        if account.owner != token_program_id() || account.data.len() != TOKEN_ACCOUNT_LEN {
            return Err(format!("is not an SPL Token account, so has no {what}"));
        }
        Ok(account.data[start..end].to_vec())
    }

    fn token_amount(&self) -> std::result::Result<u64, String> {
        let bytes = self.token_field(64, 72, "balance")?;
        Ok(u64::from_le_bytes(bytes.try_into().expect("8 bytes")))
    }
}

fn owner_name(owner: ExpectedOwner) -> &'static str {
    match owner {
        ExpectedOwner::Program => "the program",
        ExpectedOwner::Token => "SPL Token",
        ExpectedOwner::System => "the system program",
    }
}

fn pubkey_of(bytes: &[u8]) -> Pubkey {
    Pubkey::new_from_array(bytes.try_into().expect("32 bytes"))
}

/// A recipe number the run's sweep sets (`{ sweep = "<axis>", scale, default }`):
/// the swept value times `scale`, rounded down, or `default` times `scale` in
/// a run that sweeps nothing. A run that sweeps other axes is an error rather
/// than the default, so a misspelt axis cannot leave every coordinate equal.
///
/// `scale` and `default` are the recipe's decimals as written, and the swept
/// value is read back as the shortest decimal that names it, so the product
/// is exact: `0.29` times `100` is `29`, not the `28` binary floats give.
pub fn swept<T: TryFrom<u64>>(
    world: &World,
    axis: &str,
    scale: &str,
    default: &str,
    site: Option<&str>,
) -> Result<T> {
    let value = match world.sweep_coordinate(axis) {
        Some(value) => format!("{value}"),
        None if world.iteration_parameters().is_empty() => default.to_owned(),
        None => {
            let swept: Vec<&str> = world
                .iteration_parameters()
                .keys()
                .map(String::as_str)
                .collect();
            bail!(
                "the recipe reads the sweep axis `{axis}`, but this run sweeps {}: name `{axis}` in [sim.sweep] in Riptide.toml, or fix the recipe's `sweep`",
                swept.join(", ")
            );
        }
    };
    let whole = scaled_down(&value, scale).ok_or_else(|| {
        anyhow::anyhow!(
            "sweep axis `{axis}` = {value} times {scale} is not an unsigned integer that fits in u64"
        )
    })?;
    let converted = T::try_from(whole).map_err(|_| {
        anyhow::anyhow!(
            "sweep axis `{axis}` = {value} times {scale} is {whole}, too large for {}",
            std::any::type_name::<T>()
        )
    })?;
    // Only a value the setup could use is evidence the axis changed it.
    if let (Some(site), Some(_)) = (site, world.sweep_coordinate(axis)) {
        world.record_recipe_sweep_value(axis, site, whole);
    }
    Ok(converted)
}

/// `value` times `scale`, both non-negative decimals, rounded down; `None`
/// when either is not one or the product does not fit in u64.
fn scaled_down(value: &str, scale: &str) -> Option<u64> {
    let (value, value_places) = decimal(value)?;
    let (scale, scale_places) = decimal(scale)?;
    let product = value.checked_mul(scale)?;
    let divisor = 10u128.checked_pow(value_places + scale_places);
    u64::try_from(divisor.map_or(0, |divisor| product / divisor)).ok()
}

/// A plain non-negative decimal (`150`, `0.29`) as its digits and the count
/// of them after the point.
fn decimal(text: &str) -> Option<(u128, u32)> {
    let (whole, fraction) = text.split_once('.').unwrap_or((text, ""));
    if whole.is_empty()
        || !whole
            .bytes()
            .chain(fraction.bytes())
            .all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let digits = format!("{whole}{fraction}").parse().ok()?;
    Some((digits, u32::try_from(fraction.len()).ok()?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_swept_value_is_the_exact_decimal_product_rounded_down() {
        let mut world = World::default();
        world.record_parameter("pct", 0.29);
        assert_eq!(swept::<u64>(&world, "pct", "100", "0", None).unwrap(), 29);
        world.record_parameter("pct", 1_000_000_001.0);
        assert_eq!(
            swept::<u64>(&world, "pct", "9999999999", "0", None).unwrap(),
            10_000_000_008_999_999_999
        );
        world.record_parameter("pct", 18_446_744_073_709_551_616.0);
        assert_eq!(
            swept::<u64>(&world, "pct", "1", "0", None).unwrap_err().to_string(),
            "sweep axis `pct` = 18446744073709552000 times 1 is not an unsigned integer that fits in u64"
        );
        world.record_parameter("pct", -1.0);
        assert!(swept::<u64>(&world, "pct", "1", "0", None).is_err());
        world.record_parameter("pct", 3.0);
        assert_eq!(swept::<u64>(&world, "pct", "0.5", "0", None).unwrap(), 1);
    }

    #[test]
    fn a_recipe_value_records_what_it_gave_not_a_read_of_the_axis() {
        let mut world = World::default();
        world.record_parameter("funding", 101.0);
        assert_eq!(
            swept::<u64>(&world, "funding", "0.01", "0", Some("small")).unwrap(),
            1
        );
        assert_eq!(
            swept::<u64>(&world, "funding", "10", "0", Some("large")).unwrap(),
            1010
        );
        assert_eq!(
            swept::<u64>(&world, "funding", "10", "0", None).unwrap(),
            1010,
            "an expected amount"
        );
        assert!(
            world.sweep_axes_read().is_empty(),
            "only sweep_value is a read"
        );
        assert_eq!(
            world.recipe_sweep_values(),
            BTreeMap::from([(
                "funding".to_owned(),
                BTreeMap::from([("large".to_owned(), 1010), ("small".to_owned(), 1)])
            )]),
            "each site's value, and none for a check"
        );
        world.record_parameter("funding", 70_000.0);
        assert!(swept::<u16>(&world, "funding", "1", "0", Some("narrow")).is_err());
        assert!(
            !world.recipe_sweep_values()["funding"].contains_key("narrow"),
            "a value its type cannot hold set up nothing"
        );
    }

    #[test]
    fn a_swept_value_scales_the_coordinate_and_refuses_an_axis_the_run_does_not_sweep() {
        let mut world = World::default();
        assert_eq!(
            swept::<u64>(&world, "taker_funding_pct", "2500000", "150", None).unwrap(),
            375_000_000
        );
        world.record_parameter("taker_funding_pct", 99.5);
        assert_eq!(
            swept::<u64>(&world, "taker_funding_pct", "2500000", "150", None).unwrap(),
            248_750_000
        );
        assert_eq!(
            swept::<u16>(&world, "taker_funding_pct", "1000", "0", None)
                .unwrap_err()
                .to_string(),
            "sweep axis `taker_funding_pct` = 99.5 times 1000 is 99500, too large for u16"
        );
        assert_eq!(
            swept::<u64>(&world, "taker_fundng_pct", "1", "150", None).unwrap_err().to_string(),
            "the recipe reads the sweep axis `taker_fundng_pct`, but this run sweeps taker_funding_pct: name `taker_fundng_pct` in [sim.sweep] in Riptide.toml, or fix the recipe's `sweep`"
        );
    }

    #[test]
    fn an_actor_s_bound_account_for_a_slot_is_the_one_every_binding_agrees_on() {
        let (ben, dan) = (Pubkey::new_unique(), Pubkey::new_unique());
        let (offer, other) = (Pubkey::new_unique(), Pubkey::new_unique());
        let mut bindings = Bindings::default();
        bindings.bind(ben, "ben", "take_offer", "offer", offer);
        assert_eq!(bindings.slot(&ben, "offer"), Some(Some(offer)));
        assert_eq!(bindings.slot(&dan, "offer"), None, "another actor");
        bindings.bind(ben, "ben", "refund_offer", "offer", offer);
        assert_eq!(
            bindings.slot(&ben, "offer"),
            Some(Some(offer)),
            "whatever the instruction"
        );
        bindings.bind(ben, "ben", "close_offer", "offer", other);
        assert_eq!(
            bindings.slot(&ben, "offer"),
            Some(None),
            "two bindings disagree"
        );
        // Only the seats an entry fills count, not every slot of one name.
        let entry = [("take_offer", "offer"), ("refund_offer", "offer")];
        assert_eq!(bindings.one_of(&ben, &entry), Some(Some(offer)));
        assert_eq!(
            bindings.one_of(&ben, &[entry[0], ("close_offer", "offer")]),
            Some(None)
        );
        assert_eq!(bindings.one_of(&ben, &[("take_offer", "maker")]), None);
    }

    #[test]
    fn a_binding_is_per_actor_and_instruction_and_checked_against_a_derivation() {
        let (ben, dan) = (Pubkey::new_unique(), Pubkey::new_unique());
        let (offer, other) = (Pubkey::new_unique(), Pubkey::new_unique());
        let mut bindings = Bindings::default();
        bindings.bind(ben, "ben", "take_offer", "offer", offer);
        assert_eq!(bindings.get(&ben, "take_offer", "offer"), Some(offer));
        assert_eq!(
            bindings.get(&dan, "take_offer", "offer"),
            None,
            "another actor"
        );
        assert_eq!(
            bindings.get(&ben, "refund_offer", "offer"),
            None,
            "another instruction"
        );
        assert!(bindings
            .check_derived(&ben, "take_offer", "offer", &offer)
            .is_ok());
        assert!(
            bindings
                .check_derived(&dan, "take_offer", "offer", &other)
                .is_ok(),
            "nothing bound"
        );
        let error = bindings
            .check_derived(&ben, "take_offer", "offer", &other)
            .unwrap_err()
            .to_string();
        assert!(
            error.contains(&format!(
                "binds take_offer.offer for `ben` to {offer}, but the IDL derives {other}"
            )),
            "{error}"
        );
    }
    use solana_sdk::signature::Signer;

    #[test]
    fn a_named_value_depends_on_its_seed_and_name_only() {
        let seed = [3; 32];
        assert_eq!(named_pubkey(&seed, "amm_id"), named_pubkey(&seed, "amm_id"));
        assert_ne!(
            named_pubkey(&seed, "amm_id"),
            named_pubkey(&seed, "pool_id")
        );
        assert_ne!(
            named_pubkey(&seed, "amm_id"),
            named_pubkey(&[4; 32], "amm_id")
        );
        // The kind is part of the name: an actor and a generated pubkey called alike differ.
        assert_ne!(
            named_keypair(&seed, "ana").pubkey(),
            named_pubkey(&seed, "ana")
        );
        assert_ne!(
            named_u64(&seed, "offer_id[ana]"),
            named_u64(&seed, "offer_id[carla]")
        );
    }

    #[test]
    fn an_expectation_reports_every_check_the_account_misses() {
        let mut world = World::default();
        let admin = world.admin_pubkey();
        let mint = world.spl_mint(Pubkey::new_unique(), admin, 0, 6).unwrap();
        let other = world.spl_mint(Pubkey::new_unique(), admin, 0, 6).unwrap();
        let owner = Pubkey::new_unique();
        let vault = world
            .spl_token_account(Pubkey::new_unique(), mint, owner, 5)
            .unwrap();

        expect_account(&world, &vault, "@pool.vault")
            .exists()
            .owner(ExpectedOwner::Token)
            .mint(&mint)
            .authority(&owner)
            .amount(5)
            .amount_gt(4)
            .check()
            .unwrap();
        expect_account(&world, &mint, "@usdc")
            .authority(&admin)
            .check()
            .unwrap();

        let error = expect_account(&world, &vault, "@pool.vault")
            .owner(ExpectedOwner::Program)
            .mint(&other)
            .amount(0)
            .check()
            .unwrap_err()
            .to_string();
        assert!(
            error.starts_with(&format!("expect @pool.vault ({vault}): is owned by")),
            "{error}"
        );
        assert!(error.contains("not the program"), "{error}");
        assert!(
            error.contains(&format!("holds mint {mint}, not {other}")),
            "{error}"
        );
        assert!(error.contains("holds 5, not 0"), "{error}");

        let missing = Pubkey::new_unique();
        let error = expect_account(&world, &missing, "@pool.pool")
            .exists()
            .check()
            .unwrap_err()
            .to_string();
        assert!(error.ends_with("does not exist"), "{error}");
        expect_account(&world, &missing, "@offer.offer")
            .closed()
            .check()
            .unwrap();
    }
}
