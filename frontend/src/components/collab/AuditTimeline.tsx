import { useMemo, useState } from "react";
import type { CollabEvent, Definition } from "../../types";
import { eventLabel, eventTone } from "../../collab/protocol";
import { renderValue } from "../FieldControl";

function fieldLabel(def: Definition, fid: string): string {
  return def.fields.find((f) => f.id === fid)?.label ?? fid;
}

function ChangeList({ def, changes, redacted }: { def: Definition; changes: Record<string, unknown>; redacted?: string[] }) {
  const entries = Object.entries(changes ?? {});
  if (!entries.length) return null;
  const redactedSet = new Set(redacted ?? []);
  return (
    <div className="audit-kv">
      {entries.map(([fid, v]) => {
        const isRedacted = redactedSet.has(fid) && (v === null || v === undefined);
        return (
          <div key={fid} className="audit-kv-row">
            <span className="audit-kv-key">{fieldLabel(def, fid)}</span>
            <span className={`mono audit-kv-val ${isRedacted ? "audit-redacted" : ""}`}>
              {isRedacted ? "🔒 无查看权，值已隐去" : v === null || v === undefined ? "（清空）" : renderValue(v)}
            </span>
          </div>
        );
      })}
    </div>
  );
}

function EventDetail({ def, ev }: { def: Definition; ev: CollabEvent }) {
  const d = ev.detail ?? {};
  if (ev.type === "command_accepted") {
    return (
      <div>
        {d.changes && <ChangeList def={def} changes={d.changes} redacted={d.redactedFields} />}
        {Array.isArray(d.delta) && d.delta.length > 0 && (
          <div className="audit-delta">
            {d.delta.map((x: any, i: number) => (
              <span key={i} className={`chip ${x.kind === "evicted" ? "warn" : x.kind === "cleared" ? "danger" : "info"}`}>
                {fieldLabel(def, x.fieldId)}：{x.kind === "evicted" ? "派生清退" : x.kind === "cleared" ? "清空" : "写入"}
              </span>
            ))}
          </div>
        )}
        {Array.isArray(d.redactedFields) && d.redactedFields.length > 0 && (
          <div className="small faint" style={{ marginTop: 4 }}>按你的字段查看权隐去：{d.redactedFields.map((f: string) => fieldLabel(def, f)).join("、")}</div>
        )}
      </div>
    );
  }
  if (ev.type === "evict" && Array.isArray(d.evicted)) {
    return (
      <div className="stack" style={{ gap: 6, marginTop: 4 }}>
        {d.evicted.map((e: any) => (
          <div key={e.fieldId} className="audit-evict">
            <span className="chip warn">{fieldLabel(def, e.fieldId)} 已移出共享有效答案</span>
            {e.reason?.text && <div className="small faint" style={{ marginTop: 3 }}>{e.reason.text}</div>}
          </div>
        ))}
      </div>
    );
  }
  if (ev.type === "command_rejected") {
    return (
      <div>
        <div className="audit-reject-msg">{d.message ?? d.code}</div>
        {Array.isArray(d.fields) && d.fields.map((f: any, i: number) => (
          <div key={i} className="small" style={{ marginTop: 4 }}>
            <span className="chip danger">{fieldLabel(def, f.fieldId)}</span>{" "}
            <span className="faint">{f.reason?.text ?? ""}</span>
          </div>
        ))}
        {Array.isArray(d.errors) && d.errors.map((e: any, i: number) => (
          <div key={i} className="small" style={{ marginTop: 2 }}>
            <span className="chip danger">{e.code}</span> {fieldLabel(def, e.fieldId ?? "")}：{e.message}
          </div>
        ))}
        {Array.isArray(d.deniedFields) && (
          <div className="small" style={{ marginTop: 4 }}>
            无权字段：{d.deniedFields.map((f: string) => fieldLabel(def, f)).join("、")}
          </div>
        )}
        {d.redactedFields?.length > 0 && (
          <div className="small faint" style={{ marginTop: 4 }}>已按你的查看权限隐去：{d.redactedFields.join("、")}</div>
        )}
      </div>
    );
  }
  if (ev.type === "grant_change") {
    return (
      <div className="small" style={{ marginTop: 3 }}>
        对 <strong className="mono">{d.target}</strong> {d.action === "revoke" ? "撤回全部权限" : "更新授权"}：
        编辑 {((d.editFields as string[]) ?? []).map((f) => fieldLabel(def, f)).join("、") || "—"}；
        查看 {((d.viewFields as string[]) ?? []).map((f) => fieldLabel(def, f)).join("、") || "—"}
      </div>
    );
  }
  if (ev.type === "submit") {
    return (
      <div className="small" style={{ marginTop: 3 }}>
        提交编号 <span className="mono">{String(d.submissionId ?? "").slice(0, 8)}</span>；
        有效字段 {((d.effectiveFields as string[]) ?? []).length} 个
        {Array.isArray(d.ignoredHidden) && d.ignoredHidden.length > 0 &&
          `；清退隐藏字段 ${d.ignoredHidden.map((f) => fieldLabel(def, f)).join("、")}`}
      </div>
    );
  }
  if (ev.type === "submit_rejected") {
    return (
      <div className="small" style={{ marginTop: 3 }}>
        {d.code === "collab_review_required"
          ? `旧提交基于 r${d.expectedRevision}，当前 r${d.currentRevision}，已退回复核`
          : d.code === "validation_failed"
            ? `校验未通过：${(d.errors ?? []).map((e: any) => e.message).join("；")}`
            : (d.message ?? d.code)}
      </div>
    );
  }
  if (ev.type === "create") {
    return <div className="small faint" style={{ marginTop: 3 }}>绑定版本 {String(d.versionId ?? "").slice(0, 8)}，初始字段 {((d.seededFields as string[]) ?? []).length} 个</div>;
  }
  return null;
}

const TYPE_GLYPH: Record<string, string> = {
  create: "◆",
  command_accepted: "✓",
  command_rejected: "✕",
  evict: "⇣",
  grant_change: "🔑",
  submit: "🚀",
  submit_rejected: "↩",
};

export function AuditTimeline({ def, events }: { def: Definition; events: CollabEvent[] }) {
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const ordered = useMemo(() => [...events].sort((a, b) => b.seq - a.seq), [events]);
  const toggle = (seq: number) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(seq)) next.delete(seq);
      else next.add(seq);
      return next;
    });
  };

  return (
    <div className="card audit-card">
      <div className="card-head">
        <h3>协作审阅记录</h3>
        <span className="sub" style={{ marginLeft: "auto" }}>
          {events.length} 条 · 值按你的字段权限投影
        </span>
      </div>
      <div className="card-body" style={{ paddingTop: 8, maxHeight: 560, overflowY: "auto" }}>
        {ordered.length === 0 && <div className="empty">暂无命令记录</div>}
        <ol className="audit-timeline">
          {ordered.map((ev) => {
            const tone = eventTone(ev.type);
            const isOpen = expanded.has(ev.seq);
            const hasDetail = ev.type !== "create" || true;
            return (
              <li key={ev.seq} className={`audit-item audit-${tone}`}>
                <span className={`audit-glyph chip ${tone}`}>{TYPE_GLYPH[ev.type] ?? "•"}</span>
                <div className="audit-body">
                  <div className="audit-head-row">
                    <strong className="audit-title">{eventLabel(ev.type)}</strong>
                    {ev.revision != null && <span className="chip info">r{ev.revision}</span>}
                    <span className="audit-actor">{ev.actorName || ev.actor}</span>
                    <span className="audit-time faint">{new Date(ev.createdAt).toLocaleTimeString()}</span>
                  </div>
                  <EventDetail def={def} ev={ev} />
                  {hasDetail && (
                    <button type="button" className="btn ghost sm audit-toggle" onClick={() => toggle(ev.seq)}>
                      {isOpen ? "收起" : "详情"}
                    </button>
                  )}
                  {isOpen && (
                    <pre className="audit-raw mono">{JSON.stringify(ev.detail, null, 2)}</pre>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      </div>
    </div>
  );
}
