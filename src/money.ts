/**
 * Exact decimal handling with bigint. Floats never touch money here.
 */

/** Parses a decimal string like "12.5" into minor units with the given decimals. */
export function toMinor(amount: string, decimals: number): bigint {
  const m = /^(\d{1,30})(?:\.(\d+))?$/.exec(amount.trim());
  if (!m) throw new RangeError("amount must be a positive decimal number");
  const frac = m[2] ?? "";
  if (frac.length > decimals) throw new RangeError(`at most ${decimals} decimal places`);
  return BigInt(m[1]! + frac.padEnd(decimals, "0"));
}

/** Formats minor units as a decimal string, trimming trailing zeros. */
export function fromMinor(minor: bigint, decimals: number): string {
  const neg = minor < 0n;
  const s = (neg ? -minor : minor).toString().padStart(decimals + 1, "0");
  const whole = s.slice(0, s.length - decimals);
  const frac = s.slice(s.length - decimals).replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}

/**
 * Converts a fiat amount to token minor units at `fiatPerUnit` (for example
 * 129.5 KES per USD), rounding UP so the merchant is never short-changed.
 */
export function fiatToToken(fiatAmount: string, fiatPerUnit: string, tokenDecimals: number): bigint {
  const fiatCents = toMinor(fiatAmount, 2);
  const rateMicro = toMinor(fiatPerUnit, 6);
  if (fiatCents <= 0n || rateMicro <= 0n) throw new RangeError("amount and rate must be positive");
  // token = fiatCents/100 / (rateMicro/1e6) * 10^d = fiatCents * 1e6 * 10^d / (100 * rateMicro)
  const num = fiatCents * 1_000_000n * 10n ** BigInt(tokenDecimals);
  const den = 100n * rateMicro;
  return (num + den - 1n) / den;
}
