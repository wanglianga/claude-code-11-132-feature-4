import { useEffect, useState } from "react";
import { api } from "../api";
import type { SubmissionSummary } from "../types";
import { renderValue } from "../components/FieldControl";
import { useToast } from "../components/Toast";

export function SubmissionsPage({ formId }: { formId?: string }) {
  const [rows, setRows] = useState<SubmissionSummary[]>([]);
  const [selected, setSelected] = useState<Record<string, unknown> | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const toast = useToast();

  useEffect(() => {
    api
      .submissions(formId)
      .then((r) => setRows(r.submissions))
      .catch((e) => toast.push(e.message, "err"));
  }, [formId]);

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1 className="page-title">提交列表</h1>
          <p className="page-desc">正式提交的服务端复核结果快照，按版本冻结。点击行查看字段元数据。</p>
        </div>
      </div>

      {rows.length === 0 ? (
        <div className="empty">暂无提交。先到“填写”页提交一份。</div>
      ) : (
        <div className="card scroll-x">
          <table className="table">
            <thead>
              <tr>
                <th>提交编号</th>
                <th>请求号</th>
                <th>版本</th>
                <th>有效答案快照</th>
                <th>求值</th>
                <th>填写人</th>
                <th>时间</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr
                  key={r.id}
                  className="clickable"
                  onClick={async () => {
                    if (expanded === r.id) {
                      setExpanded(null);
                      setSelected(null);
                      return;
                    }
                    const detail = await api.submission(r.id);
                    setExpanded(r.id);
                    setSelected(detail);
                  }}
                >
                  <td className="mono">{r.id.slice(0, 8)}</td>
                  <td className="mono small">{r.request_no}</td>
                  <td>
                    <span className="chip">v{r.version_revision}</span>
                  </td>
                  <td>
                    <div className="row wrap" style={{ gap: 5 }}>
                      {Object.entries(r.effective ?? {}).map(([k, v]) => (
                        <span key={k} className="chip" style={{ fontFamily: "var(--mono)", fontSize: 10.5 }}>
                          {k}={renderValue(v)}
                        </span>
                      ))}
                      {Object.keys(r.effective ?? {}).length === 0 && <span className="faint small">（空）</span>}
                    </div>
                  </td>
                  <td><span className={`chip ${r.engine_used === "compiled" ? "ok" : "warn"}`}>{r.engine_used}</span></td>
                  <td className="small">{r.created_by}</td>
                  <td className="small faint">{new Date(r.createdAt).toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {expanded && selected && (
        <div className="card" style={{ marginTop: 16 }}>
          <div className="card-head">
            <h3>提交详情</h3>
            <button className="btn sm ghost" style={{ marginLeft: "auto" }} onClick={() => { setExpanded(null); setSelected(null); }}>
              收起
            </button>
          </div>
          <div className="card-body">
            <dl className="kv">
              <dt>提交编号</dt>
              <dd>{String(selected.id)}</dd>
              <dt>请求号</dt>
              <dd>{String(selected.request_no)}</dd>
              <dt>版本</dt>
              <dd>{String(selected.versionId)} (v{String(selected.version_revision)})</dd>
              <dt>草稿修订</dt>
              <dd>r{String(selected.draft_revision)}</dd>
              <dt>负载哈希</dt>
              <dd>{String(selected.payload_hash)}</dd>
              <dt>求值方式</dt>
              <dd>{String(selected.engine_used)}</dd>
            </dl>
            <div className="divider" />
            <h4 className="small" style={{ margin: "0 0 8px" }}>冻结的有效答案</h4>
            <pre className="mono" style={{ background: "var(--surface-2)", padding: 12, borderRadius: 8, overflowX: "auto" }}>
              {JSON.stringify(selected.effective, null, 2)}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
}
