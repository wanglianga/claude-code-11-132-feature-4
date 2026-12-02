import { useCallback, useEffect, useState } from "react";
import { api, currentUser } from "../api";
import type { FormSummary, CollabDraftSummary } from "../types";
import { ScenarioConsole } from "../components/collab/ScenarioConsole";
import { CollabWorkspace } from "../components/collab/CollabWorkspace";
import { useToast } from "../components/Toast";
import { navigate } from "../router";

export function CollabPage({ param }: { param?: string }) {
  if (param) return <CollabWorkspace draftId={param} />;
  return <CollabLanding />;
}

function CollabLanding() {
  const toast = useToast();
  const user = currentUser();
  const [drafts, setDrafts] = useState<CollabDraftSummary[]>([]);
  const [forms, setForms] = useState<FormSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [formId, setFormId] = useState<string>("");
  const [versionId, setVersionId] = useState<string>("");
  const [creating, setCreating] = useState(false);
  const [demoBusy, setDemoBusy] = useState(false);
  const [collabFormId, setCollabFormId] = useState<string>("");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [d, f, meta] = await Promise.all([api.collab.listDrafts(), api.forms(), api.meta()]);
      setDrafts(d.drafts);
      const published = f.forms.filter((x) => x.versionCount > 0);
      setForms(published);
      setCollabFormId(meta.collabFormId);
      const preferred = published.find((x) => x.id === meta.collabFormId) ?? published[0];
      if (preferred) setFormId(preferred.id);
    } catch (e) {
      toast.push((e as Error).message, "err");
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!formId) return;
    api.form(formId).then((f) => {
      if (f.versions[0]) setVersionId(f.versions[0].id);
    }).catch(() => {});
  }, [formId]);

  const createDraft = async (initialAnswers: Record<string, unknown> = {}, grantPartner = false) => {
    if (!versionId) {
      toast.push("请先选择已发布的登记表版本", "err");
      return;
    }
    setCreating(true);
    try {
      const d = await api.collab.createDraft({ versionId, initialAnswers });
      if (grantPartner) {
        // Standard two-clerk demo grant on the dedicated collab form.
        await api.collab.putGrant(d.id, "clerk2", {
          editFields: ["partner_note", "amount", "device_no", "device_kind"],
          viewFields: ["carry_device"],
        });
      }
      toast.push("协作草稿已创建", "ok");
      navigate(`#/collab/${d.id}`);
    } catch (e) {
      toast.push((e as Error).message, "err");
    } finally {
      setCreating(false);
    }
  };

  const createDemoDraft = async () => {
    if (!collabFormId) return;
    setDemoBusy(true);
    try {
      const f = await api.form(collabFormId);
      const vid = f.versions[0].id;
      const d = await api.collab.createDraft(
        { versionId: vid, initialAnswers: { carry_device: true } },
      );
      await api.collab.putGrant(d.id, "clerk2", {
        editFields: ["partner_note", "amount", "device_no", "device_kind"],
        viewFields: ["carry_device"],
      });
      toast.push("已创建双人协作演示草稿并授予 clerk2 标准字段集", "ok");
      navigate(`#/collab/${d.id}`);
    } catch (e) {
      toast.push((e as Error).message, "err");
    } finally {
      setDemoBusy(false);
    }
  };

  return (
    <div className="page collab-landing">
      <div className="page-head">
        <div>
          <h1 className="page-title">多人共同填写</h1>
          <p className="page-desc">
            两位经办人用本地账号同填一份登记表：所有者按<strong>字段集合</strong>授予编辑/查看权；
            每条命令带草稿修订与请求号，服务端串行核权、核类型、按当前上游答案判定可编辑性，
            原子提交并清退隐藏值；各客户端只收到自己获准的字段投影。
          </p>
          <div className="row wrap" style={{ marginTop: 10, gap: 8 }}>
            <span className="chip accent">当前身份：{user}</span>
            <span className="chip info">可用账号：clerk（经办人甲）/ clerk2（经办人乙）/ reviewer（复核）</span>
          </div>
        </div>
      </div>

      <ScenarioConsole />

      <div className="collab-landing-grid">
        <div className="card">
          <div className="card-head">
            <h3>我的协作草稿</h3>
            <button className="btn sm" onClick={() => void load()} disabled={loading}>刷新</button>
          </div>
          <div className="card-body" style={{ paddingTop: 8 }}>
            {loading ? (
              <div className="empty">加载中…</div>
            ) : drafts.length === 0 ? (
              <div className="empty">
                还没有你拥有或被授权的协作草稿。可在下方新建，或运行上方剧本自动生成一份。
              </div>
            ) : (
              <div className="stack" style={{ gap: 8 }}>
                {drafts.map((d) => (
                  <a key={d.id} href={`#/collab/${d.id}`} className="collab-draft-row">
                    <div style={{ minWidth: 0 }}>
                      <div className="row wrap" style={{ gap: 8 }}>
                        <strong>{d.formName}</strong>
                        <span className={`chip ${d.status === "submitted" ? "ok" : "info"}`}>
                          {d.status === "submitted" ? "已提交" : "填写中"}
                        </span>
                        <span className={`chip ${d.myAccess.kind === "owner" ? "accent" : d.myAccess.kind === "reviewer" ? "info" : "warn"}`}>
                          {d.myAccess.kind === "owner" ? "所有者" : d.myAccess.kind === "reviewer" ? "复核员" : `协作者（${d.myAccess.editFields?.length ?? 0} 编辑）`}
                        </span>
                      </div>
                      <div className="small faint" style={{ marginTop: 3 }}>
                        <span className="mono">{d.id.slice(0, 8)}</span> · 所有者 {d.owner} · r{d.revision} · 更新 {new Date(d.updatedAt).toLocaleString()}
                      </div>
                    </div>
                    <span className="btn sm primary">打开 →</span>
                  </a>
                ))}
              </div>
            )}
          </div>
        </div>

        <div className="stack">
          <div className="card">
            <div className="card-head"><h3>新建协作草稿</h3></div>
            <div className="card-body">
              <label className="field-label">选择已发布登记表</label>
              <select value={formId} onChange={(e) => setFormId(e.target.value)} style={{ width: "100%" }}>
                {forms.map((f) => (
                  <option key={f.id} value={f.id}>{f.name}（v{f.latestVersionRevision ?? "?"}）</option>
                ))}
              </select>
              <div className="hint" style={{ marginTop: 6 }}>
                草稿绑定所选表单的最新不可变版本；仅处理标量字段（文本/布尔/单选/定点小数）。
              </div>
              <div className="divider" />
              <button className="btn primary" style={{ width: "100%" }} onClick={() => void createDraft({})} disabled={creating || !versionId}>
                {creating ? <span className="spinner" /> : null} 以当前身份创建空白协作草稿
              </button>
              {formId === collabFormId && (
                <button
                  className="btn"
                  style={{ width: "100%", marginTop: 8 }}
                  onClick={() => void createDraft({ carry_device: true }, true)}
                  disabled={creating || !versionId}
                >
                  创建并预置 clerk2 标准字段授权
                </button>
              )}
            </div>
          </div>

          <div className="card">
            <div className="card-head"><h3>协作演示专用草稿</h3></div>
            <div className="card-body">
              <p className="small" style={{ marginTop: 0 }}>
                专用“双人协办登记表”内置独立说明 ×2、共享金额、设备选项/编号碰撞与所有者内部备注，
                与上方剧本同一套字段。一键创建后你将以 <span className="mono">clerk</span> 所有者身份进入，
                并已给 <span className="mono">clerk2</span> 授予标准字段集；切换左下角身份为 clerk2 即可在另一视角操作。
              </p>
              <button className="btn primary" style={{ width: "100%" }} onClick={() => void createDemoDraft()} disabled={demoBusy || !collabFormId}>
                {demoBusy ? <span className="spinner" /> : null} 一键创建演示草稿（含授权）
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
