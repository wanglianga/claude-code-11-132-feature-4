import { useCallback, useEffect, useState } from "react";
import type { Draft, Evaluation } from "../types";
import { evaluate, type Definition } from "../engine";
import { api } from "../api";

const STASH_PREFIX = "cf.stash.";

function loadStash(draftId: string): Record<string, unknown> {
  try {
    return JSON.parse(localStorage.getItem(STASH_PREFIX + draftId) ?? "{}");
  } catch {
    return {};
  }
}

export function useFillSession(draftId: string, definition: Definition) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [answers, setAnswers] = useState<Record<string, unknown>>({});
  const [stash, setStash] = useState<Record<string, unknown>>({});
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [lastSavedAt, setLastSavedAt] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const d = await api.draft(draftId);
    setDraft(d);
    setAnswers(d.answers ?? {});
    setRevision(d.revision);
    const ls = loadStash(d.id);
    setStash(Object.keys(ls).length ? ls : d.stash ?? {});
  }, [draftId]);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        setLoading(true);
        const d = await api.draft(draftId);
        if (!alive) return;
        setDraft(d);
        setAnswers(d.answers ?? {});
        setRevision(d.revision);
        const ls = loadStash(d.id);
        setStash(Object.keys(ls).length ? ls : d.stash ?? {});
      } catch (e) {
        if (alive) setError(e instanceof Error ? e.message : "加载草稿失败");
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [draftId]);

  // Local evaluation is instant; includes hidden-set detection for stash.
  const local: Evaluation = evaluate(definition, answers, null);

  // Whenever a previously-visible field becomes hidden, stash its last input locally.
  useEffect(() => {
    if (!draft) return;
    const prev = loadStash(draft.id);
    let changed = false;
    const next = { ...prev };
    for (const [fid, val] of Object.entries(answers)) {
      if (val === null || val === undefined) continue;
      if (!local.visible.includes(fid) && definition.fields.some((f) => f.id === fid)) {
        if (JSON.stringify(next[fid]) !== JSON.stringify(val)) {
          next[fid] = val;
          changed = true;
        }
      }
    }
    if (changed) {
      localStorage.setItem(STASH_PREFIX + draft.id, JSON.stringify(next));
      setStash(next);
    }
  }, [answers, local.visible, draft, definition.fields]);

  const setAnswer = useCallback(
    (fid: string, val: unknown) => {
      setAnswers((prev) => {
        const next = { ...prev };
        if (val === null || val === undefined) delete next[fid];
        else next[fid] = val;
        return next;
      });
    },
    [],
  );

  const restoreStashed = useCallback(
    (fid: string) => {
      if (fid in stash) {
        setAnswer(fid, stash[fid]);
        const next = { ...stash };
        delete next[fid];
        setStash(next);
        if (draft) localStorage.setItem(STASH_PREFIX + draft.id, JSON.stringify(next));
      }
    },
    [stash, draft, setAnswer],
  );

  const save = useCallback(async (): Promise<Draft | null> => {
    if (!draft) return null;
    setSaving(true);
    setConflict(null);
    try {
      const d = await api.saveDraft(draft.id, { expectedRevision: revision, answers, stash });
      setDraft(d);
      setRevision(d.revision);
      setLastSavedAt(new Date().toLocaleTimeString());
      return d;
    } catch (e: unknown) {
      const err = e as { status?: number; message?: string; detail?: { code?: string; currentRevision?: number } };
      if (err.status === 409) {
        setConflict(err.message ?? "并发保存冲突");
        if (err.detail?.currentRevision != null) setRevision(err.detail.currentRevision);
      } else {
        setError(err.message ?? "保存失败");
      }
      throw e;
    } finally {
      setSaving(false);
    }
  }, [draft, revision, answers, stash]);

  const reload = useCallback(async () => {
    setConflict(null);
    await refresh();
  }, [refresh]);

  return {
    draft, answers, stash, revision, loading, error, conflict, saving, lastSavedAt,
    local, setAnswer, restoreStashed, save, reload, setError, setAnswers,
  };
}

export function clearStash(draftId: string) {
  localStorage.removeItem(STASH_PREFIX + draftId);
}

export function makeRequestNo() {
  return `REQ-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function useVersion(defVersionId: string) {
  const [version, setVersion] = useState<import("../types").VersionDetail | null>(null);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let alive = true;
    api
      .version(defVersionId)
      .then((v) => alive && setVersion(v))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [defVersionId]);
  return { version, loading };
}
