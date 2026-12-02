import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { AppError } from "../../shared/errors/app.error";

/**
 * SSRF protection for callbacks.
 *  - Static rules (on registration and before each send): https only, except plain http to a
 *    host under an allowed private suffix (Railway private network); no credentials; no fragments.
 *  - Address rules (at connect time, via a custom DNS lookup): public addresses only, unless
 *    the hostname is under an allowed private suffix. Metadata/link-local is always blocked.
 */

export interface CallbackUrlPolicy {
  privateHostSuffixes: string[];
  /** Permitted only in local development (APP_ENV=development) for localhost webhook testing. */
  allowLocalhostHttp?: boolean;
}

export function isPrivateHostAllowed(hostname: string, policy: CallbackUrlPolicy): boolean {
  const h = hostname.toLowerCase();
  return policy.privateHostSuffixes.some((s) => s.length > 1 && h.endsWith(s) && h.length > s.length);
}

function isLocalhostAllowed(hostname: string, policy: CallbackUrlPolicy): boolean {
  return !!policy.allowLocalhostHttp && hostname.toLowerCase() === "localhost";
}

function isLoopbackAddress(ip: string): boolean {
  const v = ip.toLowerCase();
  return v === "127.0.0.1" || v === "::1" || v === "::ffff:127.0.0.1";
}

export function assertCallbackUrl(raw: string, policy: CallbackUrlPolicy): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new AppError("VALIDATION_FAILED", "Callback URL is not a valid URL");
  }
  if (url.username || url.password) throw new AppError("VALIDATION_FAILED", "Callback URL must not contain credentials");
  if (url.hash) throw new AppError("VALIDATION_FAILED", "Callback URL must not contain a fragment");
  const privateHost = isPrivateHostAllowed(url.hostname, policy) || isLocalhostAllowed(url.hostname, policy);
  if (url.protocol === "http:" && !privateHost) {
    throw new AppError("VALIDATION_FAILED", "Callback URL must use https (http is allowed only for private network hosts)");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new AppError("VALIDATION_FAILED", "Unsupported callback URL scheme");
  if (isIP(url.hostname.replace(/^\[|\]$/g, ""))) {
    throw new AppError("VALIDATION_FAILED", "Callback URL must use a hostname, not an IP address");
  }
  return url;
}

function ipv4ToInt(ip: string): number {
  return ip.split(".").reduce((acc, o) => (acc << 8) + Number(o), 0) >>> 0;
}

function inV4(ip: string, cidr: string): boolean {
  const [base, bitsStr] = cidr.split("/");
  const bits = Number(bitsStr);
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (ipv4ToInt(ip) & mask) === (ipv4ToInt(base!) & mask);
}

const V4_BLOCKED = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/4",
  "240.0.0.0/4",
];

/** Link-local / metadata ranges: blocked even for allowed private hosts. */
export function isAlwaysBlocked(ip: string): boolean {
  if (isIP(ip) === 4) return inV4(ip, "169.254.0.0/16") || inV4(ip, "0.0.0.0/8") || inV4(ip, "224.0.0.0/4");
  const v = ip.toLowerCase();
  return v.startsWith("fe8") || v.startsWith("fe9") || v.startsWith("fea") || v.startsWith("feb") || v === "::" || v.startsWith("ff");
}

export function isPublicAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return !V4_BLOCKED.some((c) => inV4(ip, c));
  if (family === 6) {
    const v = ip.toLowerCase();
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v);
    if (mapped) return isPublicAddress(mapped[1]!);
    if (v === "::1" || v === "::") return false;
    // fc00::/7 unique-local, fe80::/10 link-local, ff00::/8 multicast, 2001:db8::/32 documentation, 64:ff9b::/96 NAT64
    if (/^f[cd]/.test(v) || /^fe[89ab]/.test(v) || v.startsWith("ff") || v.startsWith("2001:db8") || v.startsWith("64:ff9b")) return false;
    return true;
  }
  return false;
}

export function isAddressAllowed(hostname: string, ip: string, policy: CallbackUrlPolicy): boolean {
  if (isAlwaysBlocked(ip)) return false;
  if (isLocalhostAllowed(hostname, policy) && isLoopbackAddress(ip)) return true;
  return isPublicAddress(ip) || isPrivateHostAllowed(hostname, policy);
}

/** Resolve-and-check, used to pre-validate before connecting (connect-time check repeats it). */
export async function resolveAllowedAddress(hostname: string, policy: CallbackUrlPolicy): Promise<{ address: string; family: number }> {
  const addrs = await lookup(hostname, { all: true, verbatim: true });
  if (addrs.length === 0) throw new AppError("VALIDATION_FAILED", "Callback host did not resolve");
  for (const a of addrs) {
    if (!isAddressAllowed(hostname, a.address, policy)) {
      throw new AppError("VALIDATION_FAILED", "Callback host resolves to a disallowed address");
    }
  }
  return addrs[0]!;
}
