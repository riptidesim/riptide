// Walk-through 1 of the genesis design as a format-2 adapter, written against
// the token-swap example's IDL (fixtures/idls/swap_example.json).
/** Walk-through 1 of the design: token-swap with Ana and Ben providing liquidity, Eve trading. */
export function tokenSwap(): Record<string, unknown> {
  return {
    format: 2,
    program_so: "target/deploy/swap_example.so",
    idl_path: "target/idl/swap_example.json",
    accounts: {
      amm: { kind: "shared", space: 64 },
      pool: { kind: "shared", space: 128 },
      depositor_account_liquidity: { kind: "agent", space: 165 }
    },
    instructions: {
      swap_exact_tokens_for_tokens: { action: "swap", amount: "input_amount", args: { swap_a: "@persona.swap_a", min_output_amount: 0 } },
      withdraw_liquidity: { action: "withdraw", amount: "amount" }
    },
    state: { "pool.amm": "pool_amm" },
    observations: { pool_amm: "pubkey" },
    actions: { swap: { takes: [] }, withdraw: { takes: [] } },
    personas: {
      lp: { action_weights: { withdraw: 1 } },
      trader: { action_weights: { swap: 1 }, persona_args: { swap_a: true } }
    },
    genesis: {
      actors: [
        { id: "ana", persona: "lp" },
        { id: "ben", persona: "lp" },
        { id: "eve", persona: "trader" }
      ],
      fixtures: [
        { id: "usdc", kind: "mint", program: "token", decimals: 6, authority: "admin" },
        { id: "sol", kind: "mint", program: "token", decimals: 9, authority: "admin" },
        { id: "usdc_ata", kind: "token_account", mint: "@usdc", ata: true, for_each: ["ana", "ben", "eve"], owner: "$actor", amount: 20_000_000_000 },
        { id: "sol_ata", kind: "token_account", mint: "@sol", ata: true, for_each: ["ana", "ben", "eve"], owner: "$actor", amount: 40_000_000_000_000 }
      ],
      steps: [
        {
          id: "amm",
          instruction: "create_amm",
          signers: { payer: "admin" },
          accounts: { admin: "admin" },
          args: { id: { gen: "pubkey", name: "amm_id" }, fee: 30 },
          expect: [{ account: "@amm.amm", exists: true, owner: "program" }]
        },
        {
          id: "pool",
          instruction: "create_pool",
          signers: { payer: "admin" },
          accounts: { amm: "@amm.amm", mint_a: "@usdc", mint_b: "@sol" },
          expect: [{ account: "@pool.pool_account_a", owner: "token", mint: "@usdc", amount: 0 }]
        },
        {
          id: "seed",
          instruction: "deposit_liquidity",
          for_each: ["ana", "ben"],
          signers: { depositor: "$actor", payer: "$actor" },
          accounts: { pool: "@pool.pool", mint_a: "@usdc", mint_b: "@sol" },
          args: { amount_a: 1_000_000_000, amount_b: 2_000_000_000_000 },
          args_for: { ben: { amount_a: 10_000_000_000, amount_b: 20_000_000_000_000 } },
          expect: [{ account: "@seed[$actor].depositor_account_liquidity", owner: "token", amount_gt: 0 }]
        }
      ],
      exports: [
        { role: "amm", from: "@amm.amm" },
        { role: "pool", from: "@pool.pool" },
        { role: "depositor_account_liquidity", from: "@seed[$actor].depositor_account_liquidity", per_actor: true }
      ]
    }
  };
}
