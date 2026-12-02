"""Conditional form engine: interpretation, compilation, verification.

Semantics (identical in the TypeScript client engine):
* Fields with no condition are always visible.
* Visibility is computed in topological order of the condition dependency graph
  (ties broken by field position, then id).
* A condition referencing a hidden field sees it as empty (null).
* Empty means "no value": explicit null / unanswered / hidden. It is NOT the same
  as decimal 0, boolean false, or the empty string "".
* Comparisons (equals / num) against an empty value are false; only isEmpty is
  true on an empty value. `not` negates.
* Hidden fields are excluded from effective answers and skip required checks.
"""
from __future__ import annotations

import hashlib
import json
import random
from typing import Any

from .decimal_util import canonical_value, format_minor, parse_decimal_to_minor
from .model import compute_graph, FIELD_TYPES

ENGINE_VERSION = 1


def definition_hash(definition: dict) -> str:
    payload = json.dumps(definition, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def _fields(definition: dict) -> list[dict]:
    return list(definition.get("fields") or [])


def _sort_key(f: dict):
    return (f.get("position", 0), f.get("id", ""))


def _normalize(fields_by_id: dict, answers: dict):
    canon: dict[str, Any] = {}
    invalid: dict[str, tuple[str, str]] = {}
    for fid, raw in (answers or {}).items():
        f = fields_by_id.get(fid)
        if f is None:
            continue
        ok, val, code, msg = canonical_value(f, raw)
        if ok:
            canon[fid] = val
        else:
            invalid[fid] = (code, msg)
    return canon, invalid


def _operand_canon(field: dict, operand):
    if field["type"] == "decimal":
        return parse_decimal_to_minor(operand, field["scale"])
    return operand


def eval_condition_interpreted(cond, eff: dict, fields_by_id: dict) -> bool:
    if cond is None:
        return True
    kind = cond["kind"]
    if kind == "and":
        return all(eval_condition_interpreted(it, eff, fields_by_id) for it in cond["items"])
    if kind == "or":
        return any(eval_condition_interpreted(it, eff, fields_by_id) for it in cond["items"])
    if kind == "not":
        return not eval_condition_interpreted(cond["item"], eff, fields_by_id)
    fid = cond["fieldId"]
    v = eff.get(fid)
    if kind == "isEmpty":
        return v is None
    if kind == "equals":
        if v is None:
            return False
        f = fields_by_id[fid]
        return v == _operand_canon(f, cond["operand"])
    if kind == "num":
        if v is None:
            return False
        f = fields_by_id[fid]
        operand = parse_decimal_to_minor(cond["operand"], f["scale"])
        op = cond["op"]
        return {"lt": v < operand, "le": v <= operand, "gt": v > operand, "ge": v >= operand}[op]
    return False


def _compile_cond(cond, fields_by_id) -> list:
    """Postfix instruction list. Operands are canonicalized at compile time."""
    if cond is None:
        return [("CONST", True)]
    kind = cond["kind"]
    if kind == "and":
        out = []
        for it in cond["items"]:
            out.extend(_compile_cond(it, fields_by_id))
        out.append(("AND", len(cond["items"])))
        return out
    if kind == "or":
        out = []
        for it in cond["items"]:
            out.extend(_compile_cond(it, fields_by_id))
        out.append(("OR", len(cond["items"])))
        return out
    if kind == "not":
        out = _compile_cond(cond["item"], fields_by_id)
        out.append(("NOT",))
        return out
    fid = cond["fieldId"]
    if kind == "isEmpty":
        return [("ISEMPTY", fid)]
    f = fields_by_id[fid]
    if kind == "equals":
        return [("EQ", fid, _operand_canon(f, cond["operand"]))]
    if kind == "num":
        operand = parse_decimal_to_minor(cond["operand"], f["scale"])
        return [("NUM", fid, cond["op"], operand)]
    raise ValueError("unknown condition kind")


def _run_postfix(tokens: list, eff: dict) -> bool:
    stack: list[bool] = []
    for tok in tokens:
        op = tok[0]
        if op == "CONST":
            stack.append(bool(tok[1]))
        elif op == "ISEMPTY":
            stack.append(eff.get(tok[1]) is None)
        elif op == "EQ":
            v = eff.get(tok[1])
            stack.append(v is not None and v == tok[2])
        elif op == "NUM":
            v = eff.get(tok[1])
            if v is None:
                stack.append(False)
            else:
                operand = tok[3]
                op2 = tok[2]
                if op2 == "lt":
                    stack.append(v < operand)
                elif op2 == "le":
                    stack.append(v <= operand)
                elif op2 == "gt":
                    stack.append(v > operand)
                else:
                    stack.append(v >= operand)
        elif op == "AND":
            n = tok[1]
            vals = [stack.pop() for _ in range(n)]
            stack.append(all(vals))
        elif op == "OR":
            n = tok[1]
            vals = [stack.pop() for _ in range(n)]
            stack.append(any(vals))
        elif op == "NOT":
            stack.append(not stack.pop())
        else:
            raise ValueError(f"bad opcode {op}")
    if len(stack) != 1:
        raise ValueError("malformed program")
    return stack[0]


def compile_plan(definition: dict) -> dict:
    fields = _fields(definition)
    fields_by_id = {f["id"]: f for f in fields}
    graph = compute_graph(fields)
    order = graph["order"]
    programs = {}
    for f in fields:
        programs[f["id"]] = _compile_cond(f.get("condition"), fields_by_id)
    return {
        "engineVersion": ENGINE_VERSION,
        "definitionHash": definition_hash(definition),
        "order": order,
        "programs": programs,
    }


def evaluate(definition: dict, answers: dict, plan: dict | None = None) -> dict:
    """Evaluate with interpretation (plan=None) or the compiled plan."""
    fields = _fields(definition)
    fields_by_id = {f["id"]: f for f in fields}
    canon, invalid = _normalize(fields_by_id, answers or {})

    if plan is not None:
        order = plan["order"]
        programs = plan["programs"]
    else:
        order = compute_graph(fields)["order"]
        programs = None

    visible: dict[str, bool] = {}
    eff: dict[str, Any] = {}
    errors: list[dict] = []

    for fid in order:
        f = fields_by_id.get(fid)
        if f is None:
            continue
        if programs is not None:
            vis = _run_postfix(programs[fid], eff)
        else:
            vis = eval_condition_interpreted(f.get("condition"), eff, fields_by_id)
        visible[fid] = vis
        if vis:
            eff[fid] = canon.get(fid) if fid in canon else None
            if fid in invalid:
                code, msg = invalid[fid]
                errors.append({"fieldId": fid, "code": code, "message": msg})
        else:
            eff[fid] = None

    # Required checks (only visible fields; hidden fields never block)
    for fid in order:
        f = fields_by_id.get(fid)
        if f and visible.get(fid) and f.get("required") and eff.get(fid) is None:
            errors.append(
                {
                    "fieldId": fid,
                    "code": "required",
                    "message": f"“{f.get('label', fid)}”为必填，当前显示且未填写",
                }
            )

    errors.sort(key=lambda e: (fields_by_id[e["fieldId"]].get("position", 0), e["fieldId"]))
    visible_ids = [fid for fid in order if visible.get(fid)]
    effective = {fid: eff.get(fid) for fid in visible_ids}
    ignored_hidden = sorted(
        [fid for fid in (answers or {}) if fields_by_id.get(fid) and not visible.get(fid)],
        key=lambda fid: (fields_by_id[fid].get("position", 0), fid),
    )
    ignored_unknown = sorted([fid for fid in (answers or {}) if fid not in fields_by_id])

    return {
        "visible": visible_ids,
        "effective": effective,
        "errors": errors,
        "ignoredHidden": ignored_hidden,
        "ignoredUnknown": ignored_unknown,
        "order": order,
    }


def present_result(definition: dict, result: dict) -> dict:
    """Serialize canonical effective answers for the API."""
    fields_by_id = {f["id"]: f for f in _fields(definition)}
    eff = {}
    for fid, val in result["effective"].items():
        f = fields_by_id.get(fid)
        if f and f.get("type") == "decimal":
            eff[fid] = format_minor(val, f["scale"]) if val is not None else None
        else:
            eff[fid] = val
    return {
        "visible": result["visible"],
        "effective": eff,
        "errors": result["errors"],
        "ignoredHidden": result["ignoredHidden"],
        "ignoredUnknown": result["ignoredUnknown"],
    }


# ---------------------------------------------------------------- verification


def _probe_values(field: dict, literals: dict) -> list:
    ftype = field["type"]
    vals: list = [None]
    if ftype == "boolean":
        vals += [True, False]
    elif ftype == "single_select":
        vals += [o["value"] for o in field.get("options") or []]
    elif ftype == "text":
        vals += ["", "示例", *[l for l in literals.get(field["id"], []) if isinstance(l, str)]]
    elif ftype == "decimal":
        scale = field["scale"]
        vals += [0, format_minor(10 ** scale, scale)]
        for lit in literals.get(field["id"], []):
            try:
                vals.append(format_minor(parse_decimal_to_minor(lit, scale), scale))
            except ValueError:
                pass
    # dedupe preserving order
    out = []
    seen = set()
    for v in vals:
        key = (type(v).__name__, v)
        if key not in seen:
            seen.add(key)
            out.append(v)
    return out


def _collect_literals(definition: dict) -> dict:
    fields_by_id = {f["id"]: f for f in _fields(definition)}
    lits: dict[str, list] = {}

    def walk(c):
        if not c:
            return
        k = c.get("kind")
        if k in ("and", "or"):
            for it in c["items"]:
                walk(it)
        elif k == "not":
            walk(c.get("item"))
        elif k in ("equals", "num"):
            lits.setdefault(c["fieldId"], []).append(c.get("operand"))

    for f in _fields(definition):
        walk(f.get("condition"))
    return lits


def make_probes(definition: dict, count: int = 200, seed: int | None = None) -> list[dict]:
    fields = _fields(definition)
    lits = _collect_literals(definition)
    if seed is None:
        seed = int(definition_hash(definition)[:12], 16)
    rng = random.Random(seed)
    probes = [dict()]  # all empty
    all_first = {}
    for f in fields:
        vals = _probe_values(f, lits)
        nonempty = [v for v in vals if v is not None]
        if nonempty:
            all_first[f["id"]] = nonempty[0]
    probes.append(all_first)
    for _ in range(count):
        ans = {}
        for f in fields:
            vals = _probe_values(f, lits)
            # bias towards empty and towards non-empty values
            r = rng.random()
            if r < 0.35:
                v = None
            else:
                v = rng.choice(vals)
            if v is not None:
                ans[f["id"]] = v
        probes.append(ans)
    return probes


def verify_plan(definition: dict, plan: dict, probes: list[dict] | None = None):
    if probes is None:
        probes = make_probes(definition)
    for i, ans in enumerate(probes):
        a = evaluate(definition, ans, plan=None)
        b = evaluate(definition, ans, plan=plan)
        ka = (a["visible"], a["effective"], [(e["fieldId"], e["code"]) for e in a["errors"]])
        kb = (b["visible"], b["effective"], [(e["fieldId"], e["code"]) for e in b["errors"]])
        if ka != kb:
            return False, {"probeIndex": i, "answers": ans, "interpreted": ka, "compiled": kb}
    return True, {"probeCount": len(probes)}


def plan_is_current(plan: dict | None, definition: dict) -> bool:
    if not plan:
        return False
    return plan.get("engineVersion") == ENGINE_VERSION and plan.get("definitionHash") == definition_hash(definition)
