import { useEffect, useState } from "react";
import { api, currentUser } from "../../api";
import type { FormDetail } from "../../types";
import { useCollabSession, type FieldSendState } from "../../hooks/useCollabSession";
import { FieldControl, EffectiveTable } from "../FieldControl";
import { GrantPanel } from "./GrantPanel";
import { AuditTimeline } from "./AuditTimeline";

function FieldStatusLine({ fid, status, onRetry, onDismiss }: {
  fid: string;
  status?: FieldSendState;
  onRetry: (fid: string) => void;
  onDismiss: (fid: string) => void;
}) {
  if (!status || status.state === "idle") return null;
  if (status.state === "sending") {
    return <div className="field-status sending"><span className="spinner" /> 命令 {status.requestNo.slice(0, 14)} 提交中…</div>;
  }
  if (status.state === "ok") {
    return (
      <div className="field-status ok">
        <span>✓ 已接受 · 草稿 r{status.revision}{status.note ? `（${status.note}）` : ""}</span>
        <button type="button" className="btn ghost sm" onClick={() => onDismiss(fid)}>知道了</button>
      </div>
    );
  }
  if (status.state === "retry") {
    return <div className="field-status retry">⟳ 检测到修订冲突（当前 r{status.revision}），正在按最新获准投影自动重试…</div>;
  }
  if (status.state === "forbidden") {
    return <div className="field-status forbidden"><strong>⛔ 权限/资格：</strong>{status.message}</div>;
  }
  if (status.state === "rejected") {
    return (
      <div className="field-status rejected">
        <strong>✕ 未应用（{status.kind}）：</strong>{status.message}
        <button type="button" className="btn sm" onClick={() => onRetry(fid)}>用当前输入重试</button>
        <button type="button" className="btn ghost sm" onClick={() => onDismiss(fid)}>关闭</button>
      </div>
    );
  }
  return (
    <div className="field-status error">
      <strong>⚠ {status.message}</strong>
      <button type="button" className="btn sm" onClick={() => onRetry(fid)}>重试</button>
      <button type="button" className="btn ghost sm" onClick={() => onDismiss(fid)}>关闭</button>
    </div>
  );
}

export function CollabWorkspace({ draftId }: { draftId: string }) {
  const session = useCollabSession(draftId);
  const [formName, setFormName] = useState<string>("");
  const user = currentUser();

  useEffect(() => {
    if (!session.snap) return;
    api.form(session.snap.formId).then((f: FormDetail) => setFormName(f.name)).catch(() => {});
  }, [session.snap?.formId]); // eslint-disable-line react-hooks/exhaustive-deps

  if (session.loading) {
    return <div className="page"><div className="empty">正在获取当前获准投影…</div></div>;
  }
  if (session.fatal || !session.snap) {
    return (
      <div className="page">
        <div className="alert danger">
          <strong>无法打开协作草稿：</strong>{session.fatal ?? "加载失败"}
          <div style={{ marginTop: 10 }}>
            <a className="btn" href="#/collab">← 返回协作草稿列表</a>
          </div>
        </div>
      </div>
    );
  }

  const snap = session.snap;
  const isOwner = snap.myAccess.kind === "owner";
  const isReviewer = snap.myAccess.kind === "reviewer";
  const submitted = snap.status === "submitted";
  const errorFieldIds = new Set(session.submit.errors?.map((e) => e.fieldId).filter(Boolean) ?? []);

  return (
    <div className="page collab-page">
      <div className="page-head">
        <div>
          <a className="small" href="#/collab">← 协作草稿列表 / 剧本演示</a>
          <h1 className="page-title" style={{ marginTop: 6 }}>{formName || "双人协办登记表"}</h1>
          <p className="page-desc">
            协作草稿 <span className="mono">{snap.id.slice(0, 8)}</span> · 绑定版本 v{snap.versionRevision} ·
            所有者 <strong>{snap.owner}</strong> · 当前身份 <strong>{user}</strong>
          </p>
          <div className="row wrap" style={{ marginTop: 10, gap: 8 }}>
            <span className="chip accent">草稿修订 r{snap.revision}</span>
            <span className={`chip ${submitted ? "ok" : "info"}`}>{submitted ? "已正式提交" : "填写中（开放）"}</span>
            <span className={`chip ${isOwner ? "ok" : isReviewer ? "info" : "warn"}`}>
              {isOwner ? "你是所有者（全部字段+授权+提交）" : isReviewer ? "复核员（全字段只读审阅）" : `协作者（${snap.myAccess.editFields?.length ?? 0} 可编辑 / ${snap.myAccess.viewFields?.length ?? 0} 可查看）`}
            </span>
            <span className="chip">{session.syncing ? "同步中…" : `已同步 ${session.lastSyncAt ?? "—"}`}</span>
          </div>
        </div>
        <div className="actions">
          <button className="btn" onClick={() => void session.refresh()}>立即刷新投影</button>
        </div>
      </div>

      {session.accessRevoked && (
        <div className="alert danger">
          <strong>你的协作权限已被所有者撤回。</strong>
          本页面不再下发未获准字段；本地待发命令不会重放。可刷新列表查看其他草稿，或联系所有者重新授权。
          <div style={{ marginTop: 8 }}><a className="btn sm" href="#/collab">返回列表</a></div>
        </div>
      )}

      {session.submit.reviewRequired && (
        <div className="alert warn">
          <strong>旧提交已退回复核：</strong>{session.submit.reviewRequired.message}
          <div className="small" style={{ marginTop: 6 }}>
            服务端已把最新投影（r{session.submit.reviewRequired.currentRevision}）发给你；请查看右侧审阅记录中他人的接受/清退事件，确认后按最新修订重新提交——旧修订签名不会覆盖新内容。
          </div>
          <div style={{ marginTop: 8 }} className="row wrap">
            <button className="btn primary sm" disabled={session.submit.submitting} onClick={() => void session.resubmitAfterReview()}>
              {session.submit.submitting ? <span className="spinner" /> : null} 复核无误，按 r{snap.revision} 重新提交
            </button>
            <button className="btn sm" onClick={() => void session.refresh()}>刷新并查看变更</button>
          </div>
        </div>
      )}

      {session.submit.result && (
        <div className="alert ok">
          <strong>所有者正式提交成功</strong> · 编号 <span className="mono">{session.submit.result.submissionId.slice(0, 8)}</span>
          {session.submit.result.idempotentReplay && <span className="chip warn" style={{ marginLeft: 8 }}>请求重放</span>}
          <div className="small" style={{ marginTop: 6 }}>
            提交以 r{session.submit.result.revision - 1} 草稿修订为前提锁定服务端完整有效答案；未通过校验的隐藏/缺失字段不会进入正式记录。
          </div>
          <div style={{ marginTop: 8 }}>
            <EffectiveTable
              effective={session.submit.result.effective as Record<string, string | boolean | null>}
              visible={Object.keys(session.submit.result.effective)}
              definition={snap.definition}
            />
          </div>
          {session.submit.result.ignoredHidden && session.submit.result.ignoredHidden.length > 0 && (
            <div className="small" style={{ marginTop: 6 }}>派生清退的隐藏字段：{session.submit.result.ignoredHidden.join("、")}</div>
          )}
        </div>
      )}

      {session.submit.error && <div className="alert danger">提交失败：{session.submit.error}</div>}
      {session.submit.errors && session.submit.errors.length > 0 && (
        <div className="alert danger">
          <strong>服务端校验未通过（草稿保持开放）：</strong>
          <ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>
            {session.submit.errors.map((e, i) => (
              <li key={i}>{e.fieldId ? snap.definition.fields.find((f) => f.id === e.fieldId)?.label ?? e.fieldId : ""}：{e.message} <span className="chip danger">{e.code}</span></li>
            ))}
          </ul>
        </div>
      )}

      {isOwner && !submitted && (
        <GrantPanel snap={snap} onChanged={() => void session.refresh()} />
      )}

      <div className="collab-layout">
        <div className="stack" style={{ minWidth: 0 }}>
          <div className="card form-sheet">
            <div className="card-head">
              <div>
                <h3>我获准处理的字段（{session.accessibleFields.length}）</h3>
                <div className="sub">
                  每个命令含请求号、草稿修订与改动字段；服务端先核权限/类型，再按当前上游答案判断可编辑性，原子提交并派生隐藏清退。
                </div>
              </div>
            </div>
            <div className="card-body" style={{ paddingTop: 6, paddingBottom: 6 }}>
              {session.accessibleFields.length === 0 && (
                <div className="empty">你当前没有任何获准字段。</div>
              )}
              {session.accessibleFields.map((f) => {
                const st = snap.fieldStates[f.id];
                const fstatus = session.fieldStatus[f.id];
                const disabled = !st?.editable || submitted || session.submit.submitting;
                return (
                  <div className="form-field collab-field" key={f.id}>
                    <label className="q" htmlFor={`cf_${f.id}`}>
                      {f.label}
                      {f.required && <span className="req-mark">*</span>}
                      <span className="field-meta">{f.id}</span>
                      <span className={`chip ${st.visible ? "ok" : "warn"}`} style={{ marginLeft: 8 }}>
                        {st.visible ? "显示" : "隐藏"}
                      </span>
                      {!st.editable && st.visible && <span className="chip info" style={{ marginLeft: 4 }}>只读</span>}
                      {errorFieldIds.has(f.id) && <span className="chip danger" style={{ marginLeft: 4 }}>校验错误</span>}
                    </label>
                    <div style={{ marginTop: 7 }}>
                      <FieldControl
                        field={f}
                        value={session.values[f.id] ?? snap.projection.answers[f.id] ?? null}
                        onChange={(v) => session.editField(f.id, v, f.type)}
                        invalid={errorFieldIds.has(f.id) || fstatus?.state === "rejected"}
                        disabled={disabled}
                      />
                    </div>
                    {!st.visible && st.reason && (
                      <div className="field-hidden-reason">ⓘ {st.reason.text}</div>
                    )}
                    <FieldStatusLine
                      fid={f.id}
                      status={fstatus}
                      onRetry={session.retryField}
                      onDismiss={session.dismissFieldStatus}
                    />
                  </div>
                );
              })}
            </div>
          </div>

          {isOwner && !submitted && (
            <div className="card">
              <div className="card-head">
                <h3>所有者正式提交</h3>
                <span className="sub" style={{ marginLeft: "auto" }}>以当前修订 r{snap.revision} 为前提锁定完整有效答案</span>
              </div>
              <div className="card-body">
                <div className="grid-3" style={{ alignItems: "end" }}>
                  <div>
                    <label className="field-label">提交请求号（幂等）</label>
                    <input type="text" className="mono" value={session.requestNo} onChange={(e) => session.setRequestNo(e.target.value)} />
                    <div className="hint" style={{ marginTop: 4 }}>同号同内容重放返回原结果。</div>
                  </div>
                  <div>
                    <label className="field-label">锁定的草稿修订</label>
                    <input type="text" value={`r${snap.revision}`} readOnly />
                    <div className="hint" style={{ marginTop: 4 }}>若他人先提交使修订前进，本提交将退回复核。</div>
                  </div>
                  <div>
                    <button className="btn primary" style={{ width: "100%" }} onClick={() => void session.submitDraft()} disabled={session.submit.submitting}>
                      {session.submit.submitting ? <span className="spinner" /> : null} 正式提交（锁定 r{snap.revision}）
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>

        <div className="stack" style={{ minWidth: 0 }}>
          <div className="card">
            <div className="card-head"><h3>我的字段资格与投影</h3></div>
            <div className="card-body" style={{ paddingTop: 8 }}>
              <EffectiveTable
                effective={snap.projection.answers as Record<string, string | boolean | null>}
                visible={session.accessibleFields.filter((f) => snap.fieldStates[f.id]?.visible).map((f) => f.id)}
                definition={snap.definition}
              />
              <div className="divider" />
              <div className="stack" style={{ gap: 6 }}>
                {session.accessibleFields.map((f) => {
                  const st = snap.fieldStates[f.id];
                  return (
                    <div key={f.id} className="row between eligibility-row">
                      <span className="small"><strong>{f.label}</strong> <span className="mono faint">{f.id}</span></span>
                      <span className="row wrap" style={{ gap: 4, justifyContent: "flex-end" }}>
                        <span className={`chip ${st.visible ? "ok" : "warn"}`}>{st.visible ? "可见" : "隐藏"}</span>
                        <span className={`chip ${st.editable ? "accent" : "info"}`}>{st.editable ? "可编辑" : "只读"}</span>
                      </span>
                    </div>
                  );
                })}
                {session.accessibleFields.length === 0 && <div className="empty small">无获准字段</div>}
              </div>
            </div>
          </div>

          <AuditTimeline def={snap.definition} events={session.events} />
        </div>
      </div>
    </div>
  );
}
