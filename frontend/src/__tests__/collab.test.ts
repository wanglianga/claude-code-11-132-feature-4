import { describe, expect, it } from "vitest";
import {
  classifyError,
  editableFields,
  eventLabel,
  hiddenRejectionText,
  makeRequestNo,
  mergeProjectionValues,
} from "../collab/protocol";
import type { CollabSnapshot } from "../types";

function apiError(status: number, detail: unknown, message = "err") {
  // Minimal shape compatible with ApiError's usage in classifyError.
  return { status, detail, message } as never;
}

describe("collab protocol helpers", () => {
  it("makeRequestNo is unique and prefixed", () => {
    const a = makeRequestNo("CMD");
    const b = makeRequestNo("CMD");
    expect(a.startsWith("CMD-")).toBe(true);
    expect(a).not.toBe(b);
  });

  it("classifies revision conflict and maps current revision", () => {
    const c = classifyError(apiError(409, { code: "revision_conflict", currentRevision: 7 }));
    expect(c.kind).toBe("revision_conflict");
    expect(c.detail.currentRevision).toBe(7);
  });

  it("classifies hidden-write rejection with upstream text", () => {
    const detail = {
      code: "field_hidden_update_rejected",
      message: "隐藏字段更新拒绝",
      fields: [{ fieldId: "device_no", reason: { text: "「设备编号」因「是否携带设备」=否而隐藏" } }],
    };
    const c = classifyError(apiError(409, detail));
    expect(c.kind).toBe("field_hidden");
    expect(hiddenRejectionText(c.detail, "device_no")).toContain("是否携带设备");
  });

  it("classifies revoked permission as forbidden", () => {
    const c = classifyError(apiError(403, { code: "collab_forbidden", deniedFields: ["device_no"] }));
    expect(c.kind).toBe("forbidden");
    expect(c.detail.deniedFields).toEqual(["device_no"]);
    const c2 = classifyError(apiError(403, { code: "collab_access_denied" }));
    expect(c2.kind).toBe("forbidden");
  });

  it("classifies type and submit review errors", () => {
    expect(classifyError(apiError(422, { code: "collab_field_type" })).kind).toBe("type");
    expect(classifyError(apiError(409, { code: "collab_review_required" })).kind).toBe("review_required");
    expect(classifyError(apiError(422, { code: "validation_failed" })).kind).toBe("validation");
    expect(classifyError(apiError(0, null, "Failed to fetch")).kind).toBe("network");
  });

  it("mergeProjectionValues keeps dirty local input and adopts server values", () => {
    const local = { note: "typing…", amount: "1", gone: "stale" };
    const server = { note: "server note", amount: "100.00", other: "x" };
    const merged = mergeProjectionValues(local, server, new Set(["note"]));
    expect(merged.note).toBe("typing…"); // dirty wins
    expect(merged.amount).toBe("100.00"); // adopted
    expect(merged.other).toBe("x");
    expect("gone" in merged).toBe(false); // revoked/evicted non-dirty stale value dropped
  });

  it("editableFields only includes server-marked editable fields", () => {
    const snap = {
      fieldStates: {
        a: { visible: true, editable: true },
        b: { visible: false, editable: false },
        c: { visible: true, editable: false },
      },
    } as unknown as CollabSnapshot;
    expect([...editableFields(snap)]).toEqual(["a"]);
    expect(editableFields(null).size).toBe(0);
  });

  it("event labels cover the collab audit vocabulary", () => {
    expect(eventLabel("evict")).toBe("派生隐藏清退");
    expect(eventLabel("grant_change")).toBe("权限变更");
    expect(eventLabel("submit_rejected")).toBe("提交退回复核");
    expect(eventLabel("unknown_x")).toBe("unknown_x");
  });
});
