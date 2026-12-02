import { useMemo } from "react";
import type { Evaluation } from "../types";
import type { Definition } from "../engine";
import { FieldControl, EffectiveTable } from "./FieldControl";
import type { useFillSession } from "../hooks/useFillSession";

interface Props {
  definition: Definition;
  session: ReturnType<typeof useFillSession>;
  submittedErrors?: Evaluation["errors"] | null;
  disabled?: boolean;
  showStash?: boolean;
}

export function FillForm({ definition, session, submittedErrors, disabled, showStash = true }: Props) {
  const { answers, setAnswer, local, stash, restoreStashed } = session;
  const errorByField = useMemo(() => {
    const m: Record<string, { code: string; message: string }> = {};
    for (const e of local.errors) m[e.fieldId] = e;
    for (const e of submittedErrors ?? []) m[e.fieldId] = e;
    return m;
  }, [local.errors, submittedErrors]);

  const ordered = [...definition.fields].sort((a, b) => a.position - b.position);
  const visibleSet = new Set(local.visible);

  return (
    <div className="grid-2" style={{ gridTemplateColumns: "minmax(0,1fr) 330px", alignItems: "start" }}>
      <div className="card form-sheet">
        <div className="card-head">
          <div>
            <h3>{definition.fields.length} 个字段 · 当前显示 {local.visible.length} 个</h3>
            <div className="sub">
              显示条件按依赖图拓扑顺序计算；被隐藏字段不计入有效答案，也不触发必填。
            </div>
          </div>
        </div>
        <div className="card-body" style={{ paddingTop: 6, paddingBottom: 6 }}>
          {ordered.map((f) => {
            const visible = visibleSet.has(f.id);
            if (!visible) return null;
            const err = errorByField[f.id];
            const raw = answers[f.id];
            return (
              <div className="form-field" key={f.id}>
                <label className="q" htmlFor={`f_${f.id}`}>
                  {f.label}
                  {f.required && <span className="req-mark">*</span>}
                  <span className="field-meta">{f.id}</span>
                </label>
                <div style={{ marginTop: 7 }}>
                  <FieldControl
                    field={f}
                    value={raw ?? null}
                    onChange={(v) => setAnswer(f.id, v)}
                    invalid={!!err}
                    disabled={disabled}
                  />
                </div>
                {err && (
                  <div className="field-error">
                    <span>⚠</span>
                    <span>{err.message}</span>
                    <span className="chip" style={{ marginLeft: 4 }}>{err.code}</span>
                  </div>
                )}
              </div>
            );
          })}
          {local.visible.length === 0 && (
            <div className="empty" style={{ margin: "20px 0" }}>
              当前没有任何显示字段。请调整上方选项。
            </div>
          )}
        </div>
      </div>

      <div className="stack">
        <div className="card">
          <div className="card-head">
            <h3>当前有效答案</h3>
            <span className="chip accent" style={{ marginLeft: "auto" }}>
              服务端同一语义
            </span>
          </div>
          <div className="card-body" style={{ paddingTop: 8 }}>
            <EffectiveTable effective={local.effective} visible={local.visible} definition={definition} />
          </div>
        </div>

        {local.errors.length > 0 && (
          <div className="alert warn">
            <strong>{local.errors.length} 项待处理：</strong>
            <ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>
              {local.errors.map((e) => (
                <li key={e.fieldId + e.code}>
                  <strong>{definition.fields.find((f) => f.id === e.fieldId)?.label ?? e.fieldId}</strong>：{e.message}
                </li>
              ))}
            </ul>
          </div>
        )}

        {local.ignoredHidden.length > 0 && (
          <div className="alert info">
            已忽略的隐藏字段输入（不会写入正式提交）：
            <div className="row wrap" style={{ marginTop: 6, gap: 6 }}>
              {local.ignoredHidden.map((fid) => (
                <span className="chip warn" key={fid}>
                  {definition.fields.find((f) => f.id === fid)?.label ?? fid}
                </span>
              ))}
            </div>
          </div>
        )}

        {showStash && Object.keys(stash).length > 0 && (
          <div className="card">
            <div className="card-head">
              <h3>本机草稿暂存</h3>
              <span className="sub" style={{ marginLeft: "auto" }}>仅本浏览器可见</span>
            </div>
            <div className="card-body" style={{ paddingTop: 8 }}>
              <p className="hint" style={{ marginTop: 0 }}>
                以下字段在隐藏前的输入已暂存在本机。重新显示后可选择恢复；不恢复则和服务端一致视为空。
              </p>
              {Object.entries(stash).map(([fid, val]) => {
                const f = definition.fields.find((x) => x.id === fid);
                if (!f) return null;
                const isVisible = visibleSet.has(f.id);
                return (
                  <div key={fid} className="row between hidden-note" style={{ marginTop: 6 }}>
                    <span>
                      <strong>{f.label}</strong>{" "}
                      <span className="mono faint">{JSON.stringify(val)}</span>
                    </span>
                    <button
                      type="button"
                      className="btn sm"
                      disabled={!isVisible || disabled}
                      title={isVisible ? "恢复到当前输入" : "字段当前隐藏，先让其显示"}
                      onClick={() => restoreStashed(fid)}
                    >
                      恢复
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
