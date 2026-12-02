import { useState } from "react";
import { runScenario, type ScenarioReport, type ScenarioStep } from "../../collab/scenario";
import type { CollabSnapshot, Definition } from "../../types";
import { renderValue } from "../FieldControl";

function ProjectionPane({ title, snap, tone }: { title: string; snap: CollabSnapshot | null; tone: string }) {
  if (!snap) {
    return (
      <div className="scenario-pane">
        <div className="scenario-pane-head">{title}</div>
        <div className="empty small">无投影（权限已撤回或剧本未完成）</div>
      </div>
    );
  }
  const def: Definition = snap.definition;
  const fields = [...def.fields]
    .filter((f) => f.id in snap.fieldStates || f.id in snap.projection.answers)
    .sort((a, b) => a.position - b.position);
  return (
    <div className={`scenario-pane ${tone}`}>
      <div className="scenario-pane-head">
        {title}
        <span className="chip" style={{ marginLeft: "auto" }}>
          {snap.myAccess.kind} · r{snap.revision}
        </span>
      </div>
      <table className="effective-table">
        <thead>
          <tr><th>字段</th><th>该视角可见值 / 资格</th></tr>
        </thead>
        <tbody>
          {fields.map((f) => {
            const st = snap.fieldStates[f.id];
            const v = snap.projection.answers[f.id];
            return (
              <tr key={f.id}>
                <td className="key">
                  {f.label}
                  <div className="faint mono" style={{ fontSize: 10.5 }}>{f.id}</div>
                </td>
                <td>
                  <span className={`val ${v === undefined || v === null ? "null" : ""}`}>
                    {v === undefined ? (
                      <span className="faint">— 不在获准投影中 —</span>
                    ) : (
                      renderValue(v)
                    )}
                  </span>
                  <div className="row wrap" style={{ marginTop: 3, gap: 4 }}>
                    {st && (
                      <>
                        <span className={`chip ${st.visible ? "ok" : "warn"}`}>{st.visible ? "显示" : "隐藏"}</span>
                        <span className={`chip ${st.editable ? "accent" : "info"}`}>{st.editable ? "可编辑" : "只读/无编辑权"}</span>
                      </>
                    )}
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function ScenarioConsole() {
  const [running, setRunning] = useState(false);
  const [steps, setSteps] = useState<ScenarioStep[]>([]);
  const [report, setReport] = useState<ScenarioReport | null>(null);

  const run = async () => {
    setRunning(true);
    setSteps([]);
    setReport(null);
    try {
      const r = await runScenario((s) => setSteps((prev) => [...prev, s]));
      setReport(r);
    } finally {
      setRunning(false);
    }
  };

  return (
    <div className="card scenario-card">
      <div className="card-head">
        <div>
          <h3>双人协作剧本 · 一键端到端演示</h3>
          <div className="sub">
            以 <span className="mono">clerk</span>（所有者·李填）与 <span className="mono">clerk2</span>（协办·王协）两个本地账号，
            经真实 HTTP 协议依次执行四个碰撞场景并逐条断言；所有检查走服务端权限/类型/显隐/清退逻辑。
          </div>
        </div>
        <button className="btn primary" onClick={run} disabled={running}>
          {running ? <><span className="spinner" /> 剧本执行中…</> : report ? "重新运行剧本" : "运行双人剧本"}
        </button>
      </div>
      <div className="card-body">
        {steps.length === 0 && !running && (
          <div className="empty" style={{ border: 0, background: "transparent" }}>
            <p style={{ marginTop: 0 }}>
              剧本覆盖：① 两人改独立说明；② 同改一个金额（旧修订冲突 → 重试）；
              ③ 先写设备编号再关选项（派生清退）与先关选项再写编号（拒绝并解释）；
              ④ 权限中途撤回（命令 403、投影收缩、重连受限）；外加重复请求幂等、审阅脱敏与所有者提交修订锁定。
            </p>
            <p className="small">运行后可在下方看到两个账号各自收到的字段投影——未授权值从不出现在协办响应中。</p>
          </div>
        )}

        {running && steps.length === 0 && <div className="empty">正在创建草稿并授权…</div>}

        {steps.length > 0 && (
          <ol className="scenario-steps">
            {steps.map((s, i) => (
              <li key={`${s.id}-${i}`} className={`scenario-step ${s.ok ? "pass" : "fail"}`}>
                <span className={`scenario-mark ${s.ok ? "ok" : "err"}`}>{s.ok ? "✓" : "✕"}</span>
                <div className="scenario-step-body">
                  <div className="row wrap" style={{ gap: 8 }}>
                    <span className="chip info scenario-phase">{s.phase}</span>
                    <strong className="small">{s.name}</strong>
                  </div>
                  {s.detail && <div className="small faint" style={{ marginTop: 2 }}>{s.detail}</div>}
                </div>
              </li>
            ))}
          </ol>
        )}

        {report && (
          <div className="scenario-report">
            <div className={`alert ${report.failed === 0 ? "ok" : "danger"}`}>
              <strong>
                剧本结果：{report.passed} 项通过 / {report.failed} 项失败
              </strong>
              {report.draftId && <> · 草稿 <span className="mono">{report.draftId.slice(0, 8)}</span></>}
              {report.submissionId && <> · 提交 <span className="mono">{report.submissionId.slice(0, 8)}</span></>}
              {report.failed === 0 && <span className="chip ok" style={{ marginLeft: 8 }}>SCENARIO_OK</span>}
            </div>
            <div className="scenario-panes grid-2">
              <ProjectionPane title="所有者 clerk 收到的投影（全字段）" snap={report.ownerSnapshot} tone="owner" />
              <ProjectionPane title="协办 clerk2 收到的获准投影（字段集合）" snap={report.partnerSnapshot} tone="partner" />
            </div>
            <p className="hint" style={{ marginTop: 10 }}>
              注：两个投影均为服务端按字段集合返回；协办视角中 <span className="mono">owner_note / internal_note</span> 整行不出现，
              其响应与审阅记录中也找不到所有者机密值。可切换左下角身份为 clerk / clerk2 后打开同一草稿继续手工操作
              （草稿列表见下方“我的协作草稿”）。
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
