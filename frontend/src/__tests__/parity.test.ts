import { describe, expect, it } from "vitest";
import fixtures from "../../../shared/parity-fixtures.json";
import { evaluate } from "../engine";
import type { Definition } from "../engine";

const defs = fixtures.definitions as unknown as Record<string, Definition>;

describe("parity with backend reference fixtures", () => {
  it("has fixtures", () => {
    expect(fixtures.cases.length).toBeGreaterThan(50);
  });

  fixtures.cases.forEach((c, i) => {
    it(`case #${i} (${c.definition})`, () => {
      const def = defs[c.definition];
      const r = evaluate(def, c.answers as Record<string, unknown>, null);
      expect(r.visible).toEqual(c.visible);
      expect(r.effective).toEqual(c.effective);
      expect(r.errors.map((e) => ({ fieldId: e.fieldId, code: e.code }))).toEqual(c.errors);
      expect(r.ignoredHidden).toEqual(c.ignoredHidden);
    });
  });
});
