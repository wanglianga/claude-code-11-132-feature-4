// Client-side conditional form engine — must match backend semantics exactly.
import { DecimalError, formatMinor, parseMinor } from "./decimal";

export type FieldType = "text" | "boolean" | "single_select" | "decimal";

export interface FieldOption {
  value: string;
  label: string;
}

export type CondExpr =
  | { kind: "and"; items: CondExpr[] }
  | { kind: "or"; items: CondExpr[] }
  | { kind: "not"; item: CondExpr }
  | { kind: "isEmpty"; fieldId: string }
  | { kind: "equals"; fieldId: string; operand: unknown }
  | { kind: "num"; fieldId: string; op: "lt" | "le" | "gt" | "ge"; operand: unknown };

export interface FieldDef {
  id: string;
  label: string;
  position: number;
  type: FieldType;
  required: boolean;
  condition: CondExpr | null;
  options?: FieldOption[];
  scale?: number;
}

export interface Definition {
  schemaVersion: 1;
  fields: FieldDef[];
}

export type Value = string | boolean | null;
export type AnswerMap = Record<string, unknown>;

export interface EffectiveResult {
  visible: string[];
  effective: Record<string, Value | null>;
  errors: { fieldId: string; code: string; message: string }[];
  ignoredHidden: string[];
  ignoredUnknown: string[];
  order: string[];
}

function canonical(field: FieldDef, raw: unknown): { ok: boolean; value: Value; code?: string; message?: string } {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  switch (field.type) {
    case "text":
      if (typeof raw !== "string") return { ok: false, value: null, code: "text_type", message: "文本字段只接受字符串" };
      return { ok: true, value: raw };
    case "boolean":
      if (typeof raw !== "boolean") return { ok: false, value: null, code: "bool_type", message: "布尔字段只接受 true/false" };
      return { ok: true, value: raw };
    case "single_select":
      if (typeof raw !== "string" || !(field.options ?? []).some((o) => o.value === raw))
        return { ok: false, value: null, code: "select_value", message: "选项值不在该字段的可选列表中" };
      return { ok: true, value: raw };
    case "decimal":
      try {
        return { ok: true, value: formatMinor(parseMinor(raw, field.scale ?? 0), field.scale ?? 0) };
      } catch (e) {
        if (e instanceof DecimalError) return { ok: false, value: null, code: "decimal_precision", message: e.message };
        return { ok: false, value: null, code: "decimal_precision", message: "十进制解析失败" };
      }
  }
}

function toMinor(field: FieldDef, v: unknown): bigint {
  return parseMinor(v, field.scale ?? 0);
}

function cmp(field: FieldDef, cond: { kind: "equals" | "num"; operand: unknown; op?: string }, v: unknown): boolean {
  if (v === null || v === undefined) return false;
  if (cond.kind === "equals") return canonicalEq(field, v, cond.operand);
  const a = toMinor(field, v);
  const b = toMinor(field, cond.operand);
  switch (cond.op) {
    case "lt": return a < b;
    case "le": return a <= b;
    case "gt": return a > b;
    default: return a >= b;
  }
}

function canonicalEq(field: FieldDef, v: unknown, operand: unknown): boolean {
  if (field.type === "decimal") return toMinor(field, v) === toMinor(field, operand);
  return v === operand;
}

export function evalCondition(cond: CondExpr | null, eff: Record<string, unknown>, fields: Record<string, FieldDef>): boolean {
  if (!cond) return true;
  switch (cond.kind) {
    case "and":
      return cond.items.every((it) => evalCondition(it, eff, fields));
    case "or":
      return cond.items.some((it) => evalCondition(it, eff, fields));
    case "not":
      return !evalCondition(cond.item, eff, fields);
    case "isEmpty": {
      const v = eff[cond.fieldId];
      return v === null || v === undefined;
    }
    case "equals": {
      const f = fields[cond.fieldId];
      if (!f) return false;
      return cmp(f, { kind: "equals", operand: cond.operand }, eff[cond.fieldId]);
    }
    case "num": {
      const f = fields[cond.fieldId];
      if (!f || f.type !== "decimal") return false;
      return cmp(f, { kind: "num", op: cond.op, operand: cond.operand }, eff[cond.fieldId]);
    }
  }
}

// ---- compiled plan (postfix instruction list) identical in shape to backend

export type Op =
  | ["CONST", boolean]
  | ["ISEMPTY", string]
  | ["EQ", string, unknown]
  | ["NUM", string, string, string]
  | ["AND", number]
  | ["OR", number]
  | ["NOT"];

export interface Plan {
  engineVersion: number;
  definitionHash: string;
  order: string[];
  programs: Record<string, Op[]>;
}

function compileCond(cond: CondExpr | null): Op[] {
  if (!cond) return [["CONST", true]];
  switch (cond.kind) {
    case "and": {
      const out = cond.items.flatMap(compileCond);
      out.push(["AND", cond.items.length]);
      return out;
    }
    case "or": {
      const out = cond.items.flatMap(compileCond);
      out.push(["OR", cond.items.length]);
      return out;
    }
    case "not": {
      const out = compileCond(cond.item);
      out.push(["NOT"]);
      return out;
    }
    case "isEmpty":
      return [["ISEMPTY", cond.fieldId]];
    case "equals":
      return [["EQ", cond.fieldId, cond.operand]];
    case "num":
      return [["NUM", cond.fieldId, cond.op, String(cond.operand)]];
  }
}

export function topoOrder(fields: FieldDef[]): string[] {
  const deps: Record<string, string[]> = {};
  const ids = new Set(fields.map((f) => f.id));
  const refsOf = (c: CondExpr | null, acc: Set<string>) => {
    if (!c) return;
    switch (c.kind) {
      case "and":
      case "or":
        c.items.forEach((i) => refsOf(i, acc));
        break;
      case "not":
        refsOf(c.item, acc);
        break;
      case "isEmpty":
      case "equals":
      case "num":
        acc.add(c.fieldId);
        break;
    }
  };
  for (const f of fields) {
    const refs = new Set<string>();
    refsOf(f.condition, refs);
    deps[f.id] = [...refs].filter((r) => ids.has(r)).sort();
  }
  const indeg: Record<string, number> = {};
  const children: Record<string, string[]> = {};
  for (const id of Object.keys(deps)) {
    indeg[id] = deps[id].length;
    children[id] = [];
  }
  for (const [n, ds] of Object.entries(deps)) for (const d of ds) children[d]?.push(n);
  const ready = Object.keys(deps).filter((n) => indeg[n] === 0).sort();
  const out: string[] = [];
  while (ready.length) {
    const n = ready.shift()!;
    out.push(n);
    for (const c of [...children[n]].sort()) {
      indeg[c] -= 1;
      if (indeg[c] === 0) ready.push(c);
    }
    ready.sort();
  }
  return out;
}

export function compilePlan(def: Definition): Plan {
  const fields = Object.fromEntries(def.fields.map((f) => [f.id, f]));
  const programs: Record<string, Op[]> = {};
  for (const f of def.fields) programs[f.id] = compileCond(f.condition);
  return {
    engineVersion: 1,
    definitionHash: "",
    order: topoOrder(def.fields),
    programs,
    ...(fields ? {} : {}),
  };
}

function runPostfix(tokens: Op[], eff: Record<string, unknown>, fields: Record<string, FieldDef>): boolean {
  const st: boolean[] = [];
  for (const tok of tokens) {
    switch (tok[0]) {
      case "CONST":
        st.push(Boolean(tok[1]));
        break;
      case "ISEMPTY": {
        const v = eff[tok[1]];
        st.push(v === null || v === undefined);
        break;
      }
      case "EQ": {
        const f = fields[tok[1]];
        const v = eff[tok[1]];
        if (!f) { st.push(false); break; }
        if (v === null || v === undefined) { st.push(false); break; }
        st.push(canonicalEq(f, v, tok[2]));
        break;
      }
      case "NUM": {
        const f = fields[tok[1]];
        const v = eff[tok[1]];
        if (!f || v === null || v === undefined) { st.push(false); break; }
        const a = toMinor(f, v);
        const b = toMinor(f, tok[3]);
        st.push(tok[2] === "lt" ? a < b : tok[2] === "le" ? a <= b : tok[2] === "gt" ? a > b : a >= b);
        break;
      }
      case "AND": {
        const vals: boolean[] = [];
        for (let i = 0; i < tok[1]; i++) vals.push(st.pop()!);
        st.push(vals.every(Boolean));
        break;
      }
      case "OR": {
        const vals: boolean[] = [];
        for (let i = 0; i < tok[1]; i++) vals.push(st.pop()!);
        st.push(vals.some(Boolean));
        break;
      }
      case "NOT":
        st.push(!st.pop());
        break;
    }
  }
  if (st.length !== 1) throw new Error("malformed program");
  return st[0];
}

export function evaluate(def: Definition, answers: AnswerMap, plan?: Plan | null): EffectiveResult {
  const fields = Object.fromEntries(def.fields.map((f) => [f.id, f])) as Record<string, FieldDef>;
  const canon: Record<string, Value> = {};
  const invalid: Record<string, { code: string; message: string }> = {};
  for (const [fid, raw] of Object.entries(answers ?? {})) {
    const f = fields[fid];
    if (!f) continue;
    const c = canonical(f, raw);
    if (c.ok) canon[fid] = c.value;
    else invalid[fid] = { code: c.code ?? "type", message: c.message ?? "类型错误" };
  }
  const order = plan ? plan.order : topoOrder(def.fields);
  const visible: Record<string, boolean> = {};
  const eff: Record<string, unknown> = {};
  const errors: EffectiveResult["errors"] = [];

  for (const fid of order) {
    const f = fields[fid];
    if (!f) continue;
    const vis = plan
      ? runPostfix(plan.programs[fid] ?? [["CONST", true]], eff, fields)
      : evalCondition(f.condition, eff, fields);
    visible[fid] = vis;
    if (vis) {
      eff[fid] = fid in canon ? canon[fid] : null;
      if (fid in invalid) errors.push({ fieldId: fid, ...invalid[fid] });
    } else {
      eff[fid] = null;
    }
  }
  for (const fid of order) {
    const f = fields[fid];
    if (f && visible[fid] && f.required && eff[fid] == null) {
      errors.push({ fieldId: fid, code: "required", message: `“${f.label}”为必填，当前显示且未填写` });
    }
  }
  errors.sort((a, b) => (fields[a.fieldId]?.position ?? 0) - (fields[b.fieldId]?.position ?? 0));
  const visibleIds = order.filter((id) => visible[id]);
  const effective: Record<string, Value | null> = {};
  for (const id of visibleIds) effective[id] = (eff[id] as Value) ?? null;
  const ignoredHidden = Object.keys(answers ?? {})
    .filter((fid) => fields[fid] && !visible[fid])
    .sort((a, b) => (fields[a]?.position ?? 0) - (fields[b]?.position ?? 0));
  const ignoredUnknown = Object.keys(answers ?? {}).filter((fid) => !fields[fid]).sort();
  return { visible: visibleIds, effective, errors, ignoredHidden, ignoredUnknown, order };
}
