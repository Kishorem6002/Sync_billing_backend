import { describe, expect, it } from "vitest";
import { pdfDate, pinPdfTimestamps } from "../../src/modules/pdf/pdf-normalize";

const skiaLike = (creation: string, mod: string) =>
  Buffer.from(
    `%PDF-1.4\n1 0 obj\n<</Type /Catalog /Pages 2 0 R>>\nendobj\n5 0 obj\n<</Producer (Skia/PDF m158)\n/CreationDate (${creation})\n/ModDate (${mod})>>\nendobj\nxref\n0 6\ntrailer\n<</Size 6 /Root 1 0 R /Info 5 0 R>>\nstartxref\n120\n%%EOF\n`,
    "latin1",
  );

describe("PDF timestamp pinning (deterministic re-render)", () => {
  const issued = new Date("2026-12-01T10:15:30.123Z");

  it("formats the PDF date in UTC with the same width Chrome uses", () => {
    expect(pdfDate(issued)).toBe("D:20261201101530+00'00'");
    expect(pdfDate(issued)).toHaveLength("D:20261130131309+00'00'".length);
  });

  it("two renders that differ only by render time become byte-identical and keep their length", () => {
    const a = skiaLike("D:20261130131309+00'00'", "D:20261130131309+00'00'");
    const b = skiaLike("D:20261130131310+00'00'", "D:20261130131310+00'00'");
    expect(a.equals(b)).toBe(false);
    const pa = pinPdfTimestamps(a, issued);
    const pb = pinPdfTimestamps(b, issued);
    expect(pa.pinned && pb.pinned).toBe(true);
    expect(pa.pdf.equals(pb.pdf)).toBe(true);
    expect(pa.pdf.length).toBe(a.length); // xref offsets stay valid
    expect(pa.pdf.toString("latin1")).toContain("/CreationDate (D:20261201101530+00'00')");
    expect(a.toString("latin1")).toContain("131309"); // input buffer untouched
  });

  it("leaves output unchanged when the shape is unexpected (never guesses)", () => {
    const twoCreation = Buffer.concat([skiaLike("D:20261130131309+00'00'", "D:20261130131309+00'00'"), Buffer.from("/CreationDate (D:20261130131309+00'00')")]);
    expect(pinPdfTimestamps(twoCreation, issued).pinned).toBe(false);
    const shortFormat = skiaLike("D:20261130131309Z", "D:20261130131309Z");
    const r = pinPdfTimestamps(shortFormat, issued);
    expect(r.pinned).toBe(false);
    expect(r.pdf.equals(shortFormat)).toBe(true);
    expect(pinPdfTimestamps(Buffer.from("%PDF-1.4 no info"), issued).pinned).toBe(false);
  });
});
