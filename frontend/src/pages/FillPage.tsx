import { useCallback, useEffect, useState } from "react";
import { api, ApiError } from "../api";
import type { Evaluation, FormDetail, VersionDetail } from "../types";
import type { Definition } from "../engine";
import { FillForm } from "../components/FillForm";
import { EffectiveTable } from "../components/FieldControl";
import { useFillSession, clearStash, makeRequestNo } from "../hooks/useFillSession";
import { useToast } from "../components/Toast";

export function FillPage({ formId }: { formId: string }) {
  const [form, setForm] = useState<FormDetail | null>(null);
  const [versionId, setVersionId] = useState<string>("");
  const [draftId, setDraftId] = useState<string>("");
  const [busy, setBusy] = useState(false);
  const [submitted, setSubmitted] = useState<null | {
    submissionId: string;
    idempotentReplay: boolean;
    effective: Record<string, unknown>;
    engineUsed?: string;
    ignoredHidden?: string[];
  }>(null);
  const [submitErrors, setSubmitErrors] = useState<Evaluation["errors"] | null>(null);
  const [version, setVersion] = useState<VersionDetail | null>(null);
  const toast = useToast();

  useEffect(() => {
    (async () => {
      const f = await api.form(formId);
      setForm(f);
      if (f.versions[0]) setVersionId(f.versions[0].id);
    })().catch((e) => toast.push(e.message, "err"));
  }, [formId]);

  useEffect(() => {
    if (!versionId) return;
    api.version(versionId).then(setVersion).catch((e) => toast.push(e.message, "err"));
  }, [versionId]);

  const startDraft = useCallback(async () => {
    if (!versionId) return;
    setBusy(true);
    try {
      const d = await api.createDraft({ versionId, answers: {} });
      setDraftId(d.id);
      setSubmitted(null);
      setSubmitErrors(null);
      window.history.replaceState(null, "", `#/fill/${formId}?draft=${d.id}`);
    } catch (e) {
      toast.push((e as Error).message, "err");
    } finally {
      setBusy(false);
    }
  }, [versionId, formId]);

  // Load draft from URL hash if present.
  useEffect(() => {
    const m = window.location.hash.match(/draft=([0-9a-f-]+)/);
    if (m) setDraftId(m[1]);
  }, []);

  if (!form || !version) {
    return <div className="page"><div className="empty">加载中…</div></div>;
  }

  const definition: Definition = version.definition;
  const latest = form.versions[0];

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1 className="page-title">{form.name}</h1>
          <p className="page-desc">
            本地账号填写 · 绑定不可变版本 v{version.revision} · 求值：{version.evalMode === "compiled" ? "编译条件计划" : "即时解释"}
          </p>
          <div className="row wrap" style={{ marginTop: 10, gap: 8 }}>
            <span className="chip info">版本 v{version.revision}</span>
            <span className={`chip ${version.evalMode === "compiled" ? "ok" : "warn"}`}>
              {version.evalMode === "compiled" ? "已编译计划" : "解释模式"}
            </span>
            <SelectVersion versions={form.versions} value={versionId} onChange={setVersionId} disabled={!!draftId} />
          </div>
        </div>
        <div className="actions">
          {!draftId && (
            <button className="btn primary" onClick={startDraft} disabled={busy || versionId !== latest?.id}>
              开始填写（v{version.revision}）
            </button>
          )}
        </div>
      </div>

      {!draftId ? (
        <div className="card">
          <div className="card-body">
            <div className="empty" style={{ border: 0, background: "transparent" }}>
              <p style={{ marginTop: 0 }}>点击“开始填写”生成一份绑定当前版本的草稿。</p>
              <p className="small">
                设计者若发布新版本，旧草稿仍绑定旧版；重新打开会提示，需基于最新版重新开始。
                {versionId !== latest?.id && "（当前选中的不是最新版，无法新建草稿）"}
              </p>
            </div>
          </div>
        </div>
      ) : (
        <FillWorkspace
          key={draftId + versionId}
          draftId={draftId}
          definition={definition}
          versionId={versionId}
          submitted={submitted}
          submitErrors={submitErrors}
          onSubmitted={(s) => {
            setSubmitted(s);
            setSubmitErrors(null);
            clearStash(draftId);
          }}
          onErrors={(e) => setSubmitErrors(e)}
        />
      )}
    </div>
  );
}

function SelectVersion({ versions, value, onChange, disabled }: { versions: FormDetail["versions"]; value: string; onChange: (v: string) => void; disabled?: boolean }) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} disabled={disabled} style={{ width: "auto", padding: "3px 8px", fontSize: 12.5 }}>
      {versions.map((v) => (
        <option key={v.id} value={v.id}>
          版本 v{v.revision}
        </option>
      ))}
    </select>
  );
}

function FillWorkspace({
  draftId,
  definition,
  versionId,
  submitted,
  submitErrors,
  onSubmitted,
  onErrors,
}: {
  draftId: string;
  definition: Definition;
  versionId: string;
  submitted: null | { submissionId: string; idempotentReplay: boolean; effective: Record<string, unknown>; engineUsed?: string; ignoredHidden?: string[] };
  submitErrors: Evaluation["errors"] | null;
  onSubmitted: (s: { submissionId: string; idempotentReplay: boolean; effective: Record<string, unknown>; engineUsed?: string; ignoredHidden?: string[] }) => void;
  onErrors: (e: Evaluation["errors"]) => void;
}) {
  const session = useFillSession(draftId, definition);
  const [submitting, setSubmitting] = useState(false);
  const [serverEval, setServerEval] = useState<Evaluation | null>(null);
  const [requestNo, setRequestNo] = useState(makeRequestNo());
  const [staleVersion, setStaleVersion] = useState<string | null>(null);
  const toast = useToast();

  const submit = async () => {
    if (!session.draft) return;
    setSubmitting(true);
    try {
      // Save first so draft revision increments and server has current answers;
      // use the revision returned by the save, not the stale closure value.
      const saved = await session.save();
      if (!saved) return;
      const res = await api.submit(draftId, {
        requestNo,
        draftRevision: saved.revision,
        versionId,
        answers: session.answers,
        stash: session.stash,
      });
      setServerEval({
        visible: Object.keys(res.effective),
        effective: res.effective as Evaluation["effective"],
        errors: [],
        ignoredHidden: res.ignoredHidden ?? [],
        ignoredUnknown: [],
      });
      onSubmitted(res);
      toast.push(res.idempotentReplay ? "同一请求号重放：返回原提交结果" : "提交成功（服务端已复核有效答案）", "ok");
      setRequestNo(makeRequestNo());
    } catch (e: unknown) {
      const err = e as ApiError;
      if (err.status === 422) {
        const detail = err.detail as { errors?: Evaluation["errors"] };
        onErrors(detail?.errors ?? []);
        toast.push("提交未通过校验，请看具体字段错误", "err");
      } else if (err.status === 409) {
        const d = err.detail as { code?: string } | undefined;
        if (d?.code === "stale_version") {
          setStaleVersion(err.message);
        }
        toast.push(err.message, "err");
      } else {
        toast.push(err.message ?? "提交失败", "err");
      }
    } finally {
      setSubmitting(false);
    }
  };

  const serverCheck = async () => {
    const ev = await api.evaluateVersion(versionId, session.answers);
    setServerEval(ev);
  };

  if (session.loading) return <div className="empty">加载草稿…</div>;
  if (session.error) return <div className="alert danger">{session.error}</div>;

  return (
    <div className="stack" style={{ gap: 16 }}>
      {staleVersion && (
        <div className="alert warn">
          <strong>版本已更新：</strong>{staleVersion}
          <div style={{ marginTop: 8 }}>
            <button className="btn sm" onClick={() => window.location.reload()}>
              重新加载最新版本
            </button>
          </div>
        </div>
      )}
      {session.conflict && (
        <div className="alert warn">
          <strong>并发保存冲突：</strong>{session.conflict}
          <div style={{ marginTop: 8 }}>
            <button className="btn sm" onClick={() => session.reload()}>重新加载最新草稿</button>
          </div>
        </div>
      )}
      {submitted && (
        <div className="alert ok">
          <strong>提交成功</strong> · 编号 <span className="mono">{submitted.submissionId.slice(0, 8)}</span>
          {submitted.idempotentReplay && <span className="chip warn" style={{ marginLeft: 8 }}>重放</span>}
          {submitted.engineUsed && <span className="chip" style={{ marginLeft: 8 }}>求值 {submitted.engineUsed}</span>}
          <div className="small" style={{ marginTop: 6 }}>
            服务端只接受提交当时显示且通过校验的字段。以下为正式记录中的有效答案：
          </div>
          <div style={{ marginTop: 8 }}>
            <EffectiveTable effective={submitted.effective as Evaluation["effective"]} visible={Object.keys(submitted.effective)} definition={definition} />
          </div>
          {submitted.ignoredHidden && submitted.ignoredHidden.length > 0 && (
            <div className="small" style={{ marginTop: 6 }}>已丢弃的隐藏字段：{submitted.ignoredHidden.join("、")}</div>
          )}
        </div>
      )}

      <FillForm definition={definition} session={session} submittedErrors={submitErrors} />

      <div className="card">
        <div className="card-head">
          <h3>草稿与提交</h3>
          <span className="sub" style={{ marginLeft: "auto" }}>
            revision {session.revision} · {session.lastSavedAt ? `已保存 ${session.lastSavedAt}` : "未保存"}
          </span>
        </div>
        <div className="card-body">
          <div className="grid-3" style={{ alignItems: "end" }}>
            <div>
              <label className="field-label">提交请求号（幂等）</label>
              <input type="text" className="mono" value={requestNo} onChange={(e) => setRequestNo(e.target.value)} />
              <div className="hint" style={{ marginTop: 4 }}>同号同内容重试返回原结果；同号不同内容冲突。</div>
            </div>
            <div>
              <label className="field-label">草稿修订</label>
              <input type="text" value={`r${session.revision}`} readOnly />
              <div className="hint" style={{ marginTop: 4 }}>提交时带上 revision 与 versionId，两端同时保存会冲突。</div>
            </div>
            <div />
          </div>
          <div className="divider" />
          <div className="row wrap">
            <button className="btn" onClick={() => session.save().catch(() => {})} disabled={session.saving}>
              {session.saving ? <span className="spinner" /> : null} 保存草稿
            </button>
            <button className="btn" onClick={serverCheck}>服务端复核</button>
            <button className="btn primary" onClick={submit} disabled={submitting || !!submitted}>
              {submitting ? <span className="spinner" /> : null} 正式提交
            </button>
            <span className="hint" style={{ marginLeft: "auto" }}>
              正式提交会重新保存草稿以获取新 revision，再带着 revision 与版本号提交。
            </span>
          </div>

          {serverEval && (
            <div style={{ marginTop: 14 }}>
              <div className="row" style={{ marginBottom: 6 }}>
                <strong className="small">服务端复核结果</strong>
                <span className={`chip ${serverEval.errors.length ? "danger" : "ok"}`}>
                  {serverEval.errors.length ? `${serverEval.errors.length} 个错误` : "通过"}
                </span>
                <span className="chip info" style={{ marginLeft: "auto" }}>与本地有效集合{JSON.stringify(serverEval.visible) === JSON.stringify(session.local.visible) ? "一致" : "不一致"}</span>
              </div>
              <EffectiveTable effective={serverEval.effective} visible={serverEval.visible} definition={definition} />
              {serverEval.ignoredHidden.length > 0 && (
                <div className="hint" style={{ marginTop: 6 }}>忽略隐藏字段：{serverEval.ignoredHidden.join("、")}</div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
