/**
 * Exact money arithmetic. Amounts are integer paise (bigint); quantities are integer
 * thousandths. Inputs arrive as decimal strings and are never converted through floats.
 */

const MONEY_RE = /^(\d{1,12})(?:\.(\d{1,2}))?$/;
const QTY_RE = /^(\d{1,9})(?:\.(\d{1,3}))?$/;

export function parseMoney(value: string): bigint {
  const m = MONEY_RE.exec(value);
  if (!m) throw new RangeError(`Invalid amount "${value}"`);
  return BigInt(m[1]!) * 100n + BigInt((m[2] ?? "").padEnd(2, "0"));
}

export function parseQuantity(value: string): bigint {
  const m = QTY_RE.exec(value);
  if (!m) throw new RangeError(`Invalid quantity "${value}"`);
  return BigInt(m[1]!) * 1000n + BigInt((m[2] ?? "").padEnd(3, "0"));
}

export const isMoneyString = (v: string) => MONEY_RE.test(v);
export const isQuantityString = (v: string) => QTY_RE.test(v);

/** paise -> "1234.50" */
export function formatMoney(paise: bigint): string {
  const neg = paise < 0n;
  const abs = neg ? -paise : paise;
  const s = `${abs / 100n}.${(abs % 100n).toString().padStart(2, "0")}`;
  return neg ? `-${s}` : s;
}

/** thousandths -> "1.5" style string without trailing zeros */
export function formatQuantity(milli: bigint): string {
  const whole = milli / 1000n;
  const frac = (milli % 1000n).toString().padStart(3, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole.toString();
}

/** Rounds numerator/denominator half away from zero, for non-negative inputs. */
export function divRoundHalfUp(numerator: bigint, denominator: bigint): bigint {
  if (numerator < 0n || denominator <= 0n) throw new RangeError("divRoundHalfUp expects numerator >= 0, denominator > 0");
  return (2n * numerator + denominator) / (2n * denominator);
}

/** Indian-grouped rupees for display, e.g. 123456789 paise -> "12,34,567.89". */
export function formatInr(paise: bigint): string {
  const [whole, frac] = formatMoney(paise < 0n ? -paise : paise).split(".");
  const w = whole!;
  const last3 = w.slice(-3);
  const rest = w.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ",");
  return `${paise < 0n ? "-" : ""}${rest ? `${rest},${last3}` : last3}.${frac}`;
}
