// Renders the `resolve` method `types.rs` gives each instruction builder from
// its `ResolvePlan`: the caller passes the free accounts, and every other
// account is derived exactly as the IDL declares it.

import type { GenericInstruction } from "./idl.js";
import type { ProgramPart, ResolvePlan, SeedPart } from "./resolve-plan.js";

/** Shared helpers the generated `resolve` methods call; emitted once per `types.rs`. */
export const RESOLVE_HELPERS = `/// The \`len\` bytes at \`offset\` in \`account\`'s data, read to derive \`slot\` of \`instruction\`.
fn read_bytes(
    world: &World,
    account: &Pubkey,
    offset: usize,
    len: usize,
    instruction: &str,
    source: &str,
    slot: &str,
) -> Result<Vec<u8>> {
    let data = world
        .get_account(account)
        .ok_or_else(|| riptide_sim::AccountGone {
            instruction: instruction.to_string(),
            account: *account,
            source: source.to_string(),
            slot: slot.to_string(),
        })?
        .data;
    data.get(offset..offset + len)
        .map(<[u8]>::to_vec)
        .ok_or_else(|| anyhow!("resolve {instruction}: account {account} is too short to read \`{slot}\` at offset {offset}"))
}

fn read_pubkey(world: &World, account: &Pubkey, offset: usize, instruction: &str, source: &str, slot: &str) -> Result<Pubkey> {
    let bytes: [u8; 32] = read_bytes(world, account, offset, 32, instruction, source, slot)?
        .try_into()
        .expect("read_bytes returns the requested length");
    Ok(Pubkey::new_from_array(bytes))
}`;

const RESERVED_LOCALS = new Set(["world", "free", "program_id", "self", "data"]);

export function renderResolve(
  ix: GenericInstruction,
  plan: ResolvePlan,
  names: { pascal: string; builderStruct: string; accountsStruct: string; ident: (value: string) => string }
): string {
  const local = (account: string): string => {
    const ident = names.ident(account);
    return RESERVED_LOCALS.has(ident) ? `${ident}_account` : ident;
  };
  const freeStruct = `${names.pascal}Free`;
  const freeFields = plan.free.map((account) => `    pub ${names.ident(account)}: Pubkey,`).join("\n");
  const freeBindings = plan.free
    .map((account) => `        let ${local(account)} = free.${names.ident(account)};`)
    .join("\n");

  const usesProgramId =
    plan.steps.some((step) => step.how === "self_program" || (step.how === "pda" && step.program.kind === "self")) ||
    ix.accounts.some((account) => account.mayBeNone && (account.signer || account.writable));
  const readsWorld = plan.steps.some(
    (step) => step.how === "relation" || (step.how === "pda" && step.seeds.some((seed) => seed.kind === "field"))
  );

  const derivations = plan.steps
    .map((step) => {
      const target = local(step.account);
      switch (step.how) {
        case "address":
          return `        let ${target}: Pubkey = "${step.address}".parse().expect("IDL address is valid");`;
        case "self_program":
          return `        let ${target} = program_id;`;
        case "relation":
          return `        let ${target} = read_pubkey(world, &${local(step.from)}, ${step.offset}, "${ix.name}", "${step.from}", "${step.account}")?;`;
        case "pda": {
          const fieldReads = step.seeds
            .map((seed, index) =>
              seed.kind === "field"
                ? `        let ${target}_seed_${index} = read_bytes(world, &${local(seed.account)}, ${seed.offset}, ${seed.length}, "${ix.name}", "${seed.account}", "${step.account}")?;\n`
                : ""
            )
            .join("");
          const seeds = step.seeds.map((seed, index) => seedExpr(seed, `${target}_seed_${index}`, local, names.ident)).join(", ");
          return `${fieldReads}        let ${target} = Pubkey::find_program_address(&[${seeds}], ${programExpr(step.program, local)}).0;`;
        }
      }
    })
    .join("\n");

  const metas = ix.accounts
    .map((account) => {
      // An optional account left out is the program id, which neither signs nor is written.
      const flag = (value: boolean) => (value && account.mayBeNone ? `${local(account.name)} != program_id` : String(value));
      return `            ${names.ident(account.name)}: AccountMeta { pubkey: ${local(account.name)}, is_signer: ${flag(account.signer)}, is_writable: ${flag(account.writable)} },`;
    })
    .join("\n");

  const freeDoc = plan.free.length === 0 ? "none" : plan.free.map((account) => `\`${account}\``).join(", ");
  return `/// The accounts of \`${ix.name}\` the IDL cannot derive: ${freeDoc}.
#[derive(Debug, Clone, Copy)]
pub struct ${freeStruct} {
${freeFields}
}

impl ${names.builderStruct} {
    /// Sets every account of \`${ix.name}\` from \`free\` plus what the IDL declares:
    /// fixed addresses, PDA seeds and \`has_one\` relations. Set the args first;
    /// arg seeds read them. Accounts a seed or relation reads must already exist.
    /// Pass the program id to leave an optional account out.
    pub fn resolve(self, world: &World, free: ${freeStruct}) -> Result<Self> {
${readsWorld ? "" : "        let _ = world;\n"}${usesProgramId ? "        let program_id = self.program_id;\n" : ""}${freeBindings}
${derivations}
        Ok(self.accounts(${names.accountsStruct} {
${metas}
        }))
    }
}`;
}

function seedExpr(
  seed: SeedPart,
  fieldBinding: string,
  local: (account: string) => string,
  ident: (value: string) => string
): string {
  switch (seed.kind) {
    case "const":
      return `&[${seed.bytes.join(", ")}]`;
    case "account":
      return `${local(seed.account)}.as_ref()`;
    case "field":
      return `&${fieldBinding}`;
    case "arg": {
      const value = `self.data.${seed.arg.split(".").map(ident).join(".")}`;
      switch (seed.type) {
        case "pubkey":
          return `&${value}.to_bytes()`;
        case "u8":
          return `&[${value}]`;
        case "i8":
          return `&[${value} as u8]`;
        case "bool":
          return `&[u8::from(${value})]`;
        case "string":
          return `${value}.as_bytes()`;
        case "le":
          return `&${value}.to_le_bytes()`;
      }
    }
  }
}

function programExpr(program: ProgramPart, local: (account: string) => string): string {
  switch (program.kind) {
    case "self":
      return "&program_id";
    case "const":
      return `&Pubkey::new_from_array([${program.bytes.join(", ")}])`;
    case "account":
      return `&${local(program.account)}`;
  }
}
