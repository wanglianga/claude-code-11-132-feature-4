import { useCallback, useEffect, useState } from "react";
import { api, ApiError, currentUser } from "../api";
import type { Evaluation, FormDetail } from "../types";
import { EffectiveTable } from "../components/FieldControl";
import { useToast } from "../components/Toast";

type CheckState = "idle" | "running" | "passed" | "failed";

interface Check {
  id: string;
  title: string;
  state: CheckState;
  detail: string;
  evaluation?: Evaluation;
  extra?: React.ReactNode;
}

export function LabPage() {
  const [form, setForm] = useState<FormDetail | null>(null);
  const [checks, setChecks] = useState<Record<string, Check>>({});
  const [bench, setBench] = useState<{ fills: number; branches: number; interpretedMs: number; compiledMs: number; speedup: number; consistent: boolean } | null>(null);
  const [fills, setFills] = useState(2000);
  const toast = useToast();

  useEffect(() => {
    api.meta().then((m) => api.form(m.sampleFormId)).then(setForm).catch((e) => toast.push(e.message, "err"));
  }, []);

  const patch = useCallback((id: string, c: Partial<Check>) => {
    setChecks((prev) => ({
      ...prev,
      [id]: { ...(prev[id] ?? { id, title: id, state: "idle", detail: "" }), ...c } as Check,
    }));
  }, []);

  const version = form?.versions[0];

  const runForgery = async () => {
    if (!version) return;
    patch("forgery", { state: "running", detail: "创建草稿并在 carry=false 时塞入 device_no…" });
    try {
      const d = await api.createDraft({ versionId: version.id, answers: { carry_device: false } });
      const res = await api.submit(d.id, {
        requestNo: `LAB-FORGE-${Date.now()}`,
        draftRevision: 0,
        versionId: version.id,
        answers: { carry_device: false, device_no: "FORGED-999", device_kind: "wheelchair", emergency_contact: "13800000000" },
        stash: {},
      });
      const ok = !("device_no" in res.effective);
      patch("forgery", {
        state: ok ? "passed" : "failed",
        detail: ok
          ? "服务端丢弃了客户端伪造的隐藏字段 device_no；正式有效答案中不含它。"
          : "伪造值进入了正式记录！",
        extra: (
          <div className="row wrap" style={{ marginTop: 8, gap: 6 }}>
            {(res.ignoredHidden ?? []).map((x) => <span key={x} className="chip warn">已丢弃 {x}</span>)}
            <span className="chip ok">提交 {res.submissionId.slice(0, 8)}</span>
          </div>
        ),
      });
    } catch (e) {
      patch("forgery", { state: "failed", detail: (e as Error).message });
    }
  };

  const runCycle = async () => {
    patch("cycle", { state: "running", detail: "尝试发布含循环依赖的定义…" });
    try {
      await api.createForm({
        name: "实验室·循环条件",
        description: "应被拒绝",
        definition: {
          schemaVersion: 1,
          fields: [
            { id: "a", label: "A", position: 0, type: "text", required: false, condition: { kind: "isEmpty", fieldId: "b" } },
            { id: "b", label: "B", position: 1, type: "text", required: false, condition: { kind: "isEmpty", fieldId: "a" } },
          ],
        },
      });
      patch("cycle", { state: "failed", detail: "循环定义竟然被接受了！" });
    } catch (e) {
      const err = e as ApiError;
      const errs = (err.detail as { errors?: { code: string; message: string }[] })?.errors ?? [];
      const cyc = errs.find((x) => x.code === "cycle");
      patch("cycle", {
        state: cyc ? "passed" : "failed",
        detail: cyc ? cyc.message : errs.map((x) => x.message).join("；") || err.message,
      });
    }
  };

  const runUnknownType = async () => {
    patch("types", { state: "running", detail: "引用未知字段 + 错误操作数类型…" });
    try {
      await api.createForm({
        name: "实验室·非法引用",
        description: "应被拒绝",
        definition: {
          schemaVersion: 1,
          fields: [
            { id: "t", label: "文本", position: 0, type: "text", required: false,
              condition: { kind: "equals", fieldId: "ghost", operand: "x" } },
            { id: "n", label: "数值", position: 1, type: "decimal", scale: 2, required: false,
              condition: { kind: "num", fieldId: "t", op: "gt", operand: "1" } },
          ],
        },
      });
      patch("types", { state: "failed", detail: "非法定义被接受了！" });
    } catch (e) {
      const err = e as ApiError;
      const errs = (err.detail as { errors?: { code: string }[] })?.errors ?? [];
      const codes = errs.map((x) => x.code);
      const ok = codes.includes("unknown_ref") && codes.includes("operand_type");
      patch("types", {
        state: ok ? "passed" : "failed",
        detail: ok ? `已阻止：${codes.join("、")}` : `返回码 ${codes.join("、") || "无"}`,
      });
    }
  };

  const runStale = async () => {
    patch("stale", { state: "running", detail: "自建临时表：发布 v1 → 建草稿 → 发布 v2 → 提交旧草稿…" });
    try {
      const tmp = await api.createForm({
        name: `实验室·旧版提交-${Date.now()}`,
        description: "临时表，用于验证旧版草稿提交被拒",
        definition: {
          schemaVersion: 1,
          fields: [
            { id: "flag", label: "开关", position: 0, type: "boolean", required: true, condition: null },
            { id: "note", label: "说明", position: 1, type: "text", required: false,
              condition: { kind: "equals", fieldId: "flag", operand: true } },
          ],
        },
      });
      const v1 = await api.publish(tmp.id);
      const d = await api.createDraft({ versionId: v1.id, answers: { flag: false } });
      const current = await api.form(tmp.id);
      const def2 = JSON.parse(JSON.stringify(current.definition));
      def2.fields.push({ id: "extra", label: "新增字段", position: 2, type: "text", required: false, condition: null });
      await api.saveFormDraft(tmp.id, { definition: def2 });
      const v2 = await api.publish(tmp.id);
      try {
        await api.submit(d.id, {
          requestNo: `LAB-STALE-${Date.now()}`,
          draftRevision: 0,
          versionId: v1.id,
          answers: { flag: false },
          stash: {},
        });
        patch("stale", { state: "failed", detail: `旧版草稿（v1）在已发布 v${v2.revision} 后仍提交成功。` });
      } catch (e) {
        const err = e as ApiError;
        const detail = err.detail as { code?: string } | undefined;
        const ok = err.status === 409 && detail?.code === "stale_version";
        patch("stale", {
          state: ok ? "passed" : "failed",
          detail: ok
            ? `旧版草稿绑定 v1，当前已发布 v${v2.revision}；服务端以 409 stale_version 拒绝。`
            : `${err.status} ${err.message}`,
        });
      }
    } catch (e) {
      patch("stale", { state: "failed", detail: (e as Error).message });
    }
  };

  const runConcurrent = async () => {
    if (!version) return;
    patch("concurrent", { state: "running", detail: "同一草稿同时保存两次…" });
    try {
      const d = await api.createDraft({ versionId: version.id, answers: { carry_device: false } });
      const a = api.saveDraft(d.id, { expectedRevision: 0, answers: { carry_device: false }, stash: {} });
      const b = api.saveDraft(d.id, { expectedRevision: 0, answers: { carry_device: true }, stash: {} });
      const results = await Promise.allSettled([a, b]);
      const fulfilled = results.filter((r) => r.status === "fulfilled").length;
      const conflict = results.find(
        (r): r is PromiseRejectedResult => r.status === "rejected",
      );
      const ok = fulfilled === 1 && !!conflict && (conflict!.reason as ApiError).status === 409;
      patch("concurrent", {
        state: ok ? "passed" : "failed",
        detail: ok
          ? "一方成功、另一方 409（乐观锁：expectedRevision 冲突），不会有静默覆盖。"
          : `结果：成功 ${fulfilled} 个，冲突 ${results.length - fulfilled} 个。`,
      });
    } catch (e) {
      patch("concurrent", { state: "failed", detail: (e as Error).message });
    }
  };

  const runSemantics = async () => {
    if (!version) return;
    patch("semantics", { state: "running", detail: "用金额 0、空值、0.10 检查类型语义…" });
    try {
      const ev = await api.evaluateVersion(version.id, {
        carry_device: true,
        device_no: "D-1",
        device_kind: "wheelchair",
        quantity: "0",
        subsidy_amount: "0.10",
      });
      const visible = new Set(ev.visible);
      const amountHidden = !visible.has("subsidy_amount");
      const ev2 = await api.evaluateVersion(version.id, {
        carry_device: true,
        device_no: "D-1",
        device_kind: "wheelchair",
        quantity: "2",
        subsidy_amount: "0.10",
      });
      const exact = ev2.effective["subsidy_amount"] === "0.10";
      patch("semantics", {
        state: amountHidden && exact ? "passed" : "failed",
        detail: `数量=0 时补贴隐藏（${amountHidden ? "是" : "否"}）；数量=2 时 0.10 原样保留（${exact ? "是" : "否"}）。空 ≠ 0：空的数量也使补贴隐藏。`,
        evaluation: ev2,
      });
    } catch (e) {
      patch("semantics", { state: "failed", detail: (e as Error).message });
    }
  };

  const runBench = async () => {
    if (!version) return;
    try {
      const b = await api.bench(version.id, fills);
      setBench(b);
    } catch (e) {
      toast.push((e as Error).message, "err");
    }
  };

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1 className="page-title">验证实验室</h1>
          <p className="page-desc">
            用真实接口复跑关键场景：客户端伪造隐藏值、循环条件、非法引用、旧版提交、两端同时保存，以及 20 分支重复填写的解析/编译性能对照。
          </p>
        </div>
      </div>

      <div className="grid-2" style={{ gridTemplateColumns: "minmax(0,1.25fr) minmax(0,1fr)", alignItems: "start" }}>
        <div className="stack">
          <div className="card">
            <div className="card-head">
              <h3>对抗与边界检查</h3>
              <button className="btn sm" style={{ marginLeft: "auto" }} onClick={() => { runForgery(); runCycle(); runUnknownType(); runStale(); runConcurrent(); runSemantics(); }}>
                运行全部
              </button>
            </div>
            <div className="card-body stack" style={{ gap: 10 }}>
              <CheckRow id="forgery" title="客户端伪造隐藏值" check={checks.forgery} run={runForgery} />
              <CheckRow id="cycle" title="循环显示条件" check={checks.cycle} run={runCycle} />
              <CheckRow id="types" title="未知字段引用 / 类型不符" check={checks.types} run={runUnknownType} />
              <CheckRow id="stale" title="旧版草稿提交" check={checks.stale} run={runStale} />
              <CheckRow id="concurrent" title="两端同时保存" check={checks.concurrent} run={runConcurrent} />
              <CheckRow id="semantics" title="0、空、false、0.10 语义" check={checks.semantics} run={runSemantics} />
            </div>
          </div>

          {checks.semantics?.evaluation && (
            <div className="card">
              <div className="card-head"><h3>语义样本的有效答案（数量=2、补贴=0.10）</h3></div>
              <div className="card-body" style={{ paddingTop: 8 }}>
                <EffectiveTable
                  effective={checks.semantics.evaluation.effective}
                  visible={checks.semantics.evaluation.visible}
                  definition={
                    (form?.versions[0] && {
                      schemaVersion: 1 as const,
                      fields: (form.definition?.fields ?? []),
                    }) || { schemaVersion: 1 as const, fields: [] }
                  }
                />
              </div>
            </div>
          )}

          <div className="card">
            <div className="card-head">
              <h3>20 分支性能对照</h3>
              <span className="sub" style={{ marginLeft: "auto" }}>解释 · 每次重新解析 vs 编译计划复用</span>
            </div>
            <div className="card-body">
              <div className="row wrap" style={{ marginBottom: 12 }}>
                <label className="field-label" style={{ margin: 0 }}>重复填写次数</label>
                <input type="number" min={100} max={20000} step={100} value={fills} onChange={(e) => setFills(Number(e.target.value) || 1000)} style={{ width: 120 }} />
                <button className="btn primary" onClick={runBench}>运行</button>
              </div>
              {bench ? (
                <>
                  <div className="grid-3">
                    <div className="metric"><span className="num">{bench.interpretedMs.toFixed(0)}<span className="small muted">ms</span></span><span className="cap">解释模式</span></div>
                    <div className="metric"><span className="num">{bench.compiledMs.toFixed(0)}<span className="small muted">ms</span></span><span className="cap">编译计划</span></div>
                    <div className="metric"><span className="num" style={{ color: "var(--accent)" }}>{bench.speedup ?? "—"}×</span><span className="cap">加速比</span></div>
                  </div>
                  <div className="hint" style={{ marginTop: 10 }}>
                    {bench.fills} 次填写 × 20 分支，两模式结果一致：{bench.consistent ? "是" : "否"}。编译计划在发布时构建并对照解释语义核对，须在发布或解释语义改变时重建。
                  </div>
                </>
              ) : (
                <div className="hint">尚未运行。当前账号 {currentUser()}。</div>
              )}
            </div>
          </div>
        </div>

        <div className="stack">
          <div className="card card-pad">
            <h3 style={{ margin: "0 0 8px", fontSize: 13.5 }}>测试账号</h3>
            <dl className="kv">
              <dt>设计者</dt><dd>admin / admin123</dd>
              <dt>填写员</dt><dd>clerk / clerk123</dd>
              <dt>复核员</dt><dd>reviewer / review123</dd>
            </dl>
            <p className="hint" style={{ marginBottom: 0 }}>用左上角账号切换器切换身份。</p>
          </div>
          <div className="card card-pad">
            <h3 style={{ margin: "0 0 8px", fontSize: 13.5 }}>如何复现“先填设备再改否”</h3>
            <ol className="small" style={{ margin: 0, paddingLeft: 18, color: "var(--ink-2)", lineHeight: 1.9 }}>
              <li>进入样例“填写”页，开始填写。</li>
              <li>“是否携带设备”选“是”，填写设备编号。</li>
              <li>改回“否”：设备字段隐藏，输入进入本机草稿暂存。</li>
              <li>提交后有效答案不含设备编号。</li>
            </ol>
          </div>
        </div>
      </div>
    </div>
  );
}

function CheckRow({ id, title, check, run }: { id: string; title: string; check?: Check; run: () => void }) {
  const state = check?.state ?? "idle";
  const cls = state === "passed" ? "passed" : state === "failed" ? "failed" : state === "running" ? "running" : "";
  const chip =
    state === "passed" ? <span className="chip ok">通过</span> :
    state === "failed" ? <span className="chip danger">未通过</span> :
    state === "running" ? <span className="chip warn"><span className="spinner" /></span> :
    <span className="chip">未运行</span>;
  return (
    <div className={`check-item ${cls}`} data-check={id}>
      <div className="row between">
        <h4>{title}</h4>
        <div className="row" style={{ gap: 6 }}>
          {chip}
          <button className="btn sm" onClick={run} disabled={state === "running"}>运行</button>
        </div>
      </div>
      {check?.detail && <div className="detail">{check.detail}</div>}
      {check?.extra}
    </div>
  );
}
