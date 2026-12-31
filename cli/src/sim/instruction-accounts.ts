// One flat account list per IDL instruction.
//
// Anchor nests a reused accounts struct as a group (`{ name, accounts: [...] }`),
// but the transaction takes one account per member, in order. Everything that
// reads an instruction's accounts (codegen, lint, init, the Anchor source
// reader) flattens here, so they agree on each member's name: its own, or
// `<group>_<member>` when another account of the instruction has that name.
// References inside `pda` and `relations` are rewritten to those names.

export interface AccountNode<T> {
  name: string;
  item?: T;
  /** A group's members; absent for one account. */
  members?: AccountNode<T>[];
}

export interface FlatAccount<T> {
  name: string;
  /** Group names, outermost first, then the account's own name. */
  path: string[];
  item: T;
}

export function flattenAccountNodes<T>(nodes: readonly AccountNode<T>[]): FlatAccount<T>[] {
  const leaves: Array<{ path: string[]; item: T }> = [];
  const visit = (entries: readonly AccountNode<T>[], groups: string[]): void => {
    for (const entry of entries) {
      const path = [...groups, entry.name];
      if (entry.members) visit(entry.members, path);
      else if (entry.item !== undefined) leaves.push({ path, item: entry.item });
    }
  };
  visit(nodes, []);

  const uses = new Map<string, number>();
  for (const { path } of leaves) uses.set(path.at(-1)!, (uses.get(path.at(-1)!) ?? 0) + 1);
  const taken = new Set(leaves.filter(({ path }) => path.length === 1).map(({ path }) => path[0]!));
  return leaves.map(({ path, item }) => {
    const own = path.at(-1)!;
    if (path.length === 1 || uses.get(own) === 1) return { name: own, path, item };
    const base = path.join("_");
    let name = base;
    for (let suffix = 2; taken.has(name) || uses.has(name); suffix += 1) name = `${base}_${suffix}`;
    taken.add(name);
    return { name, path, item };
  });
}

/**
 * The account a dotted path written inside the group `scope` names, and the
 * segments left after it (`accounts.market.params_hash` names the member
 * `market`, field `params_hash`). The innermost scope that knows it wins.
 */
export function resolveAccountPath<T>(
  accounts: readonly FlatAccount<T>[],
  scope: readonly string[],
  segments: readonly string[]
): { account: FlatAccount<T>; rest: string[] } | undefined {
  for (let depth = scope.length; depth >= 0; depth -= 1) {
    const full = [...scope.slice(0, depth), ...segments];
    const account = accounts.find(
      (candidate) => candidate.path.length <= full.length && candidate.path.every((part, index) => part === full[index])
    );
    if (account && account.path.length > depth) return { account, rest: full.slice(account.path.length) };
  }
  return undefined;
}

type RawAccount = Record<string, unknown> & { name: string };

/** An IDL instruction's raw `accounts`, groups flattened. Entries without a name are left out. */
export function flattenIdlAccounts(raw: unknown): RawAccount[] {
  const flat = flattenAccountNodes(accountNodes(raw));
  return flat.map(({ name, path, item }) => {
    const scope = path.slice(0, -1);
    return {
      ...item,
      name,
      ...(Array.isArray(item.relations)
        ? { relations: item.relations.map((relation) => (typeof relation === "string" ? rewrite(flat, scope, relation) : relation)) }
        : {}),
      ...(record(item.pda) ? { pda: rewritePda(flat, scope, record(item.pda)!) } : {})
    };
  });
}

function accountNodes(raw: unknown): AccountNode<RawAccount>[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((value): AccountNode<RawAccount>[] => {
    const entry = record(value);
    if (!entry || typeof entry.name !== "string" || entry.name.length === 0) return [];
    if (Array.isArray(entry.accounts)) return [{ name: entry.name, members: accountNodes(entry.accounts) }];
    return [{ name: entry.name, item: entry as RawAccount }];
  });
}

function rewritePda(flat: readonly FlatAccount<RawAccount>[], scope: string[], pda: Record<string, unknown>): Record<string, unknown> {
  const reference = (value: unknown): unknown => {
    const part = record(value);
    if (!part || part.kind !== "account" || typeof part.path !== "string") return value;
    const found = resolveAccountPath(flat, scope, part.path.split("."));
    if (!found) return value;
    const { account: type, ...kept } = part;
    // Anchor annotates a path through a group with the group's struct, which is no account type.
    const throughGroup = part.path.split(".").length - found.rest.length > 1;
    return {
      ...kept,
      path: [found.account.name, ...found.rest].join("."),
      ...(type !== undefined && !throughGroup ? { account: type } : {})
    };
  };
  return {
    ...pda,
    ...(Array.isArray(pda.seeds) ? { seeds: pda.seeds.map(reference) } : {}),
    ...(pda.program !== undefined ? { program: reference(pda.program) } : {})
  };
}

function rewrite(flat: readonly FlatAccount<RawAccount>[], scope: string[], path: string): string {
  const found = resolveAccountPath(flat, scope, path.split("."));
  return found ? [found.account.name, ...found.rest].join(".") : path;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}
