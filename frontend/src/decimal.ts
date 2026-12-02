// Exact decimal handling. Domain values are integer minor units; no floats are
// used for arithmetic. Literals are strings ("0.10", "-3", "12.5").
export const MAX_INT_DIGITS = 12;
export const MAX_SCALE = 6;

export function parseMinor(value: unknown, scale: number): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "boolean") throw new DecimalError("布尔值不是十进制数");
  if (typeof value === "number") {
    if (!Number.isInteger(value)) throw new DecimalError("禁止二进制浮点小数，请用十进制字符串");
    const sign = value < 0 ? -1n : 1n;
    return sign * BigInt(Math.abs(value)) * 10n ** BigInt(scale);
  }
  if (typeof value !== "string") throw new DecimalError("十进制数必须以字符串或整数给出");
  let s = value.trim();
  if (s === "") throw new DecimalError("十进制数为空字符串");
  let neg = false;
  if (s[0] === "+" || s[0] === "-") {
    neg = s[0] === "-";
    s = s.slice(1);
  }
  if (s === "") throw new DecimalError("缺少数字");
  if (/[a-zA-Z]/.test(s)) throw new DecimalError("不支持指数/字母表示");
  const parts = s.split(".");
  if (parts.length > 2) throw new DecimalError("小数点过多");
  const intPart = parts[0];
  const fracPart = parts[1] ?? "";
  if (intPart === "" && fracPart === "") throw new DecimalError("缺少数字");
  if (!/^\d*$/.test(intPart) || !/^\d*$/.test(fracPart)) throw new DecimalError("包含非数字字符");
  if (fracPart.length > scale) throw new DecimalError(`小数位 ${fracPart.length} 超过声明精度 ${scale}`);
  const ip = intPart === "" ? "0" : intPart.replace(/^0+/g, "") || "0";
  if (ip.length > MAX_INT_DIGITS) throw new DecimalError(`整数部分超过 ${MAX_INT_DIGITS} 位上限`);
  const padded = fracPart + "0".repeat(scale - fracPart.length);
  let minor = BigInt(ip) * 10n ** BigInt(scale);
  if (padded) minor += BigInt(padded);
  return neg ? -minor : minor;
}

export function formatMinor(value: bigint, scale: number): string {
  const neg = value < 0n;
  const v = neg ? -value : value;
  let s: string;
  if (scale === 0) {
    s = v.toString();
  } else {
    const base = 10n ** BigInt(scale);
    const whole = v / base;
    const frac = v % base;
    s = `${whole}.${frac.toString().padStart(scale, "0")}`;
  }
  return neg ? `-${s}` : s;
}

export class DecimalError extends Error {}
