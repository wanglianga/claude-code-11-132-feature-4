import { useEffect, useState } from "react";
import { Link } from "../router";
import { api } from "../api";
import type { FormSummary } from "../types";
import { useToast } from "../components/Toast";

export function HomePage() {
  const [forms, setForms] = useState<FormSummary[]>([]);
  const [meta, setMeta] = useState<{ agency: string; noticeNo: string; engine: string; sampleFormId: string } | null>(null);
  const [name, setName] = useState("");
  const toast = useToast();

  useEffect(() => {
    api.forms().then((r) => setForms(r.forms)).catch((e) => toast.push(e.message, "err"));
    api.meta().then(setMeta).catch(() => {});
  }, []);

  const create = async () => {
    try {
      const f = await api.createForm({
        name: name || "未命名登记表",
        description: "",
        definition: {
          schemaVersion: 1,
          fields: [
            { id: "carry_device", label: "是否携带设备", position: 0, type: "boolean", required: true, condition: null },
            {
              id: "device_no",
              label: "设备编号",
              position: 1,
              type: "text",
              required: true,
              condition: { kind: "equals", fieldId: "carry_device", operand: true },
            },
          ],
        },
      });
      toast.push("已创建登记表草稿", "ok");
      window.location.hash = `#/design/${f.id}`;
    } catch (e: unknown) {
      toast.push((e as Error).message, "err");
    }
  };

  const sample = forms.find((f) => meta && f.id === meta.sampleFormId);
  const others = forms.filter((f) => !meta || f.id !== meta.sampleFormId);

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1 className="page-title">条件登记表平台</h1>
          <p className="page-desc">
            设计者用文本、布尔、单选、十进制定点字段建表；显示条件只允许相等、数值比较、与或非。发布生成不可变版本，填写者看到的表单随答案即时变化。
          </p>
        </div>
      </div>

      <div className="grid-2" style={{ gridTemplateColumns: "minmax(0,1.6fr) minmax(0,1fr)", alignItems: "start" }}>
        <div className="stack">
          <div className="card">
            <div className="card-head">
              <h3>登记表</h3>
              <span className="sub" style={{ marginLeft: "auto" }}>{forms.length} 张</span>
            </div>
            <div className="card-body" style={{ paddingTop: 8 }}>
              {sample && (
                <div className="row between" style={{ padding: "12px 0", borderBottom: "1px solid var(--surface-2)" }}>
                  <div>
                    <div className="row" style={{ gap: 8 }}>
                      <strong>{sample.name}</strong>
                      <span className="chip accent">虚构样例</span>
                      <span className="chip">{sample.status === "published" ? `已发布 rev ${sample.revision}` : "草稿"}</span>
                    </div>
                    <p className="hint" style={{ margin: "4px 0 0", maxWidth: 480 }}>{sample.description}</p>
                  </div>
                  <div className="row" style={{ gap: 6 }}>
                    <Link className="btn sm" href={`#/design/${sample.id}`}>设计</Link>
                    <Link className="btn sm primary" href={`#/fill/${sample.id}`}>填写</Link>
                  </div>
                </div>
              )}
              {others.map((f) => (
                <div key={f.id} className="row between" style={{ padding: "12px 0", borderBottom: "1px solid var(--surface-2)" }}>
                  <div>
                    <strong>{f.name}</strong>
                    <div className="hint">
                      {f.status === "published" ? `已发布 rev ${f.revision}` : "草稿"} · {f.versionCount} 个版本
                    </div>
                  </div>
                  <div className="row" style={{ gap: 6 }}>
                    <Link className="btn sm" href={`#/design/${f.id}`}>设计</Link>
                    {f.versionCount > 0 && <Link className="btn sm primary" href={`#/fill/${f.id}`}>填写</Link>}
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="card">
            <div className="card-head"><h3>新建登记表</h3></div>
            <div className="card-body">
              <div className="row">
                <input type="text" placeholder="登记表名称" value={name} onChange={(e) => setName(e.target.value)} />
                <button className="btn primary" onClick={create} style={{ flex: "none" }}>
                  创建并设计
                </button>
              </div>
            </div>
          </div>
        </div>

        <div className="stack">
          <div className="card card-pad">
            <div className="metric">
              <span className="cap">示例机构</span>
              <span style={{ fontWeight: 600, fontSize: 15 }}>{meta?.agency ?? "—"}</span>
            </div>
            <div className="divider" />
            <dl className="kv">
              <dt>公告编号</dt><dd>{meta?.noticeNo ?? "—"}</dd>
              <dt>求值引擎</dt><dd>{meta?.engine ?? "—"}</dd>
            </dl>
            <p className="hint" style={{ marginBottom: 0 }}>
              全部为虚构数据，不接入任何外部政务系统。本地账号见左侧切换器。
            </p>
          </div>

          <div className="card card-pad">
            <h3 style={{ margin: "0 0 10px", fontSize: 13.5 }}>语义要点</h3>
            <ul className="small" style={{ margin: 0, paddingLeft: 18, color: "var(--ink-2)", lineHeight: 1.8 }}>
              <li>显示按依赖图拓扑顺序计算，条件引用隐藏字段视为空。</li>
              <li>只有 <code>isEmpty</code> 对空成立；其他比较对空一律 false。</li>
              <li>空 ≠ 0 ≠ false ≠ ""，数值以整数×10<sup>-scale</sup> 精确保存。</li>
              <li>被隐藏字段不参与有效答案，也不触发必填。</li>
            </ul>
          </div>

          <Link className="card card-pad" href="#/submissions" style={{ textDecoration: "none" }}>
            <div className="row between">
              <div>
                <strong>提交列表</strong>
                <div className="hint">查看服务端复核后的有效答案快照</div>
              </div>
              <span className="faint">→</span>
            </div>
          </Link>

          <Link className="card card-pad" href="#/lab" style={{ textDecoration: "none" }}>
            <div className="row between">
              <div>
                <strong>验证实验室</strong>
                <div className="hint">二十分支性能、伪造隐藏值、循环条件、旧版与并发</div>
              </div>
              <span className="faint">→</span>
            </div>
          </Link>
        </div>
      </div>
    </div>
  );
}
