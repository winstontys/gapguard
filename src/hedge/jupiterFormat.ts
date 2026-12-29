import { readFileSync } from "node:fs";

/*
 * Reads Jupiter's swap instructions the way Jupiter's own program does: from the front, field by field. Its
 * program ignores extra bytes at the end, so reading only the last ones could be fooled by a copy placed there.
 * The format comes from scripts/jupiter-format.mjs.
 */

type Shape = string | { option: Shape } | { vec: Shape } | { array: [Shape, number] } | { type: string };
interface Format {
  instructions: Record<InstructionName, { args: [string, Shape][]; accounts: string[] }>;
  types: Record<string, { struct?: Shape[]; enum?: [string, ...Shape[]][] }>;
}
export type InstructionName = "route" | "shared_accounts_route";

const format = JSON.parse(readFileSync(new URL("./jupiterFormat.json", import.meta.url), "utf8")) as Format;
const NAMES: Record<string, InstructionName> = { e517cb977ae3ad2a: "route", c1209b3341d69c81: "shared_accounts_route" };
const SIZES: Record<string, number> = { bool: 1, u8: 1, i8: 1, u16: 2, i16: 2, u32: 4, i32: 4, u64: 8, i64: 8, u128: 16, i128: 16, pubkey: 32 };

export interface SwapInstruction {
  name: InstructionName;
  inAmount: bigint;
  quotedOutAmount: bigint;
  slippageBps: number;
  platformFeeBps: number;
  /** Where each named account is in the instruction's list. */
  accounts: Record<string, number>;
}

class Reader {
  at = 0;
  constructor(private readonly data: Buffer) {}

  take(size: number): Buffer {
    const part = this.data.subarray(this.at, this.at + size);
    if (part.length !== size) throw new Error("it is cut short");
    this.at += size;
    return part;
  }

  skip(shape: Shape): void {
    if (typeof shape === "string") {
      const size = SIZES[shape];
      if (size === undefined) throw new Error(`it has an unknown field (${shape})`);
      this.take(size);
    } else if ("option" in shape) {
      const some = this.take(1)[0];
      if (some === 1) this.skip(shape.option);
      else if (some !== 0) throw new Error("it is malformed");
    } else if ("vec" in shape) {
      const count = this.take(4).readUInt32LE(0);
      for (let i = 0; i < count; i++) this.skip(shape.vec);
    } else if ("array" in shape) {
      for (let i = 0; i < shape.array[1]; i++) this.skip(shape.array[0]);
    } else {
      const type = format.types[shape.type];
      const fields = type?.struct ?? type?.enum?.[this.take(1)[0]!]?.slice(1);
      if (!fields) throw new Error("it goes through a kind of pool this app doesn't know");
      for (const field of fields) this.skip(field);
    }
  }
}

/** Throws if it isn't one of the two known swap instructions, read to its very last byte. */
export function readSwapInstruction(data: Buffer): SwapInstruction {
  const name = NAMES[data.subarray(0, 8).toString("hex")];
  if (!name) throw new Error("it uses a Jupiter instruction this app doesn't know");
  const { args, accounts } = format.instructions[name];
  const reader = new Reader(data.subarray(8));
  const values: Record<string, Buffer> = {};
  for (const [field, shape] of args) {
    const from = reader.at;
    reader.skip(shape);
    values[field] = data.subarray(8 + from, 8 + reader.at);
  }
  if (8 + reader.at !== data.length) throw new Error("it has extra bytes at the end");
  return {
    name,
    inAmount: values.in_amount!.readBigUInt64LE(0),
    quotedOutAmount: values.quoted_out_amount!.readBigUInt64LE(0),
    slippageBps: values.slippage_bps!.readUInt16LE(0),
    platformFeeBps: values.platform_fee_bps!.readUInt8(0),
    accounts: Object.fromEntries(accounts.map((account, i) => [account, i])),
  };
}
