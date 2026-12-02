"""Decimal semantics: values stored as integer minor units + declared scale.

Rules:
* No binary floating point anywhere in the domain path. Literal strings are parsed
  exactly into integer minor units.
* Input with more fractional digits than the field's declared scale is rejected
  (`decimal_precision`), never silently rounded.
* Empty / null is distinct from 0.
"""

MAX_INT_DIGITS = 12


def parse_decimal_to_minor(value, scale: int) -> int:
    """Parse a literal into integer minor units at `scale`.

    Accepted inputs: int (no fraction allowed if scale > 0? -> int is allowed; value*10^scale),
    or string like '-12.30', '0.10', '+.5', '7'.
    Rejects: float, bool, NaN/Inf, more fractional digits than scale, overflow,
    exponent notation.
    Raises ValueError with a message.
    """
    if isinstance(value, bool):
        raise ValueError("布尔值不是十进制数")
    if isinstance(value, int):
        # Integer literal only allowed when scale is 0, otherwise still exact:
        major = value
        frac_digits = ""
        sign = -1 if major < 0 else 1
        major = abs(major)
        return sign * (major * 10 ** scale)
    if not isinstance(value, str):
        raise ValueError("十进制数必须以字符串或整数给出，禁止二进制浮点")
    s = value.strip()
    if s == "":
        raise ValueError("十进制数为空字符串")
    neg = False
    if s[0] in "+-":
        neg = s[0] == "-"
        s = s[1:]
    if s == "":
        raise ValueError("缺少数字")
    if any(ch.isalpha() or ch in "eE" for ch in s):
        raise ValueError("不支持指数/字母表示")
    parts = s.split(".")
    if len(parts) > 2:
        raise ValueError("小数点过多")
    int_part = parts[0]
    frac_part = parts[1] if len(parts) == 2 else ""
    if int_part == "" and frac_part == "":
        raise ValueError("缺少数字")
    digits_ok = all(ch.isdigit() for ch in int_part) and all(ch.isdigit() for ch in frac_part)
    if not digits_ok:
        raise ValueError("包含非数字字符")
    if len(frac_part) > scale:
        raise ValueError(f"小数位 {len(frac_part)} 超过声明精度 {scale}")
    int_part = int_part or "0"
    if len(int_part.lstrip("0")) > MAX_INT_DIGITS:
        raise ValueError(f"整数部分超过 {MAX_INT_DIGITS} 位上限")
    padded_frac = frac_part + "0" * (scale - len(frac_part))
    minor = int(int_part) * (10 ** scale) + (int(padded_frac) if padded_frac else 0)
    return -minor if neg else minor


def format_minor(value: int, scale: int) -> str:
    """Format minor units as exact decimal string."""
    if value is None:
        return ""
    neg = value < 0
    v = abs(int(value))
    if scale == 0:
        s = str(v)
    else:
        base = 10 ** scale
        whole, frac = divmod(v, base)
        s = f"{whole}.{frac:0{scale}d}"
    return ("-" + s) if neg else s


def canonical_value(field: dict, raw):
    """Convert a raw answer into canonical storage form for `field` type.

    Returns (ok, canonical, error_code, error_message).
    Canonical forms: text->str, boolean->bool, single_select->str value,
    decimal->int minor units. Missing/None -> (True, None).
    """
    ftype = field["type"]
    if raw is None:
        return True, None, None, None
    if ftype == "text":
        if not isinstance(raw, str):
            return False, None, "text_type", "文本字段只接受字符串"
        if len(raw) > 2000:
            return False, None, "text_length", "文本长度超过 2000"
        return True, raw, None, None
    if ftype == "boolean":
        if not isinstance(raw, bool):
            return False, None, "bool_type", "布尔字段只接受 true/false"
        return True, raw, None, None
    if ftype == "single_select":
        vals = {o["value"] for o in field.get("options") or []}
        if not isinstance(raw, str) or raw not in vals:
            return False, None, "select_value", f"选项值 {raw!r} 不在该字段的可选列表中"
        return True, raw, None, None
    if ftype == "decimal":
        if isinstance(raw, float) or isinstance(raw, bool):
            return False, None, "decimal_float", "十进制字段禁止二进制浮点/布尔输入"
        try:
            minor = parse_decimal_to_minor(raw, field["scale"])
        except ValueError as e:
            return False, None, "decimal_precision", str(e)
        return True, minor, None, None
    return False, None, "type", "未知字段类型"
