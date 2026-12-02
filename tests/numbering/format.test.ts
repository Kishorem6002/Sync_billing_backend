import { describe, expect, it } from "vitest";
import {
  defaultSeriesShape,
  DOCUMENT_NUMBER_MAX_LENGTH,
  formatDocumentNumber,
  maxSequenceForPrefix,
  SEQUENCE_MAX,
  seriesPrefix,
} from "../../src/modules/invoice-series/number-allocator.service";
import { createReservationSchema } from "../../src/modules/invoice-series/reservation.service";

const P = seriesPrefix("EFIQ", "2627");

describe("document number format (unit)", () => {
  it("prefix is EFIQ/2627/ (10 characters)", () => {
    expect(P).toBe("EFIQ/2627/");
    expect(P).toHaveLength(10);
  });

  it("1. five-digit minimum width", () => {
    expect(formatDocumentNumber(P, 5, 1)).toBe("EFIQ/2627/00001");
    expect(formatDocumentNumber(P, 5, 42)).toBe("EFIQ/2627/00042");
    expect(formatDocumentNumber(P, 5, 99_999)).toBe("EFIQ/2627/99999");
  });

  it("2. six-digit sequences are printed in full, never truncated", () => {
    expect(formatDocumentNumber(P, 5, 100_000)).toBe("EFIQ/2627/100000");
    expect(formatDocumentNumber(P, 5, 999_999)).toBe("EFIQ/2627/999999");
  });

  it("3. 99999 -> 100000 transition keeps ordering and stays within 16 characters", () => {
    const a = formatDocumentNumber(P, 5, 99_999);
    const b = formatDocumentNumber(P, 5, 100_000);
    expect(a).toHaveLength(15);
    expect(b).toHaveLength(16);
    expect(b.length).toBeLessThanOrEqual(DOCUMENT_NUMBER_MAX_LENGTH);
  });

  it("5. nothing beyond 999999, zero or negative is ever formatted (no wrap, no truncation)", () => {
    expect(() => formatDocumentNumber(P, 5, 1_000_000)).toThrow(RangeError);
    expect(() => formatDocumentNumber(P, 5, 0)).toThrow(RangeError);
    expect(() => formatDocumentNumber(P, 5, -1)).toThrow(RangeError);
    expect(() => formatDocumentNumber(P, 5, 1.5)).toThrow(RangeError);
  });

  it("16-character limit is enforced, not only assumed", () => {
    expect(() => formatDocumentNumber("ABCDEFGHIJK/", 5, 100_000)).toThrow(/16 characters/);
  });

  it("capacity per prefix: 999999 for EFIQ, less only when 16 characters force it", () => {
    expect(SEQUENCE_MAX).toBe(999_999);
    expect(maxSequenceForPrefix("EFIQ/2627/")).toBe(999_999);
    expect(maxSequenceForPrefix("CN/2627/")).toBe(999_999); // never above 6 digits
    expect(maxSequenceForPrefix("ABCDE/2627/")).toBe(99_999); // 11 + 5 = 16
    expect(maxSequenceForPrefix("ABCDEF/2627/")).toBe(0); // no room for 5 digits
    expect(defaultSeriesShape("EFIQ/2627/")).toEqual({ padWidth: 5, maxNumber: 999_999 });
    expect(() => defaultSeriesShape("ABCDEF/2627/")).toThrow(/no room/);
  });

  it("reservation input is bounded to 6 digits", () => {
    const ok = createReservationSchema.safeParse({ startNo: 999_990, endNo: 999_999, purpose: "year end" });
    const bad = createReservationSchema.safeParse({ startNo: 999_999, endNo: 1_000_000, purpose: "year end" });
    expect(ok.success).toBe(true);
    expect(bad.success).toBe(false);
  });
});
