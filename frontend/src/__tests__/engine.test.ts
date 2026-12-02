import { describe, expect, it } from "vitest";
import { evaluate, compilePlan, topoOrder } from "../engine";
import { parseMinor, formatMinor, DecimalError } from "../decimal";
import type { Definition } from "../engine";

/* Fixture definition identical to backend app/core/seed.py sample. */
const sample: Definition = {
  schemaVersion: 1,
  fields: [
    { id: "carry_device", label: "是否携带设备", position: 0, type: "boolean", required: true, condition: null },
    { id: "device_no", label: "设备编号", position: 1, type: "text", required: true,
      condition: { kind: "equals", fieldId: "carry_device", operand: true } },
    { id: "device_kind", label: "设备类别", position: 2, type: "single_select", required: true,
      condition: { kind: "equals", fieldId: "carry_device", operand: true },
      options: [ { value: "wheelchair", label: "轮椅" }, { value: "walker", label: "助行器" }, { value: "other", label: "其他" } ] },
    { id: "quantity", label: "设备数量", position: 3, type: "decimal", required: false, scale: 0, condition: null },
    { id: "subsidy_amount", label: "申请补贴金额", position: 4, type: "decimal", required: false, scale: 2,
      condition: { kind: "num", fieldId: "quantity", op: "gt", operand: "0" } },
  ],
};

describe("decimal", () => {
  it("parses exactly into minor units", () => {
    expect(parseMinor("0.10", 2)).toBe(10n);
    expect(parseMinor("0.1", 2)).toBe(10n);
    expect(parseMinor("12", 2)).toBe(1200n);
    expect(parseMinor("-3.05", 2)).toBe(-305n);
    expect(formatMinor(10n, 2)).toBe("0.10");
  });
  it("rejects over-precision instead of rounding", () => {
    expect(() => parseMinor("0.001", 2)).toThrow(DecimalError);
    expect(() => parseMinor(1.5, 0)).toThrow(DecimalError);
  });
  it("rejects floats and exponent notation", () => {
    expect(() => parseMinor(0.1, 2)).toThrow(DecimalError);
    expect(() => parseMinor("1e3", 2)).toThrow(DecimalError);
  });
});

describe("engine", () => {
  it("hides device fields when carry=false", () => {
    const r = evaluate(sample, { carry_device: false, device_no: "D-9" });
    expect(r.visible).toContain("carry_device");
    expect(r.visible).not.toContain("device_no");
    expect(r.ignoredHidden).toContain("device_no");
    expect("device_no" in r.effective).toBe(false);
  });

  it("empty is not zero: quantity empty hides subsidy, 0 also hides but for num semantics", () => {
    const empty = evaluate(sample, { carry_device: false, subsidy_amount: "0.10" });
    expect(empty.visible).not.toContain("subsidy_amount");
    const zero = evaluate(sample, { carry_device: false, quantity: "0", subsidy_amount: "0.10" });
    expect(zero.visible).not.toContain("subsidy_amount");
    const two = evaluate(sample, { carry_device: false, quantity: "2", subsidy_amount: "0.10" });
    expect(two.visible).toContain("subsidy_amount");
    expect(two.effective.subsidy_amount).toBe("0.10");
  });

  it("compiled plan matches interpretation on random probes", () => {
    const plan = compilePlan(sample);
    const probes: Record<string, unknown>[] = [];
    const kinds = ["wheelchair", "walker", "other"];
    for (let i = 0; i < 300; i++) {
      const a: Record<string, unknown> = {};
      const carry = [true, false, undefined][i % 3];
      if (carry !== undefined) a.carry_device = carry;
      if (carry === true) {
        a.device_no = "D" + i;
        a.device_kind = kinds[i % 3];
      }
      if (i % 4 !== 0) a.quantity = String(i % 5);
      if (i % 5 !== 0) a.subsidy_amount = `0.${String(i % 100).padStart(2, "0")}`;
      probes.push(a);
    }
    for (const a of probes) {
      const x = evaluate(sample, a, null);
      const y = evaluate(sample, a, plan);
      expect(y.visible).toEqual(x.visible);
      expect(y.effective).toEqual(x.effective);
      expect(y.errors.map((e) => e.fieldId + e.code)).toEqual(x.errors.map((e) => e.fieldId + e.code));
    }
  });

  it("topological order lists referenced fields first", () => {
    const order = topoOrder(sample.fields);
    const pos = Object.fromEntries(order.map((id, i) => [id, i]));
    expect(pos.carry_device).toBeLessThan(pos.device_no);
    expect(pos.quantity).toBeLessThan(pos.subsidy_amount);
  });

  it("hidden field referenced by another condition reads as empty", () => {
    const def: Definition = {
      schemaVersion: 1,
      fields: [
        { id: "a", label: "A", position: 0, type: "boolean", required: false, condition: null },
        { id: "b", label: "B", position: 1, type: "text", required: false,
          condition: { kind: "equals", fieldId: "a", operand: true } },
        { id: "c", label: "C", position: 2, type: "text", required: false,
          condition: { kind: "equals", fieldId: "b", operand: "x" } },
        { id: "d", label: "D", position: 3, type: "text", required: false,
          condition: { kind: "isEmpty", fieldId: "b" } },
      ],
    };
    // a=false hides b; c compares hidden b (empty) -> false; d isEmpty(b) -> true
    const r = evaluate(def, { a: false, b: "x" });
    expect(r.visible).not.toContain("b");
    expect(r.visible).not.toContain("c");
    expect(r.visible).toContain("d");
  });

  it("required check skipped for hidden fields", () => {
    const r = evaluate(sample, { carry_device: false });
    expect(r.errors).toEqual([]);
  });
});
