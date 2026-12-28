import { describe, expect, it } from "vitest";
import { splitMessage } from "../src/telegram/format.js";

describe("long Telegram messages", () => {
  it("are cut between paragraphs, else between lines, and lose nothing", () => {
    const section = `*TSLA*\n${"x".repeat(300)}`;
    const parts = splitMessage(Array(30).fill(section).join("\n\n"));
    expect(parts.length).toBeGreaterThan(1);
    expect(Math.max(...parts.map((p) => p.length))).toBeLessThanOrEqual(4000);
    expect(parts.join("\n\n")).toBe(Array(30).fill(section).join("\n\n"));
    expect(splitMessage("aaa\nbbb", 5)).toEqual(["aaa", "bbb"]);
    expect(splitMessage("abcdef", 4)).toEqual(["abcd", "ef"]);
    expect(splitMessage("short")).toEqual(["short"]);
  });
});
