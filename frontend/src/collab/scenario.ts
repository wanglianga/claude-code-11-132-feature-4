/**
 * In-browser two-clerk scenario runner.
 *
 * Drives the SAME server protocol as backend/tests/test_collab.py and
 * backend/scripts/collab_scenario.py using two explicit actors (clerk = draft
 * owner, clerk2 = granted collaborator) via the X-User override. Every beat is
 * recorded as a UI step with pass/fail and an explanation; the runner returns
 * the final per-actor projections so the console can render the scoped views.
 */
import { api, ApiError } from "../api";
import type { CollabSnapshot } from "../types";
import { makeRequestNo } from "./protocol";

export interface ScenarioStep {
  id: string;
  phase: string;
  name: string;
  ok: boolean;
  detail: string;
}

export interface ScenarioReport {
  steps: ScenarioStep[];
  passed: number;
  failed: number;
  draftId: string | null;
  submissionId: string | null;
  secret: string;
  ownerSnapshot: CollabSnapshot | null;
  partnerSnapshot: CollabSnapshot | null;
  abortedAt?: string;
}

const OWNER = "clerk";
const PARTNER = "clerk2";
const EDIT_STANDARD = ["partner_note", "amount", "device_no", "device_kind"];
const VIEW_STANDARD = ["carry_device"];

class Actor {
  constructor(readonly user: string) {}

  async snap(did: string): Promise<CollabSnapshot> {
    return api.collab.snapshot(did, this.user);
  }

  async command(
    did: string,
    changes: Record<string, unknown>,
    base?: number,
    requestNo?: string,
  ): Promise<{ ok: true; res: Awaited<ReturnType<typeof api.collab.command>> } | { ok: false; err: ApiError }> {
    const rev = base ?? (await this.snap(did)).revision;
    try {
      const res = await api.collab.command(
        did,
        { requestNo: requestNo ?? makeRequestNo(), baseRevision: rev, seenRevision: rev, changes },
        this.user,
      );
      return { ok: true, res };
    } catch (e) {
      return { ok: false, err: e as ApiError };
    }
  }

  async grant(did: string, target: string, editFields: string[], viewFields: string[]) {
    return api.collab.putGrant(did, target, { editFields, viewFields }, this.user);
  }
}

class Abort extends Error {
  constructor(readonly step: ScenarioStep) {
    super(step.name);
  }
}

function bodyText(x: unknown): string {
  try {
    return JSON.stringify(x ?? "");
  } catch {
    return String(x);
  }
}

export async function runScenario(onStep: (s: ScenarioStep) => void): Promise<ScenarioReport> {
  const steps: ScenarioStep[] = [];
  const report: ScenarioReport = {
    steps,
    passed: 0,
    failed: 0,
    draftId: null,
    submissionId: null,
    secret: `SECRET-${Math.random().toString(36).slice(2, 10).toUpperCase()}`,
    ownerSnapshot: null,
    partnerSnapshot: null,
  };

  const record = (phase: string, id: string, name: string, ok: boolean, detail = "") => {
    const step: ScenarioStep = { id, phase, name, ok, detail };
    steps.push(step);
    if (ok) report.passed += 1;
    else report.failed += 1;
    onStep(step);
    if (!ok) throw new Abort(step);
  };

  const noLeak = (label: string, ...bodies: unknown[]) => {
    const blob = bodies.map(bodyText).join("\n");
    record("隐私投影", `leak-${label}`, `「${label}」响应不含未授权字段值`, !blob.includes(report.secret),
      blob.includes(report.secret) ? "检测到所有者机密泄露！" : "投影按字段集合过滤");
  };

  const owner = new Actor(OWNER);
  const partner = new Actor(PARTNER);

  try {
    const meta = await api.meta();
    const form = await api.form(meta.collabFormId);
    const vid = form.versions[0].id;

    const created = await api.collab.createDraft(
      { versionId: vid, initialAnswers: { carry_device: true, internal_note: report.secret } },
      OWNER,
    );
    report.draftId = created.id;
    const did = created.id;
    record("准备", "create", "所有者 clerk 创建双人协作草稿（初始：携带设备=是；含所有者内部机密）", true, did.slice(0, 8));

    await owner.grant(did, PARTNER, EDIT_STANDARD, VIEW_STANDARD);
    record("准备", "grant", "所有者按字段集合授权 clerk2", true,
      "编辑：说明乙/金额/设备编号/类别；查看：设备选项");

    // ---- Beat 1: independent notes -------------------------------------
    const b1 = await owner.command(did, { owner_note: "甲：独立说明A" });
    record("节拍1 独立说明", "owner-note", "所有者写 owner_note", b1.ok,
      b1.ok ? `r${b1.res.revision} 已接受` : b1.err.message);

    const b2 = await partner.command(did, { partner_note: "乙：独立说明B" });
    record("节拍1 独立说明", "partner-note", "协办写 partner_note（独立字段并行不阻塞）", b2.ok,
      b2.ok ? `r${b2.res.revision} 已接受` : b2.err.message);
    if (b2.ok) noLeak("beat1 协办命令结果", b2.res.snapshot);
    const pSnap1 = await partner.snap(did);
    noLeak("beat1 协办投影", pSnap1);
    record("节拍1 独立说明", "scope-notes", "协办投影含自己的说明、不含 owner_note 值",
      pSnap1.projection.answers.partner_note === "乙：独立说明B" &&
        !("owner_note" in pSnap1.projection.answers),
      `partner answers: ${Object.keys(pSnap1.projection.answers).join("、") || "（空）"}`);

    // ---- Beat 2: same amount conflict + retry --------------------------
    const revBefore = (await owner.snap(did)).revision;
    const b3 = await owner.command(did, { amount: "100.00" }, revBefore);
    record("节拍2 同改金额", "amount-a", "所有者先把金额改为 100.00", b3.ok, b3.ok ? `r${b3.res.revision}` : b3.err.message);

    const b4 = await partner.command(did, { amount: "200.00" }, revBefore);
    const staleCode = b4.ok ? null : (b4.err.detail as any)?.code;
    record("节拍2 同改金额", "amount-stale", "协办基于旧修订写同一金额 → 冲突",
      !b4.ok && staleCode === "revision_conflict", staleCode ?? "未冲突");
    if (!b4.ok) noLeak("beat2 冲突响应", b4.err.detail);

    const curRev = (await partner.snap(did)).revision;
    const still100 = (await partner.snap(did)).projection.answers.amount === "100.00";
    record("节拍2 同改金额", "amount-stale-noapply", "旧修订命令未生效，当前金额仍为 100.00", still100);

    const b5 = await partner.command(did, { amount: "200.00" }, curRev);
    const finalAmount = b5.ok ? b5.res.snapshot.projection.answers.amount : null;
    record("节拍2 同改金额", "amount-retry", "协办按最新投影重试 → 接受，最终金额 200.00",
      b5.ok && finalAmount === "200.00", b5.ok ? `r${b5.res.revision} / amount=${finalAmount}` : b5.err.message);
    if (b5.ok) noLeak("beat2 重试结果", b5.res.snapshot);

    // ---- Beat 3a: write device then hide -------------------------------
    const b6 = await partner.command(did, { device_no: "DEV-2026-001", device_kind: "wheelchair" });
    record("节拍3 设备碰撞", "device-write", "设备显示时协办写入编号 DEV-2026-001 与类别", b6.ok,
      b6.ok ? `r${b6.res.revision}` : b6.err.message);
    if (b6.ok) noLeak("beat3a 写编号结果", b6.res.snapshot);

    const revOwner = (await owner.snap(did)).revision;
    const b7 = await owner.command(did, { carry_device: false }, revOwner);
    const evicted = b7.ok ? b7.res.evicted.map((e) => e.fieldId) : [];
    record("节拍3 设备碰撞", "switch-off-evict", "所有者关闭设备选项 → 接受并派生清退编号/类别",
      b7.ok && evicted.includes("device_no") && evicted.includes("device_kind"),
      `evicted=${evicted.join("、") || "无"}`);
    if (b7.ok) {
      const reason = b7.res.evicted.find((e) => e.fieldId === "device_no")?.reason.text ?? "";
      record("节拍3 设备碰撞", "evict-reason", "清退解释引用上游「是否携带设备」", reason.includes("是否携带设备"), reason.slice(0, 60));
    }
    const ownerAfterHide = await owner.snap(did);
    record("节拍3 设备碰撞", "shared-evicted", "共享有效答案已移出 device_no / device_kind，carry=false",
      !("device_no" in ownerAfterHide.projection.answers) &&
        ownerAfterHide.projection.answers.carry_device === false);
    const pAfterHide = await partner.snap(did);
    noLeak("beat3a 隐藏后协办投影", pAfterHide);
    record("节拍3 设备碰撞", "partner-hidden-state", "协办侧 device_no 隐藏、不可编辑、值消失",
      pAfterHide.fieldStates.device_no?.visible === false &&
        pAfterHide.fieldStates.device_no?.editable === false &&
        !("device_no" in pAfterHide.projection.answers));

    // ---- Beat 3b: hide then write -> reject + replay + restore ----------
    const hideRev = pAfterHide.revision;
    const hideReq = makeRequestNo("HIDE-WRITE");
    const hideBody = {
      requestNo: hideReq,
      baseRevision: hideRev,
      seenRevision: hideRev,
      changes: { device_no: "DEV-2026-002" },
    };
    let e8: ApiError | null = null;
    try {
      await api.collab.command(did, hideBody, PARTNER);
    } catch (e) {
      e8 = e as ApiError;
    }
    const code8 = (e8?.detail as any)?.code;
    const reason8 = (e8?.detail as any)?.fields?.[0]?.reason?.text ?? "";
    record("节拍3 设备碰撞", "hide-then-write-reject", "隐藏状态写编号 → 拒绝并解释上游变化",
      e8?.status === 409 && code8 === "field_hidden_update_rejected" && reason8.includes("是否携带设备"),
      code8 ?? "accepted?!");
    if (e8) noLeak("beat3b 拒绝响应", e8.detail);
    let replayCode: string | undefined;
    try {
      await api.collab.command(did, hideBody, PARTNER);
    } catch (e) {
      const d = (e as ApiError).detail as any;
      replayCode = d?.replay ? "replay" : d?.code;
    }
    record("节拍3 设备碰撞", "reject-replay", "同一请求号重放返回同一拒绝（不二次应用）", replayCode === "replay", replayCode ?? "");

    const revOwner2 = (await owner.snap(did)).revision;
    const b9 = await owner.command(did, { carry_device: true }, revOwner2);
    record("节拍3 设备碰撞", "switch-on", "所有者恢复设备选项显示", b9.ok, b9.ok ? `r${b9.res.revision}` : b9.err.message);
    const b10 = await partner.command(did, { device_no: "DEV-2026-002", device_kind: "other" });
    record("节拍3 设备碰撞", "rewrite-after-restore", "恢复显示后协办写编号成功", b10.ok, b10.ok ? `r${b10.res.revision}` : b10.err.message);
    if (b10.ok) noLeak("beat3b 恢复后写入", b10.res.snapshot);

    // ---- Beat 4: revocation -------------------------------------------
    await owner.grant(did, PARTNER, ["partner_note", "amount"], []);
    const pRevoked = await partner.snap(did);
    record("节拍4 权限撤回", "grant-shrink", "所有者收回 device_no 编辑权 → 协办字段集合收缩",
      JSON.stringify(pRevoked.myAccess.editFields) === JSON.stringify(["partner_note", "amount"]) &&
        !("device_no" in pRevoked.fieldStates),
      `edit=${(pRevoked.myAccess.editFields ?? []).join("、")}`);

    const curRev2 = (await owner.snap(did)).revision;
    let e11: ApiError | null = null;
    try {
      await api.collab.command(
        did,
        { requestNo: makeRequestNo("REVOKED"), baseRevision: curRev2, seenRevision: curRev2, changes: { device_no: "DEV-AFTER-REVOKE" } },
        PARTNER,
      );
    } catch (e) {
      e11 = e as ApiError;
    }
    const code11 = (e11?.detail as any)?.code;
    const denied = (e11?.detail as any)?.deniedFields ?? [];
    record("节拍4 权限撤回", "revoked-command-blocked", "被撤权字段的待发命令被 403 拒绝（不排队重放）",
      e11?.status === 403 && code11 === "collab_forbidden" && denied.includes("device_no"),
      `${code11} ${JSON.stringify(denied)}`);
    if (e11) noLeak("beat4 撤权拒绝", e11.detail);

    await owner.grant(did, PARTNER, [], []);
    let reconnectStatus = 200;
    try {
      await partner.snap(did);
    } catch (e) {
      reconnectStatus = (e as ApiError).status;
    }
    record("节拍4 权限撤回", "reconnect-denied", "全部撤回后断线重连拿不到获准投影 → 403", reconnectStatus === 403, `status=${reconnectStatus}`);

    // Re-grant so the owner submit beat has the full collaborative state.
    await owner.grant(did, PARTNER, EDIT_STANDARD, VIEW_STANDARD);

    // ---- Audit timeline + redaction -----------------------------------
    const evPartner = await api.collab.events(did, 0, 300, PARTNER);
    const types = new Set(evPartner.events.map((e) => e.type));
    record("审阅页", "events-types", "协办审阅时间线含接受/拒绝/清退/授权事件",
      ["command_accepted", "command_rejected", "evict", "grant_change"].every((t) => types.has(t)),
      [...types].join("、"));
    noLeak("审阅时间线（协办）", evPartner.events);
    const evOwner = await api.collab.events(did, 0, 300, OWNER);
    record("审阅页", "events-owner-full", "所有者审阅时间线完整且含自己写入的说明值",
      bodyText(evOwner.events).includes("甲：独立说明A"));

    // ---- Beat 5: owner submit lock ------------------------------------
    const revFinal = (await owner.snap(did)).revision;
    let s1: { status: number; detail: any } | null = null;
    try {
      await api.collab.submit(did, { requestNo: makeRequestNo("SUB-STALE"), expectedRevision: revFinal - 1 }, OWNER);
    } catch (e) {
      const ae = e as ApiError;
      s1 = { status: ae.status, detail: ae.detail };
    }
    record("节拍5 所有者提交", "stale-submit-review", "旧修订提交被 409 collab_review_required 退回复核",
      s1?.status === 409 && s1.detail?.code === "collab_review_required" && s1.detail?.currentRevision === revFinal,
      s1?.detail?.code ?? "ok?!");

    const subNo = makeRequestNo("SUB-OK");
    const s2 = await api.collab.submit(did, { requestNo: subNo, expectedRevision: revFinal }, OWNER);
    report.submissionId = s2.submissionId;
    record("节拍5 所有者提交", "submit-ok", "按当前修订正式提交成功，有效答案含设备编号",
      s2.effective.device_no === "DEV-2026-002" && s2.effective.carry_device === true,
      `submission=${s2.submissionId.slice(0, 8)}`);

    const s3 = await api.collab.submit(did, { requestNo: subNo, expectedRevision: revFinal }, OWNER);
    record("节拍5 所有者提交", "submit-replay", "同一提交请求号重放返回同一 submissionId",
      s3.idempotentReplay === true && s3.submissionId === s2.submissionId);

    let closedStatus = 200;
    let closedCode: string | undefined;
    const closed = await owner.command(did, { owner_note: "提交后再改" });
    if (!closed.ok) {
      closedStatus = closed.err.status;
      closedCode = (closed.err.detail as any)?.code;
    }
    record("节拍5 所有者提交", "locked-after-submit", "提交后草稿锁定，后续命令被 draft_closed 拒绝",
      closedStatus === 409 && closedCode === "draft_closed", `status=${closedStatus} code=${closedCode ?? "ok"}`);

    report.ownerSnapshot = await owner.snap(did);
    report.partnerSnapshot = await partner.snap(did).catch(() => null);
    record("完成", "done", `剧本执行完毕：${report.passed} 项通过，${report.failed} 项失败`, report.failed === 0);
  } catch (e) {
    if (e instanceof Abort) {
      report.abortedAt = e.step.id;
      report.ownerSnapshot = null;
    } else {
      record("错误", "runner-error", "剧本运行异常", false, e instanceof Error ? e.message : String(e));
    }
  }
  return report;
}
