import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { evaluate } from "../engine";
import { api } from "../api";
import type { Definition, FormDetail, ValidationError } from "../types";
import { FieldEditor, makeField, normalizeDefinition } from "../components/FieldEditor";
import { FillForm } from "../components/FillForm";
import { useFillSession } from "../hooks/useFillSession";
import { useToast } from "../components/Toast";
import type { FieldType } from "../types";

export function DesignerPage({ formId }: { formId: string }) {
  const [form, setForm] = useState<FormDetail | null>(null);
  const [definition, setDefinition] = useState<Definition | null>(null);
  const [errors, setErrors] = useState<ValidationError[]>([]);
  const [mode, setMode] = useState<"edit" | "preview">("edit");
  const [busy, setBusy] = useState(false);
  const [previewAnswers, setPreviewAnswers] = useState<Record<string, unknown>>({});
  const toast = useToast();

  const load = useCallback(async () => {
    const f = await api.form(formId);
    setForm(f);
    setDefinition(f.definition ?? { schemaVersion: 1, fields: [] });
  }, [formId]);

  useEffect(() => {
    load().catch((e) => toast.push(e.message, "err"));
  }, [load]);

  const validate = useCallback(async () => {
    if (!definition) return [];
    const res = await api.validateForm(formId, definition);
    setErrors(res.errors);
    return res.errors;
  }, [definition, formId]);

  useEffect(() => {
    if (!definition) return;
    const t = window.setTimeout(() => {
      validate().catch(() => {});
    }, 350);
    return () => window.clearTimeout(t);
  }, [definition, validate]);

  const updateField = (idx: number, f: Definition["fields"][number]) => {
    if (!definition) return;
    const fields = [...definition.fields];
    fields[idx] = f;
    setDefinition({ ...definition, fields });
  };

  const move = (idx: number, dir: -1 | 1) => {
    if (!definition) return;
    const j = idx + dir;
    if (j < 0 || j >= definition.fields.length) return;
    const fields = [...definition.fields];
    [fields[idx], fields[j]] = [fields[j], fields[idx]];
    setDefinition(normalizeDefinition({ ...definition, fields }));
  };

  const remove = (idx: number) => {
    if (!definition) return;
    setDefinition(normalizeDefinition({ ...definition, fields: definition.fields.filter((_, i) => i !== idx) }));
  };

  const add = (t: FieldType) => {
    if (!definition) return;
    const f = makeField(t, definition.fields.length);
    setDefinition({ ...definition, fields: [...definition.fields, f] });
  };

  const save = async () => {
    if (!definition) return;
    setBusy(true);
    try {
      const errs = await validate();
      if (errs.length) {
        toast.push(`定义有 ${errs.length} 个问题，未保存`, "err");
        return;
      }
      const f = await api.saveFormDraft(formId, { name: form?.name, definition });
      setForm(f);
      setDefinition(f.definition ?? definition);
      toast.push("设计草稿已保存（未发布，不影响填写记录）", "ok");
    } catch (e: unknown) {
      toast.push((e as Error).message, "err");
    } finally {
      setBusy(false);
    }
  };

  const publish = async () => {
    if (!definition) return;
    setBusy(true);
    try {
      const errs = await validate();
      if (errs.length) {
        toast.push(`定义有 ${errs.length} 个问题，不能发布`, "err");
        return;
      }
      await api.saveFormDraft(formId, { name: form?.name, definition });
      const v = await api.publish(formId);
      toast.push(`已发布不可变版本 v${v.revision}；条件计划构建 ${v.plan?.buildMs?.toFixed?.(2) ?? "?"}ms，核对 ${v.plan?.verifiedProbes ?? "?"} 组探针`, "ok");
      await load();
    } catch (e: unknown) {
      const err = e as { message?: string; detail?: { errors?: ValidationError[] } };
      if (err.detail?.errors) setErrors(err.detail.errors);
      toast.push(err.message ?? "发布失败", "err");
    } finally {
      setBusy(false);
    }
  };

  if (!form || !definition) {
    return <div className="page"><div className="empty">加载中…</div></div>;
  }

  const latest = form.versions[0];

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1 className="page-title">{form.name}</h1>
          <p className="page-desc">{form.description}</p>
          <div className="row wrap" style={{ marginTop: 10, gap: 8 }}>
            <span className="chip">{form.status === "published" ? "已发布" : "草稿"}</span>
            <span className="chip">当前 revision {form.revision}</span>
            {latest && <span className="chip info">最新版本 v{latest.revision}</span>}
            {errors.length === 0 ? (
              <span className="chip ok"><span className="dot" />定义可发布</span>
            ) : (
              <span className="chip danger"><span className="dot" />{errors.length} 个问题</span>
            )}
          </div>
        </div>
        <div className="actions">
          <div className="seg">
            <button className={mode === "edit" ? "on" : ""} onClick={() => setMode("edit")}>设计</button>
            <button className={mode === "preview" ? "on" : ""} onClick={() => setMode("preview")}>预览</button>
          </div>
          <button className="btn" onClick={save} disabled={busy}>保存草稿</button>
          <button className="btn primary" onClick={publish} disabled={busy || errors.length > 0}>发布新版本</button>
        </div>
      </div>

      {errors.length > 0 && (
        <div className="alert danger" style={{ marginBottom: 16 }}>
          <strong>发布前需修正：</strong>
          <ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>
            {errors.map((e, i) => (
              <li key={i}>
                {e.message} <span className="mono faint">[{e.code}]</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {mode === "edit" ? (
        <div className="design-layout">
          <div>
            {definition.fields.map((f, i) => (
              <FieldEditor
                key={f.id + i}
                field={f}
                index={i}
                total={definition.fields.length}
                fields={definition.fields}
                onChange={(nf) => updateField(i, nf)}
                onMove={(d) => move(i, d)}
                onRemove={() => remove(i)}
              />
            ))}
            <div className="row wrap" style={{ marginTop: 14 }}>
              {(["text", "boolean", "single_select", "decimal"] as FieldType[]).map((t) => (
                <button key={t} className="btn" onClick={() => add(t)}>
                  + {t === "text" ? "文本" : t === "boolean" ? "布尔" : t === "single_select" ? "单选" : "十进制数"}
                </button>
              ))}
            </div>
          </div>

          <div className="stack">
            <GraphCard definition={definition} />
            <VersionsCard form={form} />
          </div>
        </div>
      ) : (
        <PreviewPane
          definition={definition}
          formId={formId}
          previewAnswers={previewAnswers}
          setPreviewAnswers={setPreviewAnswers}
        />
      )}
    </div>
  );
}

function GraphCard({ definition }: { definition: Definition }) {
  const deps: Record<string, string[]> = {};
  const refsOf = (c: Definition["fields"][number]["condition"], acc: Set<string>) => {
    if (!c) return;
    if (c.kind === "and" || c.kind === "or") c.items.forEach((x) => refsOf(x, acc));
    else if (c.kind === "not") refsOf(c.item, acc);
    else acc.add(c.fieldId);
  };
  for (const f of definition.fields) {
    const s = new Set<string>();
    refsOf(f.condition, s);
    deps[f.id] = [...s];
  }
  const order = topo(definition);
  const label = (id: string) => definition.fields.find((f) => f.id === id)?.label ?? id;
  return (
    <div className="card">
      <div className="card-head">
        <h3>依赖图</h3>
        <span className="sub" style={{ marginLeft: "auto" }}>无环才能发布</span>
      </div>
      <div className="card-body" style={{ paddingTop: 10 }}>
        <div className="stack" style={{ gap: 7 }}>
          {definition.fields.map((f) => (
            <div key={f.id} className="row" style={{ gap: 6, fontSize: 12 }}>
              <span className="mono" style={{ color: "var(--ink-2)", flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {f.label}
              </span>
              <span className="faint">←</span>
              {deps[f.id]?.length ? (
                deps[f.id].map((d) => (
                  <span key={d} className="chip" style={{ fontSize: 10.5 }}>{label(d)}</span>
                ))
              ) : (
                <span className="chip ok" style={{ fontSize: 10.5 }}>总是显示</span>
              )}
            </div>
          ))}
        </div>
        <div className="divider" />
        <div className="small faint">拓扑顺序</div>
        <div className="mono small" style={{ color: "var(--ink-2)" }}>
          {order.length ? order.map(label).join(" → ") : "（存在环，无法排序）"}
        </div>
      </div>
    </div>
  );
}

function topo(def: Definition): string[] {
  const ids = new Set(def.fields.map((f) => f.id));
  const deps: Record<string, string[]> = {};
  const refsOf = (c: Definition["fields"][number]["condition"], acc: Set<string>) => {
    if (!c) return;
    if (c.kind === "and" || c.kind === "or") c.items.forEach((x) => refsOf(x, acc));
    else if (c.kind === "not") refsOf(c.item, acc);
    else acc.add(c.fieldId);
  };
  for (const f of def.fields) {
    const s = new Set<string>();
    refsOf(f.condition, s);
    deps[f.id] = [...s].filter((x) => ids.has(x));
  }
  const indeg: Record<string, number> = {};
  const children: Record<string, string[]> = {};
  for (const id of ids) { indeg[id] = deps[id].length; children[id] = []; }
  for (const [n, ds] of Object.entries(deps)) ds.forEach((d) => children[d]?.push(n));
  const ready = [...ids].filter((n) => indeg[n] === 0).sort();
  const out: string[] = [];
  while (ready.length) {
    const n = ready.shift()!;
    out.push(n);
    for (const c of children[n]) {
      indeg[c] -= 1;
      if (indeg[c] === 0) ready.push(c);
    }
  }
  return out.length === ids.size ? out : [];
}

function VersionsCard({ form }: { form: FormDetail }) {
  return (
    <div className="card">
      <div className="card-head">
        <h3>发布版本</h3>
        <span className="sub" style={{ marginLeft: "auto" }}>{form.versions.length} 个</span>
      </div>
      <div className="card-body" style={{ paddingTop: 8 }}>
        {form.versions.length === 0 && <div className="hint">尚未发布。发布后生成不可变版本，已填草稿仍绑定旧版。</div>}
        {form.versions.map((v) => (
          <div key={v.id} className="row between" style={{ padding: "6px 0", borderBottom: "1px solid var(--surface-2)" }}>
            <div>
              <strong>v{v.revision}</strong>
              <div className="mono faint small">{v.definition_hash.slice(0, 12)}…</div>
            </div>
            <span className="small faint">{new Date(v.created_at).toLocaleString()}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function PreviewPane({
  definition,
  formId,
  previewAnswers,
  setPreviewAnswers,
}: {
  definition: Definition;
  formId: string;
  previewAnswers: Record<string, unknown>;
  setPreviewAnswers: (a: Record<string, unknown>) => void;
}) {
  const [serverParity, setServerParity] = useState<"idle" | "checking" | "same" | "diff">("idle");
  const [serverPreview, setServerPreview] = useState<{ visible: string[]; effective: Record<string, string | boolean | null> } | null>(null);
  const localEval = evaluate(definition, previewAnswers, null);
  const localKey = JSON.stringify({ v: localEval.visible, e: localEval.effective });
  const localKeyRef = useRef(localKey);
  localKeyRef.current = localKey;
  useEffect(() => {
    let alive = true;
    setServerParity("checking");
    const t = window.setTimeout(() => {
      api
        .preview(formId, previewAnswers)
        .then((r) => {
          if (!alive) return;
          const serverKey = JSON.stringify({ v: r.visible, e: r.effective });
          setServerPreview({ visible: r.visible, effective: r.effective });
          setServerParity(serverKey === localKeyRef.current ? "same" : "diff");
        })
        .catch(() => alive && setServerParity("diff"));
    }, 400);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [formId, previewAnswers]);
  // A pseudo-session over local state, no server write.
  const session = useMemo(() => {
    return {
      answers: previewAnswers,
      stash: {},
      revision: 0,
      loading: false,
      error: null,
      conflict: null,
      saving: false,
      lastSavedAt: null,
      local: null as never as ReturnType<typeof evaluate>,
      draft: null,
      setAnswer: (fid: string, v: unknown) => {
        const next = { ...previewAnswers };
        if (v === null || v === undefined) delete next[fid];
        else next[fid] = v;
        setPreviewAnswers(next);
      },
      restoreStashed: () => {},
      save: async () => {},
      reload: async () => {},
      setError: () => {},
      setAnswers: setPreviewAnswers,
    };
  }, [previewAnswers, setPreviewAnswers]);
  // FillForm renders against local evaluation computed by the shared engine.
  session.local = evaluate(definition, previewAnswers, null);
  return (
    <div>
      <div className="alert info" style={{ marginBottom: 14 }}>
        预览使用与填写、服务端复核相同的解释语义（未发布定义）。这里不写服务端记录；服务端{" "}
        <code>POST /api/forms/{formId}/preview</code> 也会返回同一有效集合。
        <span style={{ marginLeft: 8 }} className={`chip ${serverParity === "same" ? "ok" : serverParity === "diff" ? "danger" : "warn"}`}>
          {serverParity === "same" ? "本地与服务端有效集合一致" : serverParity === "diff" ? "服务端预览不一致" : "核对中…"}
        </span>
        {serverPreview && serverParity === "diff" && (
          <div className="small" style={{ marginTop: 6 }}>
            服务端返回可见字段 {serverPreview.visible.length} 个。请检查是否与本地一致。
          </div>
        )}
      </div>
      <FillForm definition={definition} session={session as unknown as ReturnType<typeof useFillSession>} showStash={false} />
    </div>
  );
}

