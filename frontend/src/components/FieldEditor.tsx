import { useEffect, useMemo, useState } from "react";
import type { CondExpr, Definition, FieldDef, FieldOption, FieldType } from "../types";

const TYPE_LABELS: Record<FieldType, string> = {
  text: "文本",
  boolean: "布尔（是/否）",
  single_select: "单选",
  decimal: "十进制定点数字",
};

let seq = 0;
export function newFieldId(type: FieldType) {
  seq += 1;
  return `${type}_${Date.now().toString(36).slice(-4)}${seq}${Math.floor(Math.random() * 1000)}`;
}

export function emptyCondition(): CondExpr {
  return { kind: "equals", fieldId: "", operand: "" };
}

function defaultOperand(type: FieldType): unknown {
  if (type === "boolean") return true;
  if (type === "decimal") return "0";
  return "";
}

export function ConditionEditor({
  cond,
  fields,
  ownerId,
  depth,
  onChange,
}: {
  cond: CondExpr | null;
  fields: FieldDef[];
  ownerId: string;
  depth: number;
  onChange: (c: CondExpr | null) => void;
}) {
  const usable = fields.filter((f) => f.id !== ownerId);
  const fieldById = useMemo(() => Object.fromEntries(fields.map((f) => [f.id, f])), [fields]);

  if (!cond) {
    return (
      <div className="cond-box">
        <div className="row between">
          <span className="hint">无显示条件 —— 始终显示</span>
          <button type="button" className="btn sm" onClick={() => onChange(emptyCondition())}>
            添加条件
          </button>
        </div>
      </div>
    );
  }

  const isGroup = cond.kind === "and" || cond.kind === "or";

  return (
    <div className="cond-box" style={{ background: depth > 0 ? "var(--surface-2)" : undefined }}>
      <div className="cond-row" style={{ marginBottom: 8 }}>
        <span className="small muted">当</span>
        <select
          value={isGroup || cond.kind === "not" ? (isGroup ? cond.kind : "not") : "leaf"}
          onChange={(e) => {
            const v = e.target.value;
            if (v === "and" || v === "or") onChange({ kind: v, items: [cond] });
            else if (v === "not") onChange({ kind: "not", item: cond });
            else if (isGroup || cond.kind === "not") onChange(emptyCondition());
          }}
          style={{ flex: "none", width: 130 }}
        >
          <option value="leaf" disabled hidden={isGroup || cond.kind === "not"}>
            比较条件
          </option>
          <option value="and">全部满足（与）</option>
          <option value="or">任一满足（或）</option>
          <option value="not">取反（非）</option>
        </select>
        <span style={{ flex: 1 }} />
        <button type="button" className="btn sm ghost" onClick={() => onChange(null)}>
          移除条件
        </button>
      </div>

      {isGroup && (
        <div className="cond-children">
          {cond.items.map((item, i) => (
            <div key={i}>
              <ConditionEditor
                cond={item}
                fields={fields}
                ownerId={ownerId}
                depth={depth + 1}
                onChange={(c) => {
                  const items = [...cond.items];
                  if (c === null) items.splice(i, 1);
                  else items[i] = c;
                  onChange(items.length ? { kind: cond.kind, items } : null);
                }}
              />
            </div>
          ))}
          <button
            type="button"
            className="btn sm ghost"
            style={{ alignSelf: "flex-start" }}
            onClick={() => onChange({ kind: cond.kind, items: [...cond.items, emptyCondition()] })}
          >
            + 添加{cond.kind === "and" ? "与" : "或"}项
          </button>
        </div>
      )}

      {cond.kind === "not" && (
        <div className="cond-children">
          <ConditionEditor
            cond={cond.item}
            fields={fields}
            ownerId={ownerId}
            depth={depth + 1}
            onChange={(c) => (c ? onChange({ kind: "not", item: c }) : onChange(null))}
          />
        </div>
      )}

      {cond.kind !== "and" && cond.kind !== "or" && cond.kind !== "not" && (
        <LeafEditor
          cond={cond}
          usable={usable}
          fieldById={fieldById}
          onChange={onChange}
        />
      )}
    </div>
  );
}

function LeafEditor({
  cond,
  usable,
  fieldById,
  onChange,
}: {
  cond: Extract<CondExpr, { kind: "isEmpty" | "equals" | "num" }>;
  usable: FieldDef[];
  fieldById: Record<string, FieldDef>;
  onChange: (c: CondExpr) => void;
}) {
  const ref = cond.fieldId ? fieldById[cond.fieldId] : undefined;
  return (
    <div className="cond-row">
      <select
        value={cond.kind === "isEmpty" ? "isEmpty" : cond.kind === "num" ? "num" : "equals"}
        onChange={(e) => {
          const k = e.target.value;
          if (k === "isEmpty") onChange({ kind: "isEmpty", fieldId: cond.fieldId });
          else if (k === "num") onChange({ kind: "num", fieldId: cond.fieldId, op: "gt", operand: "0" });
          else onChange({ kind: "equals", fieldId: cond.fieldId, operand: ref ? defaultOperand(ref.type) : "" });
        }}
        style={{ flex: "none", width: 128 }}
      >
        <option value="equals">等于</option>
        <option value="isEmpty">为空</option>
        <option value="num">数值比较</option>
      </select>
      <select
        value={cond.fieldId}
        onChange={(e) => {
          const nf = fieldById[e.target.value];
          onChange({
            ...cond,
            fieldId: e.target.value,
            ...(cond.kind === "equals" ? { operand: nf ? defaultOperand(nf.type) : "" } : {}),
          } as CondExpr);
        }}
      >
        <option value="">选择字段…</option>
        {usable.map((f) => (
          <option key={f.id} value={f.id}>
            {f.label}
          </option>
        ))}
      </select>
      {cond.kind === "num" && (
        <>
          <select
            value={cond.op}
            onChange={(e) => onChange({ ...cond, op: e.target.value as "lt" | "le" | "gt" | "ge" })}
            style={{ flex: "none", width: 76 }}
          >
            <option value="lt">&lt;</option>
            <option value="le">≤</option>
            <option value="gt">&gt;</option>
            <option value="ge">≥</option>
          </select>
          <input
            type="text"
            value={String(cond.operand ?? "")}
            onChange={(e) => onChange({ ...cond, operand: e.target.value })}
            placeholder="数值"
            className="mono"
          />
        </>
      )}
      {cond.kind === "equals" && ref?.type === "boolean" && (
        <select
          value={String(cond.operand)}
          onChange={(e) => onChange({ ...cond, operand: e.target.value === "true" })}
          style={{ flex: "none", width: 84 }}
        >
          <option value="true">是</option>
          <option value="false">否</option>
        </select>
      )}
      {cond.kind === "equals" && ref?.type === "single_select" && (
        <select
          value={String(cond.operand)}
          onChange={(e) => onChange({ ...cond, operand: e.target.value })}
        >
          <option value="">选择选项…</option>
          {(ref.options ?? []).map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      )}
      {cond.kind === "equals" && (ref?.type === "text" || !ref) && (
        <input
          type="text"
          value={String(cond.operand ?? "")}
          onChange={(e) => onChange({ ...cond, operand: e.target.value })}
          placeholder="值"
        />
      )}
    </div>
  );
}

export function FieldEditor({
  field,
  index,
  total,
  fields,
  onChange,
  onMove,
  onRemove,
}: {
  field: FieldDef;
  index: number;
  total: number;
  fields: FieldDef[];
  onChange: (f: FieldDef) => void;
  onMove: (dir: -1 | 1) => void;
  onRemove: () => void;
}) {
  const [showCond, setShowCond] = useState(!!field.condition);
  useEffect(() => {
    if (field.condition) setShowCond(true);
  }, [field.condition]);

  const update = (patch: Partial<FieldDef>) => onChange({ ...field, ...patch });

  return (
    <div className="field-card">
      <div className="field-card-head">
        <span className="pos">{index + 1}</span>
        <span className="lbl">{field.label || "（未命名字段）"}</span>
        <span className="chip">{TYPE_LABELS[field.type]}</span>
        {field.required && <span className="chip danger">必填</span>}
        {field.condition && <span className="chip info">有条件</span>}
        <button type="button" className="btn sm icon ghost" onClick={() => onMove(-1)} disabled={index === 0} title="上移">
          ↑
        </button>
        <button type="button" className="btn sm icon ghost" onClick={() => onMove(1)} disabled={index === total - 1} title="下移">
          ↓
        </button>
        <button type="button" className="btn sm icon ghost" onClick={onRemove} title="删除">
          ✕
        </button>
      </div>
      <div className="field-card-body">
        <div className="field-grid">
          <div>
            <label className="field-label">标题</label>
            <input type="text" value={field.label} onChange={(e) => update({ label: e.target.value })} />
          </div>
          <div>
            <label className="field-label">类型</label>
            <select
              value={field.type}
              onChange={(e) => {
                const t = e.target.value as FieldType;
                const patch: Partial<FieldDef> = { type: t };
                if (t === "single_select" && !field.options?.length) {
                  patch.options = [{ value: "opt1", label: "选项一" }];
                }
                if (t === "decimal" && field.scale == null) patch.scale = 2;
                onChange({ ...field, ...patch });
              }}
            >
              {(Object.keys(TYPE_LABELS) as FieldType[]).map((t) => (
                <option key={t} value={t}>
                  {TYPE_LABELS[t]}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="field-label">稳定身份</label>
            <input type="text" className="mono" value={field.id} onChange={(e) => update({ id: e.target.value.trim() })} />
          </div>
          <label className="cbx">
            <input type="checkbox" checked={field.required} onChange={(e) => update({ required: e.target.checked })} />
            必填
          </label>
        </div>

        {field.type === "decimal" && (
          <div className="row" style={{ maxWidth: 280 }}>
            <label className="field-label" style={{ margin: 0, whiteSpace: "nowrap" }}>
              声明小数位
            </label>
            <input
              type="number"
              min={0}
              max={6}
              value={field.scale ?? 2}
              onChange={(e) => update({ scale: Math.max(0, Math.min(6, Number(e.target.value) || 0)) })}
              style={{ width: 90 }}
            />
            <span className="hint">按 10^-{field.scale ?? 2} 定点整数保存</span>
          </div>
        )}

        {field.type === "single_select" && (
          <div>
            <label className="field-label">选项</label>
            <div className="stack">
              {(field.options ?? []).map((o, i) => (
                <div className="option-row" key={i}>
                  <input
                    type="text"
                    value={o.label}
                    placeholder="显示文字"
                    onChange={(e) => {
                      const opts = [...(field.options ?? [])];
                      opts[i] = { ...opts[i], label: e.target.value };
                      update({ options: opts });
                    }}
                  />
                  <input
                    type="text"
                    className="mono"
                    value={o.value}
                    placeholder="存储值"
                    style={{ flex: "0 0 130px" }}
                    onChange={(e) => {
                      const opts = [...(field.options ?? [])];
                      opts[i] = { ...opts[i], value: e.target.value };
                      update({ options: opts });
                    }}
                  />
                  <button
                    type="button"
                    className="btn sm icon ghost"
                    onClick={() => update({ options: (field.options ?? []).filter((_, j) => j !== i) })}
                  >
                    ✕
                  </button>
                </div>
              ))}
              <button
                type="button"
                className="btn sm"
                style={{ alignSelf: "flex-start" }}
                onClick={() => {
                  const n = (field.options?.length ?? 0) + 1;
                  const opt: FieldOption = { value: `opt${n}`, label: `选项${n}` };
                  update({ options: [...(field.options ?? []), opt] });
                }}
              >
                + 添加选项
              </button>
            </div>
          </div>
        )}

        <div>
          <div className="row between" style={{ marginBottom: 6 }}>
            <label className="field-label" style={{ margin: 0 }}>
              显示条件
            </label>
            <label className="toggle-pill">
              <input
                type="checkbox"
                checked={showCond}
                onChange={(e) => {
                  setShowCond(e.target.checked);
                  if (!e.target.checked) onChange({ ...field, condition: null });
                  else if (!field.condition) onChange({ ...field, condition: emptyCondition() });
                }}
              />
              启用
            </label>
          </div>
          {showCond && (
            <ConditionEditor
              cond={field.condition}
              fields={fields}
              ownerId={field.id}
              depth={0}
              onChange={(c) => onChange({ ...field, condition: c })}
            />
          )}
        </div>
      </div>
    </div>
  );
}

export function makeField(type: FieldType, position: number): FieldDef {
  const base: FieldDef = {
    id: newFieldId(type),
    label: "新字段",
    position,
    type,
    required: false,
    condition: null,
  };
  if (type === "single_select") base.options = [{ value: "opt1", label: "选项一" }];
  if (type === "decimal") base.scale = 2;
  return base;
}

export function normalizeDefinition(def: Definition): Definition {
  return { schemaVersion: 1, fields: def.fields.map((f, i) => ({ ...f, position: i })) };
}
