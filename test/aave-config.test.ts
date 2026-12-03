import { describe, expect, it } from "vitest";

function flag(bitmap: bigint, position: bigint): boolean {
  return ((bitmap >> position) & 1n) === 1n;
}

describe("Aave V3 reserve configuration bit decoding", () => {
  it("decodes active, frozen, paused and flash-loan flags", () => {
    const bitmap = (1n << 56n) | (1n << 63n);
    expect(flag(bitmap, 56n)).toBe(true);
    expect(flag(bitmap, 57n)).toBe(false);
    expect(flag(bitmap, 60n)).toBe(false);
    expect(flag(bitmap, 63n)).toBe(true);
  });
});
