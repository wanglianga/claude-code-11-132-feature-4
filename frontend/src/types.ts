export type FieldType = "text" | "boolean" | "single_select" | "decimal";

export interface FieldOption {
  value: string;
  label: string;
}

export type CondExpr =
  | { kind: "and"; items: CondExpr[] }
  | { kind: "or"; items: CondExpr[] }
  | { kind: "not"; item: CondExpr }
  | { kind: "isEmpty"; fieldId: string }
  | { kind: "equals"; fieldId: string; operand: unknown }
  | { kind: "num"; fieldId: string; op: "lt" | "le" | "gt" | "ge"; operand: unknown };

export interface FieldDef {
  id: string;
  label: string;
  position: number;
  type: FieldType;
  required: boolean;
  condition: CondExpr | null;
  options?: FieldOption[];
  scale?: number;
}

export interface Definition {
  schemaVersion: 1;
  fields: FieldDef[];
}

export interface ValidationError {
  code: string;
  message: string;
  fieldId?: string;
  refId?: string;
  cycle?: string[];
}

export interface FormSummary {
  id: string;
  name: string;
  description: string;
  revision: number;
  status: string;
  updated_at: string;
  updated_by: string;
  versionCount: number;
  latestVersionRevision: number | null;
}

export interface VersionSummary {
  id: string;
  revision: number;
  created_at: string;
  definition_hash: string;
  published_engine?: string;
}

export interface FormDetail extends FormSummary {
  definition: Definition | null;
  validationErrors: ValidationError[];
  graph: { deps: Record<string, string[]>; order: string[] };
  versions: VersionSummary[];
}

export interface VersionDetail {
  id: string;
  formId: string;
  revision: number;
  definition: Definition;
  definition_hash: string;
  created_at: string;
  graph: { deps: Record<string, string[]>; order: string[] };
  planStatus: string;
  evalMode: "compiled" | "interpreted";
}

export interface Evaluation {
  visible: string[];
  effective: Record<string, string | boolean | null>;
  errors: { fieldId: string; code: string; message: string }[];
  ignoredHidden: string[];
  ignoredUnknown: string[];
}

export interface Draft {
  id: string;
  formId: string;
  versionId: string;
  versionRevision: number;
  answers: Record<string, unknown>;
  stash: Record<string, unknown>;
  revision: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  evaluation?: Evaluation;
}

export interface SubmissionSummary {
  id: string;
  formId: string;
  form_name: string;
  versionId: string;
  version_revision: number;
  request_no: string;
  engine_used: string;
  created_by: string;
  createdAt: string;
  effective: Record<string, string | boolean | null>;
}

export interface Account {
  username: string;
  displayName: string;
  role: string;
  password: string;
}

// ---------------------------------------------------------------- collab

export type CollabAccessKind = "owner" | "granted" | "reviewer" | "none";

export interface CollabReasonUpstream {
  fieldId: string;
  label: string;
  value?: unknown;
  valueText: string;
  visible: boolean;
}

export interface CollabHiddenReason {
  text: string;
  upstream: CollabReasonUpstream[];
}

export interface CollabFieldState {
  visible: boolean;
  editable: boolean;
  reason?: CollabHiddenReason;
}

export interface CollabMyAccess {
  username: string;
  kind: CollabAccessKind;
  /** null means "all fields" (owner / reviewer view). */
  editFields: string[] | null;
  viewFields: string[] | null;
}

export interface CollabSnapshot {
  id: string;
  formId: string;
  versionId: string;
  versionRevision: number;
  owner: string;
  revision: number;
  status: "open" | "submitted" | string;
  submissionId: string | null;
  createdAt: string;
  updatedAt: string;
  definition: Definition;
  visible: string[];
  projection: { answers: Record<string, string | boolean | null> };
  fieldStates: Record<string, CollabFieldState>;
  myAccess: CollabMyAccess;
}

export interface CollabEviction {
  fieldId: string;
  reason: CollabHiddenReason;
}

export interface CollabDeltaItem {
  fieldId: string;
  kind: "set" | "cleared" | "evicted" | string;
  from: unknown;
  to: unknown;
}

export interface CollabCommandBody {
  requestNo: string;
  baseRevision: number;
  seenRevision: number;
  changes: Record<string, unknown>;
}

export interface CollabCommandResult {
  requestNo: string;
  replay: boolean;
  status: "accepted";
  revision: number;
  baseRevision: number;
  applied: Record<string, unknown>;
  evicted: CollabEviction[];
  delta: CollabDeltaItem[];
  snapshot: CollabSnapshot;
}

export interface CollabEvent {
  seq: number;
  revision: number | null;
  actor: string;
  actorName: string;
  type: "create" | "command_accepted" | "command_rejected" | "evict" | "grant_change" | "submit" | "submit_rejected" | string;
  fieldIds: string[];
  detail: Record<string, any>;
  createdAt: string;
}

export interface CollabGrant {
  username: string;
  displayName: string;
  role: string;
  editFields: string[];
  viewFields: string[];
  updatedAt: string;
}

export interface CollabDraftSummary {
  id: string;
  formId: string;
  formName: string;
  versionId: string;
  owner: string;
  revision: number;
  status: string;
  submissionId: string | null;
  createdAt: string;
  updatedAt: string;
  myAccess: CollabMyAccess;
}

export interface CollabSubmitResult {
  submissionId: string;
  idempotentReplay: boolean;
  revision: number;
  effective: Record<string, string | boolean | null>;
  versionId: string;
  versionRevision: number;
  engineUsed?: string;
  ignoredHidden?: string[];
}
