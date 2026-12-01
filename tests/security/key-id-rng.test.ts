import { describe, expect, it } from "vitest";
import { generateKeyId } from "../../src/shared/security/secrets";

/** The key-ID alphabet: lowercase letters without l, digits 2-9 (no 0/1/l to avoid misreading). */
const ALPHABET = "abcdefghijkmnopqrstuvwxyz23456789";
const SUFFIX = /^[a-km-z2-9]{10}$/;

/** Pearson chi-square statistic of observed character counts against a uniform distribution. */
function chiSquare(text: string): number {
  const counts = new Map<string, number>([...ALPHABET].map((c) => [c, 0]));
  for (const c of text) counts.set(c, counts.get(c)! + 1);
  const expected = text.length / ALPHABET.length;
  let x2 = 0;
  for (const n of counts.values()) x2 += (n - expected) ** 2 / expected;
  return x2;
}

/**
 * 32 degrees of freedom: P(X² > 100) < 1e-8 for a uniform source, so a correct generator
 * essentially never fails, while the old `byte % 33` selection scores ~610 on 200,000 characters.
 */
const CHI_SQUARE_LIMIT = 100;
const SAMPLE_KEYS = 20_000; // 200,000 characters

describe("API key ID generation (unbiased random characters)", () => {
  it("keeps the public key-ID format: <code>_<env>_<10 characters of the alphabet>", () => {
    expect(generateKeyId("EFIQ_ATS", "production")).toMatch(/^efiq_ats_prod_[a-km-z2-9]{10}$/);
    expect(generateKeyId("EFIQ_ATS", "staging")).toMatch(/^efiq_ats_stg_[a-km-z2-9]{10}$/);
    expect(generateKeyId("EFIQ_ATS", "development")).toMatch(/^efiq_ats_dev_[a-km-z2-9]{10}$/);
    expect(generateKeyId("EFIQ_ATS", "test")).toMatch(/^efiq_ats_dev_[a-km-z2-9]{10}$/);
  });

  it("only ever emits alphabet characters, including both ends of the alphabet", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 5_000; i++) {
      const suffix = generateKeyId("x", "production").slice("x_prod_".length);
      expect(suffix).toMatch(SUFFIX);
      for (const c of suffix) seen.add(c);
    }
    expect(seen.has(ALPHABET[0]!)).toBe(true);
    expect(seen.has(ALPHABET.at(-1)!)).toBe(true);
    expect(seen.size).toBe(ALPHABET.length);
  });

  it("draws characters uniformly (chi-square goodness of fit)", () => {
    let text = "";
    for (let i = 0; i < SAMPLE_KEYS; i++) text += generateKeyId("x", "production").slice("x_prod_".length);
    expect(text).toHaveLength(SAMPLE_KEYS * 10);
    expect(chiSquare(text)).toBeLessThan(CHI_SQUARE_LIMIT);
  });

  it("the uniformity check detects the previous modulo bias (256 % 33 != 0)", () => {
    // Exact output distribution of the old `ALPHABET[byte % 33]`: every byte value equally often,
    // so the first 25 characters appear 8/256 of the time and the last 8 only 7/256. Built
    // deterministically (no random source) at the same sample size as the test above.
    let biased = "";
    for (let rep = 0; rep < Math.round((SAMPLE_KEYS * 10) / 256); rep++) {
      for (let byte = 0; byte < 256; byte++) biased += ALPHABET[byte % ALPHABET.length];
    }
    expect(chiSquare(biased)).toBeGreaterThan(CHI_SQUARE_LIMIT);
  });

  it("does not repeat key IDs across a large sample", () => {
    const ids = new Set(Array.from({ length: 10_000 }, () => generateKeyId("x", "production")));
    expect(ids.size).toBe(10_000);
  });
});
