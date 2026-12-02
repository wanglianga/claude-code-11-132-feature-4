/**
 * Pure helpers for the collaborative command protocol (no React / fetch).
 *
 * Protocol recap (server is authoritative):
 * - each command carries requestNo (idempotency), baseRevision (the draft
 *   revision the client acted on), seenRevision and the directly changed fields;
 * - 409 revision_conflict  -> re-fetch the projected snapshot, rebase and retry
 *    as a NEW command (new requestNo);
 * - 409 field_hidden_update_rejected -> do NOT retry blindly; show the upstream
 *    explanation;
 * - 403 collab_forbidden / collab_access_denied -> permission was revoked;
 *    drop queued/pending commands for those fields and never replay them;
 * - duplicate requestNo with the same body replays the stored outcome.
 */
import type { ApiError } from "../api";
import type { CollabSnapshot } from "../types";

export function makeRequestNo(prefix = "CMD"): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export type CommandErrorKind =
  | "revision_conflict"
  | "field_hidden"
  | "forbidden"
  | "type"
  | "closed"
  | "review_required"
  | "validation"
  | "request_conflict"
  | "network"
  | "unknown";

export function classifyError(e: unknown): { kind: CommandErrorKind; code?: string; message: string; detail: any } {
  const err = e as ApiError;
  const detail = err?.detail;
  const code: string | undefined =
    (typeof detail === "object" && detail && "code" in detail && typeof (detail as any).code === "string"
      ? (detail as any).code
      : undefined) ?? undefined;
  const message = err?.message ?? (e instanceof Error ? e.message : "请求失败");
  switch (code) {
    case "revision_conflict":
      return { kind: "revision_conflict", code, message, detail };
    case "field_hidden_update_rejected":
      return { kind: "field_hidden", code, message, detail };
    case "collab_forbidden":
    case "collab_access_denied":
      return { kind: "forbidden", code, message, detail };
    case "collab_field_type":
    case "unknown_field":
    case "text_type":
    case "bool_type":
    case "select_value":
    case "decimal_precision":
    case "decimal_float":
      return { kind: "type", code, message, detail };
    case "draft_closed":
      return { kind: "closed", code, message, detail };
    case "collab_review_required":
      return { kind: "review_required", code, message, detail };
    case "validation_failed":
      return { kind: "validation", code, message, detail };
    case "request_conflict":
      return { kind: "request_conflict", code, message, detail };
    default:
      if (err?.status === 0 || !(err as any)?.status) return { kind: "network", code, message, detail };
      return { kind: "unknown", code, message, detail };
  }
}

/** Fields the current user may still edit in the latest projection. */
export function editableFields(snap: CollabSnapshot | null): Set<string> {
  const out = new Set<string>();
  if (!snap) return out;
  for (const [fid, st] of Object.entries(snap.fieldStates ?? {})) {
    if (st.editable) out.add(fid);
  }
  return out;
}

/**
 * Merge a server projection into local editing state.
 * `dirty` holds field ids the user is currently typing in; those keep their
 * local value until their command is acknowledged. Everything else adopts the
 * server value (which is the only value the server has authorized).
 */
export function mergeProjectionValues(
  local: Record<string, unknown>,
  serverAnswers: Record<string, unknown>,
  dirty: ReadonlySet<string>,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...local };
  for (const [fid, val] of Object.entries(serverAnswers)) {
    if (!dirty.has(fid)) next[fid] = val;
  }
  // Fields the server no longer projects (revoked / evicted) and are not dirty
  // are dropped from the local view so stale values never linger.
  for (const fid of Object.keys(next)) {
    if (!dirty.has(fid) && !(fid in serverAnswers)) delete next[fid];
  }
  return next;
}

/** Extract the human-readable upstream explanation for a hidden-write rejection. */
export function hiddenRejectionText(detail: any, fieldId?: string): string {
  const fields: any[] = detail?.fields ?? [];
  const hit = fieldId ? fields.find((f) => f.fieldId === fieldId) : fields[0];
  return hit?.reason?.text ?? detail?.message ?? "字段当前隐藏，更新被拒绝";
}

/** Label for an audit event type in Chinese. */
export function eventLabel(type: string): string {
  switch (type) {
    case "create":
      return "建立协作草稿";
    case "command_accepted":
      return "命令接受";
    case "command_rejected":
      return "命令拒绝";
    case "evict":
      return "派生隐藏清退";
    case "grant_change":
      return "权限变更";
    case "submit":
      return "所有者正式提交";
    case "submit_rejected":
      return "提交退回复核";
    default:
      return type;
  }
}

export function eventTone(type: string): "ok" | "err" | "warn" | "info" | "accent" {
  switch (type) {
    case "command_accepted":
    case "submit":
    case "create":
      return "ok";
    case "command_rejected":
    case "submit_rejected":
      return "err";
    case "evict":
    case "grant_change":
      return "warn";
    default:
      return "info";
  }
}
