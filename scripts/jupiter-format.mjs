/**
 * Writes src/hedge/jupiterFormat.json: how Jupiter's program reads the two swap instructions this app accepts. It comes from
 * the description Jupiter publishes on Solana. Run it by hand when swaps are refused because of a new kind of pool, and read the diff.
 *   node scripts/jupiter-format.mjs [rpc url]
 */
import { writeFileSync } from "node:fs";
import { AnchorProvider, Program } from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";

const JUPITER = new PublicKey("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4");
const snake = (name) => name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`).replace(/^_/, "");

const connection = new Connection(process.argv[2] ?? "https://api.mainnet-beta.solana.com");
const provider = new AnchorProvider(connection, { publicKey: Keypair.generate().publicKey }, {});
const idl = await Program.fetchIdl(JUPITER, provider);
if (!idl) throw new Error("Jupiter publishes no description on Solana");

const types = {};
const fieldType = (field) => (typeof field === "object" && "name" in field ? field.type : field);
/** Keeps only shapes: a name for a plain value, or option, vec, array and named types. */
function shape(type) {
  if (typeof type === "string") return type === "publicKey" ? "pubkey" : type;
  if (type.option) return { option: shape(type.option) };
  if (type.vec) return { vec: shape(type.vec) };
  if (type.array) return { array: [shape(type.array[0]), type.array[1]] };
  const name = typeof type.defined === "string" ? type.defined : type.defined?.name;
  if (!name) throw new Error(`unknown type ${JSON.stringify(type)}`);
  if (!(name in types)) {
    types[name] = null;
    const { type: def } = idl.types.find((t) => t.name === name);
    types[name] =
      def.kind === "struct"
        ? { struct: def.fields.map((f) => shape(fieldType(f))) }
        : { enum: def.variants.map((v) => [v.name, ...(v.fields ?? []).map((f) => shape(fieldType(f)))]) };
  }
  return { type: name };
}

const instructions = {};
for (const wanted of ["route", "shared_accounts_route"]) {
  const ix = idl.instructions.find((i) => snake(i.name) === wanted);
  instructions[wanted] = { args: ix.args.map((a) => [snake(a.name), shape(a.type)]), accounts: ix.accounts.map((a) => snake(a.name)) };
}
const file = new URL("../src/hedge/jupiterFormat.json", import.meta.url);
writeFileSync(file, `${JSON.stringify({ instructions, types }).replace(/\],\["/g, '],\n["')}\n`);
console.log(JSON.stringify(instructions, null, 1), Object.entries(types).map(([n, t]) => `${n}: ${t.enum ? `${t.enum.length} kinds` : `${t.struct.length} fields`}`));
