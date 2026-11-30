import { describe, expect, it } from "vitest";
import { divRoundHalfUp, formatInr, formatMoney, formatQuantity, parseMoney, parseQuantity } from "../../src/shared/utils/money";
import { financialYearOf, istDateOnly, parseFyCode, toIsoDate } from "../../src/shared/utils/time";
import { isValidGstin } from "../../src/shared/utils/gstin";
import { canonicalJson, payloadHash } from "../../src/shared/utils/canonical-json";
import { formatDocumentNumber, seriesPrefix } from "../../src/modules/invoice-series/number-allocator.service";

describe("money", () => {
  it("parses decimal strings exactly into paise", () => {
    expect(parseMoney("0")).toBe(0n);
    expect(parseMoney("1000")).toBe(100000n);
    expect(parseMoney("1000.5")).toBe(100050n);
    expect(parseMoney("0.07")).toBe(7n);
    expect(parseMoney("999999999999.99")).toBe(99999999999999n);
  });
  it("rejects floats-in-disguise and junk", () => {
    for (const bad of ["1.005", "-1", "1e3", " 1", "1,000", "", ".5", "1."]) expect(() => parseMoney(bad)).toThrow();
  });
  it("parses quantities to thousandths", () => {
    expect(parseQuantity("1")).toBe(1000n);
    expect(parseQuantity("2.5")).toBe(2500n);
    expect(parseQuantity("0.001")).toBe(1n);
    expect(() => parseQuantity("1.0001")).toThrow();
  });
  it("rounds half up", () => {
    expect(divRoundHalfUp(5n, 10n)).toBe(1n);
    expect(divRoundHalfUp(4n, 10n)).toBe(0n);
    expect(divRoundHalfUp(15n, 10n)).toBe(2n);
    expect(divRoundHalfUp(0n, 7n)).toBe(0n);
  });
  it("formats", () => {
    expect(formatMoney(100050n)).toBe("1000.50");
    expect(formatMoney(7n)).toBe("0.07");
    expect(formatQuantity(2500n)).toBe("2.5");
    expect(formatInr(123456789n)).toBe("12,34,567.89");
    expect(formatInr(99900n)).toBe("999.00");
  });
});

describe("financial year (India, IST)", () => {
  it("changes on 1 April in IST, not UTC", () => {
    // 31 Mar 2027 18:29:59Z = 23:59:59 IST -> FY 2026-27
    expect(financialYearOf(new Date("2027-03-31T18:29:59Z")).code).toBe("2627");
    // 31 Mar 2027 18:30:00Z = 1 Apr 00:00 IST -> FY 2027-28
    expect(financialYearOf(new Date("2027-03-31T18:30:00Z")).code).toBe("2728");
  });
  it("dates invoices by the IST calendar day", () => {
    expect(toIsoDate(istDateOnly(new Date("2026-12-31T20:00:00Z")))).toBe("2027-01-01");
  });
  it("parses FY codes", () => {
    const fy = parseFyCode("2627");
    expect(toIsoDate(fy.start)).toBe("2026-04-01");
    expect(toIsoDate(fy.end)).toBe("2027-03-31");
    expect(() => parseFyCode("2629")).toThrow();
  });
});

describe("document numbers", () => {
  it("matches the documented format and the 16-character GST limit", () => {
    const n = formatDocumentNumber(seriesPrefix("EFIQ", "2627"), 5, 42);
    expect(n).toBe("EFIQ/2627/00042");
    expect(n.length).toBeLessThanOrEqual(16);
    expect(formatDocumentNumber(seriesPrefix("TCN", "2627"), 5, 1)).toBe("TCN/2627/00001");
  });
});

describe("GSTIN", () => {
  it("accepts a valid GSTIN and its checksum", () => {
    expect(isValidGstin("27AAPFU0939F1ZV")).toBe(true);
    expect(isValidGstin("33AAACE1234F1ZD")).toBe(true);
  });
  it("rejects bad checksum, format or state", () => {
    expect(isValidGstin("27AAPFU0939F1ZA")).toBe(false);
    expect(isValidGstin("27aapfu0939f1zv")).toBe(false);
    expect(isValidGstin("99AAPFU0939F1ZV")).toBe(false);
  });
});

describe("canonical JSON", () => {
  it("is insensitive to key order but not to values", () => {
    expect(canonicalJson({ b: 1, a: { d: [1, 2], c: "x" } })).toBe('{"a":{"c":"x","d":[1,2]},"b":1}');
    expect(payloadHash({ a: 1, b: 2 })).toBe(payloadHash({ b: 2, a: 1 }));
    expect(payloadHash({ a: 1 })).not.toBe(payloadHash({ a: 2 }));
    expect(payloadHash({ a: [1, 2] })).not.toBe(payloadHash({ a: [2, 1] }));
  });
});
