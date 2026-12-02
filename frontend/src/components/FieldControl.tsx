import { useEffect, useMemo, useState } from "react";
import type { Evaluation } from "../types";
import type { Definition } from "../engine";
import { DecimalError, parseMinor } from "../decimal";

export function FieldControl({
  field,
  value,
  onChange,
  invalid,
  disabled,
}: {
  field: Definition["fields"][number];
  value: unknown;
  onChange: (v: unknown) => void;
  invalid: boolean;
  disabled?: boolean;
}) {
  const inputId = `f_${field.id}`;
  if (field.type === "text") {
    return (
      <input
        id={inputId}
        type="text"
        className={invalid ? "invalid" : ""}
        value={typeof value === "string" ? value : ""}
        onChange={(e) => onChange(e.target.value === "" ? null : e.target.value)}
        disabled={disabled}
        placeholder="请输入"
      />
    );
  }
  if (field.type === "boolean") {
    return (
      <div className="bool-group" id={inputId}>
        <button
          type="button"
          className={`bool-opt ${value === true ? "sel" : ""}`}
          onClick={() => onChange(value === true ? null : true)}
          disabled={disabled}
        >
          是
        </button>
        <button
          type="button"
          className={`bool-opt ${value === false ? "sel" : ""}`}
          onClick={() => onChange(value === false ? null : false)}
          disabled={disabled}
        >
          否
        </button>
      </div>
    );
  }
  if (field.type === "single_select") {
    return (
      <div className="radio-list" id={inputId}>
        {(field.options ?? []).map((o) => (
          <div
            key={o.value}
            className={`radio-opt ${value === o.value ? "sel" : ""}`}
            onClick={() => !disabled && onChange(value === o.value ? null : o.value)}
            role="radio"
            aria-checked={value === o.value}
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === " " || e.key === "Enter") {
                e.preventDefault();
                if (!disabled) onChange(value === o.value ? null : o.value);
              }
            }}
          >
            <span className="mark" />
            <span>{o.label}</span>
            <span className="mono faint small" style={{ marginLeft: "auto" }}>{o.value}</span>
          </div>
        ))}
      </div>
    );
  }
  return <DecimalControl field={field} value={value} onChange={onChange} invalid={invalid} disabled={disabled} inputId={inputId} />;
}

function DecimalControl({
  field,
  value,
  onChange,
  invalid,
  disabled,
  inputId,
}: {
  field: Definition["fields"][number];
  value: unknown;
  onChange: (v: unknown) => void;
  invalid: boolean;
  disabled?: boolean;
  inputId: string;
}) {
  const [text, setText] = useState<string>(typeof value === "string" ? value : "");
  useEffect(() => {
    setText(typeof value === "string" ? value : "");
  }, [value]);
  const scale = field.scale ?? 0;
  const localError = useMemo(() => {
    if (text.trim() === "") return null;
    try {
      parseMinor(text, scale);
      return null;
    } catch (e) {
      return e instanceof DecimalError ? e.message : "十进制格式错误";
    }
  }, [text, scale]);

  return (
    <div>
      <input
        id={inputId}
        type="text"
        inputMode="decimal"
        className={invalid || localError ? "invalid" : ""}
        value={text}
        onChange={(e) => {
          const v = e.target.value;
          setText(v);
          if (v.trim() === "") {
            onChange(null);
            return;
          }
          try {
            parseMinor(v, scale);
            onChange(v);
          } catch {
            onChange(v);
          }
        }}
        disabled={disabled}
        placeholder={scale > 0 ? `如 0.${"0".repeat(scale - 1)}1` : "如 12"}
        style={{ maxWidth: 260 }}
      />
      {localError && <div className="field-error">⚠ {localError}</div>}
      <div className="hint" style={{ marginTop: 4 }}>
        声明精度：小数点后 {scale} 位；以整数×10<sup>-{scale}</sup> 精确保存（非二进制浮点）
      </div>
    </div>
  );
}

export function renderValue(v: unknown): string {
  if (v === null || v === undefined) return "空";
  if (typeof v === "boolean") return v ? "true（是）" : "false（否）";
  if (typeof v === "string") return v === "" ? '""（空字符串）' : v;
  if (typeof v === "number") return String(v);
  return JSON.stringify(v);
}

export function EffectiveTable({ effective, visible, definition }: { effective: Evaluation["effective"]; visible: string[]; definition: Definition }) {
  const rows = visible
    .map((fid) => definition.fields.find((f) => f.id === fid))
    .filter((f): f is Definition["fields"][number] => !!f);
  if (!rows.length) return <div className="empty">当前没有任何显示字段</div>;
  return (
    <table className="effective-table">
      <thead>
        <tr>
          <th>字段</th>
          <th>当前有效答案</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((f) => {
          const v = effective[f.id];
          return (
            <tr key={f.id}>
              <td className="key">{f.label}<div className="faint mono" style={{ fontSize: 10.5 }}>{f.id}</div></td>
              <td>
                <span className={`val ${v === null || v === undefined ? "null" : ""}`}>{renderValue(v)}</span>
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
