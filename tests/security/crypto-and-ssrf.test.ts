import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { callbackBody, callbackHeaders } from "../../src/modules/callbacks/callback-signature.service";
import { assertCallbackUrl, isAddressAllowed, isPublicAddress } from "../../src/modules/callbacks/callback-url.guard";
import { postJson } from "../../src/modules/callbacks/callback.service";
import { hashPassword, verifyPassword } from "../../src/modules/auth/password.service";
import { csrfTokenMatches } from "../../src/modules/auth/session.service";
import { SecretCipher } from "../../src/shared/security/encryption";
import { clientVerifyCallback } from "../helpers/client-signing";

const policy = { privateHostSuffixes: [".railway.internal"] };

describe("callback signing", () => {
  it("is verifiable by the app's shared client exactly as documented", () => {
    const secret = "whsec_test";
    const body = callbackBody({
      eventId: "11111111-1111-4111-8111-111111111111",
      eventName: "invoice.generated",
      createdAt: new Date(),
      payload: { source_transaction_id: "t1", invoice_number: "EFIQ/2627/00046" },
    });
    const h = callbackHeaders(secret, body, "11111111-1111-4111-8111-111111111111");
    const event = clientVerifyCallback(secret, body, h["X-Timestamp"], h["X-Signature"]);
    expect(event?.event).toBe("invoice.generated");
    expect(event?.event_id).toBe("11111111-1111-4111-8111-111111111111");
    expect(clientVerifyCallback(secret, body.replace("00046", "00047"), h["X-Timestamp"], h["X-Signature"])).toBeNull();
    expect(clientVerifyCallback("whsec_other", body, h["X-Timestamp"], h["X-Signature"])).toBeNull();
  });
});

describe("callback URL SSRF guard", () => {
  it("requires https for public hosts and allows http only to registered private suffixes", () => {
    expect(assertCallbackUrl("https://ats.efiqone.com/api/webhooks/billing", policy).hostname).toBe("ats.efiqone.com");
    expect(assertCallbackUrl("http://ats-backend.railway.internal:8080/hook", policy).port).toBe("8080");
    expect(() => assertCallbackUrl("http://ats.efiqone.com/hook", policy)).toThrow(/https/);
    expect(() => assertCallbackUrl("https://user:pw@ats.efiqone.com/", policy)).toThrow(/credentials/);
    expect(() => assertCallbackUrl("https://10.0.0.5/hook", policy)).toThrow(/hostname/);
    expect(() => assertCallbackUrl("https://[::1]/hook", policy)).toThrow(/hostname/);
    expect(() => assertCallbackUrl("file:///etc/passwd", policy)).toThrow();
    expect(() => assertCallbackUrl("http://evil.railway.internal.attacker.com/", policy)).toThrow(/https/);
  });

  it("classifies addresses", () => {
    for (const ip of [
      "127.0.0.1",
      "10.1.2.3",
      "172.16.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "::1",
      "fd12::1",
      "fe80::1",
      "::ffff:127.0.0.1",
      "0.0.0.0",
    ]) {
      expect(isPublicAddress(ip), ip).toBe(false);
    }
    for (const ip of ["8.8.8.8", "13.235.1.1", "2606:4700::1111"]) expect(isPublicAddress(ip), ip).toBe(true);
  });

  it("allows private addresses only for registered private hosts, never metadata/link-local", () => {
    expect(isAddressAllowed("ats.railway.internal", "fd12:3456::1", policy)).toBe(true);
    expect(isAddressAllowed("ats.example.com", "fd12:3456::1", policy)).toBe(false);
    expect(isAddressAllowed("ats.railway.internal", "169.254.169.254", policy)).toBe(false);
    expect(isAddressAllowed("ats.railway.internal", "fe80::1", policy)).toBe(false);
  });

  it("refuses to connect when DNS resolves to a blocked address (connect-time check)", async () => {
    const server = createServer((_req, res) => res.end("ok"));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    try {
      await expect(postJson(new URL(`http://localhost:${port}/hook`), "{}", {}, policy)).rejects.toMatchObject({ code: "EADDRNOTALLOWED" });
    } finally {
      server.close();
    }
  });
});

describe("secret encryption at rest", () => {
  const c = new SecretCipher(Buffer.alloc(32, 1).toString("base64"));
  it("round-trips and uses a fresh IV each time", () => {
    const a = c.encrypt("sk_secret");
    expect(a).not.toBe(c.encrypt("sk_secret"));
    expect(c.decrypt(a)).toBe("sk_secret");
    expect(a).not.toContain("sk_secret");
  });
  it("detects tampering and the wrong key", () => {
    const a = c.encrypt("sk_secret");
    const buf = Buffer.from(a.slice(3), "base64");
    buf[buf.length - 1]! ^= 1;
    expect(() => c.decrypt(`v1:${buf.toString("base64")}`)).toThrow();
    expect(() => new SecretCipher(Buffer.alloc(32, 2).toString("base64")).decrypt(a)).toThrow();
    expect(() => new SecretCipher(Buffer.alloc(16).toString("base64"))).toThrow();
  });
});

describe("admin passwords and CSRF", () => {
  it("hashes with scrypt and verifies", async () => {
    const h = await hashPassword("correct horse battery staple");
    expect(h.startsWith("scrypt$131072$8$1$")).toBe(true);
    expect(await verifyPassword("correct horse battery staple", h)).toBe(true);
    expect(await verifyPassword("wrong password!!", h)).toBe(false);
    expect(await verifyPassword("x", "bcrypt$garbage")).toBe(false);
  });
  it("compares CSRF tokens strictly", () => {
    expect(csrfTokenMatches("abc", "abc")).toBe(true);
    expect(csrfTokenMatches("abc", "abd")).toBe(false);
    expect(csrfTokenMatches(undefined, "abc")).toBe(false);
    expect(csrfTokenMatches("abc", undefined)).toBe(false);
  });
});
