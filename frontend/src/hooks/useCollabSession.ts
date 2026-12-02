import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError } from "../api";
import type { CollabEvent, CollabSnapshot, CollabSubmitResult, Definition } from "../types";
import {
  classifyError,
  makeRequestNo,
  mergeProjectionValues,
  hiddenRejectionText,
} from "../collab/protocol";

export type FieldSendState =
  | { state: "idle" }
  | { state: "sending"; requestNo: string }
  | { state: "ok"; revision: number; note?: string }
  | { state: "retry"; revision: number }
  | { state: "rejected"; kind: string; message: string }
  | { state: "forbidden"; message: string }
  | { state: "error"; message: string };

export interface SubmitState {
  submitting: boolean;
  result: CollabSubmitResult | null;
  reviewRequired: { currentRevision: number; message: string } | null;
  errors: { fieldId?: string; code: string; message: string }[] | null;
  error: string | null;
}

const POLL_MS = 2000;

export function useCollabSession(draftId: string) {
  const [snap, setSnap] = useState<CollabSnapshot | null>(null);
  const [events, setEvents] = useState<CollabEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [fatal, setFatal] = useState<string | null>(null);
  const [accessRevoked, setAccessRevoked] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [lastSyncAt, setLastSyncAt] = useState<string | null>(null);
  const [values, setValues] = useState<Record<string, unknown>>({});
  const [fieldStatus, setFieldStatus] = useState<Record<string, FieldSendState>>({});
  const [submit, setSubmit] = useState<SubmitState>({
    submitting: false, result: null, reviewRequired: null, errors: null, error: null,
  });
  const [requestNo, setRequestNo] = useState(() => makeRequestNo("SUB"));

  const dirtyRef = useRef<Set<string>>(new Set());
  const timersRef = useRef<Record<string, number>>({});
  const lastEventSeqRef = useRef(0);
  const snapRef = useRef<CollabSnapshot | null>(null);
  snapRef.current = snap;
  // The bound form version is immutable for the draft's lifetime; keep one
  // stable definition/fields reference across polls so child effects (e.g. the
  // grant matrix) do not reset local editing state every sync.
  const definitionRef = useRef<Definition | null>(null);
  const definitionVersionRef = useRef<string | null>(null);

  const applySnapshot = useCallback((s: CollabSnapshot) => {
    let definition = s.definition;
    if (definitionRef.current && definitionVersionRef.current === s.versionId) {
      definition = definitionRef.current;
    } else {
      definitionRef.current = s.definition;
      definitionVersionRef.current = s.versionId;
    }
    setSnap({ ...s, definition });
    setValues((prev) => mergeProjectionValues(prev, s.projection.answers, dirtyRef.current));
  }, []);

  const refreshEvents = useCallback(async () => {
    try {
      const r = await api.collab.events(draftId, lastEventSeqRef.current, 200);
      if (r.events.length) {
        lastEventSeqRef.current = r.nextSeq;
        setEvents((prev) => {
          const known = new Set(prev.map((e) => e.seq));
          return [...prev, ...r.events.filter((e) => !known.has(e.seq))].slice(-200);
        });
      }
    } catch {
      /* events are best-effort alongside the snapshot */
    }
  }, [draftId]);

  const refresh = useCallback(async (silent = false) => {
    if (!silent) setSyncing(true);
    try {
      const s = await api.collab.snapshot(draftId);
      setAccessRevoked(false);
      setFatal(null);
      applySnapshot(s);
      setLastSyncAt(new Date().toLocaleTimeString());
      await refreshEvents();
    } catch (e) {
      const ae = e as ApiError;
      if (ae.status === 403) {
        setAccessRevoked(true);
        setFatal(ae.message || "协作权限已被撤回");
      } else if (ae.status === 404) {
        setFatal("协作草稿不存在");
      } else if (!silent) {
        setFatal(ae.message || "加载协作草稿失败");
      }
    } finally {
      setSyncing(false);
      setLoading(false);
    }
  }, [draftId, applySnapshot, refreshEvents]);

  // Initial load + polling + reconnect hooks.
  useEffect(() => {
    let alive = true;
    (async () => {
      setLoading(true);
      await refresh();
      if (!alive) return;
    })();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh(true);
    }, POLL_MS);
    const onOnline = () => void refresh();
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh(true);
    };
    window.addEventListener("online", onOnline);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive = false;
      window.clearInterval(timer);
      window.removeEventListener("online", onOnline);
      document.removeEventListener("visibilitychange", onVisible);
      Object.values(timersRef.current).forEach((t) => window.clearTimeout(t));
    };
  }, [refresh]);

  const setFieldStatusSafe = useCallback((fid: string, st: FieldSendState) => {
    setFieldStatus((prev) => ({ ...prev, [fid]: st }));
  }, []);

  /** Send one field change through the serialized command protocol. */
  const sendField = useCallback(
    async (fid: string, value: unknown, opts?: { rebased?: boolean; baseRevision?: number }) => {
      const current = snapRef.current;
      if (!current) return;
      // Client-side permission gate: never replay a field the latest projection
      // no longer lets this user edit (permission mid-way revocation).
      const state = current.fieldStates?.[fid];
      if (!state?.editable && !opts?.rebased) {
        setFieldStatusSafe(fid, { state: "forbidden", message: "你当前没有该字段的编辑权（可能已被所有者撤回）" });
        return;
      }
      const base = opts?.baseRevision ?? current.revision;
      const requestNo2 = makeRequestNo("CMD");
      setFieldStatusSafe(fid, { state: "sending", requestNo: requestNo2 });
      try {
        const res = await api.collab.command(
          draftId,
          { requestNo: requestNo2, baseRevision: base, seenRevision: current.revision, changes: { [fid]: value } },
        );
        dirtyRef.current.delete(fid);
        applySnapshot(res.snapshot);
        await refreshEvents();
        setFieldStatusSafe(fid, {
          state: "ok",
          revision: res.revision,
          note: res.replay ? "请求重放" : undefined,
        });
        // Surface derived evictions caused by this command (e.g. switching device off).
        if (res.evicted.length) {
          const ev = res.evicted.find((e) => e.fieldId === fid) ?? res.evicted[0];
          setFieldStatusSafe(ev.fieldId, {
            state: "rejected",
            kind: "evicted",
            message: `该字段因上游变化被派生清退：${ev.reason.text}`,
          });
        }
      } catch (e) {
        const c = classifyError(e);
        if (c.kind === "revision_conflict" && !opts?.rebased) {
          // Serializer fencing: fetch the current granted projection, re-check
          // the field eligibility, then rebase and retry as a NEW command.
          setFieldStatusSafe(fid, { state: "retry", revision: c.detail?.currentRevision ?? base });
          const fresh = await api.collab.snapshot(draftId);
          applySnapshot(fresh);
          const fs = fresh.fieldStates?.[fid];
          if (!fs?.editable) {
            setFieldStatusSafe(fid, {
              state: "forbidden",
              message: fs?.visible === false
                ? `最新投影中该字段已隐藏：${fs.reason?.text ?? "上游条件变化"}`
                : "最新投影中你已无该字段编辑权，待发命令已丢弃，不会重放",
            });
            dirtyRef.current.delete(fid);
            return;
          }
          await sendField(fid, value, { rebased: true, baseRevision: fresh.revision });
          return;
        }
        if (c.kind === "field_hidden") {
          setFieldStatusSafe(fid, { state: "rejected", kind: c.kind, message: hiddenRejectionText(c.detail, fid) });
          await refresh(true);
        } else if (c.kind === "forbidden") {
          setAccessRevoked(true);
          setFieldStatusSafe(fid, { state: "forbidden", message: c.message });
          await refresh(true);
        } else if (c.kind === "type") {
          const errs = c.detail?.errors as { fieldId: string; message: string }[] | undefined;
          const msg = errs?.find((x) => x.fieldId === fid)?.message ?? c.message;
          setFieldStatusSafe(fid, { state: "rejected", kind: "type", message: msg });
        } else if (c.kind === "closed") {
          setFieldStatusSafe(fid, { state: "rejected", kind: "closed", message: c.message });
          await refresh(true);
        } else {
          setFieldStatusSafe(fid, { state: "error", message: c.message });
        }
      }
    },
    [draftId, applySnapshot, refreshEvents, setFieldStatusSafe],
  );

  /** Local edit entry: update input immediately; debounce text/decimal, commit discrete types at once. */
  const editField = useCallback(
    (fid: string, value: unknown, type: string) => {
      dirtyRef.current.add(fid);
      setValues((prev) => ({ ...prev, [fid]: value }));
      if (timersRef.current[fid]) window.clearTimeout(timersRef.current[fid]);
      if (type === "text" || type === "decimal") {
        timersRef.current[fid] = window.setTimeout(() => {
          void sendField(fid, value);
        }, 650);
      } else {
        void sendField(fid, value);
      }
    },
    [sendField],
  );

  const retryField = useCallback(
    (fid: string) => {
      const v = values[fid] ?? null;
      dirtyRef.current.add(fid);
      void sendField(fid, v);
    },
    [values, sendField],
  );

  const dismissFieldStatus = useCallback((fid: string) => {
    setFieldStatus((prev) => {
      if (!prev[fid] || prev[fid].state === "sending") return prev;
      const next = { ...prev };
      delete next[fid];
      return next;
    });
  }, []);

  const submitDraft = useCallback(async () => {
    const current = snapRef.current;
    if (!current) return;
    setSubmit((s) => ({ ...s, submitting: true, error: null, reviewRequired: null, errors: null }));
    try {
      const res = await api.collab.submit(draftId, { requestNo: requestNo, expectedRevision: current.revision });
      setSubmit({ submitting: false, result: res, reviewRequired: null, errors: null, error: null });
      setRequestNo(makeRequestNo("SUB"));
      await refresh();
    } catch (e) {
      const c = classifyError(e);
      if (c.kind === "review_required") {
        const fresh = c.detail?.snapshot as CollabSnapshot | undefined;
        if (fresh) applySnapshot(fresh);
        setSubmit((s) => ({
          ...s,
          submitting: false,
          reviewRequired: { currentRevision: c.detail?.currentRevision ?? current.revision, message: c.message },
          error: null,
        }));
      } else if (c.kind === "validation") {
        setSubmit((s) => ({ ...s, submitting: false, errors: c.detail?.errors ?? [], error: null }));
      } else {
        setSubmit((s) => ({ ...s, submitting: false, error: c.message }));
      }
    }
  }, [draftId, requestNo, refresh, applySnapshot]);

  /**
   * Owner re-submits after a revision review. The stale attempt never created a
   * submission row, so the same request number is still idempotent-safe; the
   * revision used comes from snapRef which the 409 handler already refreshed
   * with the server's current snapshot.
   */
  const resubmitAfterReview = useCallback(async () => {
    await submitDraft();
  }, [submitDraft]);

  const reloadGrants = useCallback(() => refresh(), [refresh]);

  const accessibleFields = useMemo(() => {
    if (!snap) return [];
    return snap.definition.fields
      .filter((f) => f.id in snap.fieldStates)
      .sort((a, b) => a.position - b.position);
  }, [snap]);

  return {
    snap, events, loading, fatal, accessRevoked, syncing, lastSyncAt,
    values, fieldStatus, editField, retryField, dismissFieldStatus,
    refresh, reloadGrants, submit, submitDraft, resubmitAfterReview,
    requestNo, setRequestNo, accessibleFields,
  };
}
