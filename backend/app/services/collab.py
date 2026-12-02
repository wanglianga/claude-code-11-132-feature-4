"""Multi-user joint filling service.

Concurrency model (the "draft serializer" path from the task spec):

* Every command for a draft takes a per-draft Postgres transaction-scoped
  advisory lock plus a ``SELECT ... FOR UPDATE`` row lock, so all collaborator
  commands are processed one at a time against the latest committed state.
* Inside the lock the server, in order: idempotency lookup -> field-set
  permission -> draft open state -> revision fence -> field type validation ->
  editability against the CURRENT upstream answers (a hidden target field is
  rejected) -> condition propagation over the merged candidate answers ->
  derived hidden-value eviction -> atomic state/event/command commit.
* The authoritative shared ``answers`` map only ever contains values of fields
  that are visible after the last committed command. A command that flips an
  upstream switch hides downstream fields and their values are evicted from the
  shared map (``evict`` audit events); hidden-field writes are always rejected,
  never auto-revived.
* Every response is a projection scoped to the caller's granted field sets;
  values of fields outside the caller's view set never leave the server.
"""
from __future__ import annotations

import hashlib
import json
import uuid
from typing import Any

from fastapi import HTTPException

from .. import auth
from ..core import engine as eng
from ..core.decimal_util import canonical_value, format_minor
from ..core.seed import COLLAB_FORM_ID, collab_sample_definition
from ..db import get_pool
from . import forms as forms_svc


# --------------------------------------------------------------------------- helpers


def _one(cur):
    cols = [d[0] for d in cur.description]
    row = cur.fetchone()
    return dict(zip(cols, row)) if row else None


def _rows(cur):
    cols = [d[0] for d in cur.description]
    return [dict(zip(cols, r)) for r in cur.fetchall()]


def _pos_index(definition: dict) -> dict[str, int]:
    return {f["id"]: f.get("position", 0) for f in definition.get("fields") or []}


def _stored_to_input(definition: dict, stored: dict) -> dict:
    """Canonical stored values -> input literals for the engine (decimals)."""
    fields_by_id = {f["id"]: f for f in definition.get("fields") or []}
    out: dict[str, Any] = {}
    for fid, val in (stored or {}).items():
        f = fields_by_id.get(fid)
        if f and f.get("type") == "decimal" and isinstance(val, int) and not isinstance(val, bool):
            out[fid] = format_minor(val, f["scale"])
        else:
            out[fid] = val
    return out


def _fingerprint(base_revision: int, seen_revision: int, changes: dict) -> str:
    raw = json.dumps(
        {"base": base_revision, "seen": seen_revision, "changes": changes},
        sort_keys=True, separators=(",", ":"), ensure_ascii=False, default=str,
    )
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _submit_fingerprint(expected_revision: int) -> str:
    return hashlib.sha256(f"collab-submit:{expected_revision}".encode("utf-8")).hexdigest()


# --------------------------------------------------------------------------- seed


def bootstrap_collab_sample():
    """Idempotently seed the dedicated two-clerk collaboration form (published v1)."""
    definition = collab_sample_definition()
    with get_pool().connection() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT pg_advisory_xact_lock(720132002)")
            cur.execute("SELECT id FROM form_definition WHERE id = %s", (str(COLLAB_FORM_ID),))
            if cur.fetchone():
                cur.execute(
                    "SELECT id FROM form_version WHERE form_id=%s ORDER BY revision LIMIT 1",
                    (str(COLLAB_FORM_ID),),
                )
                existing = cur.fetchone()
                if existing is None:
                    vid = uuid.uuid4()
                    cur.execute(
                        "INSERT INTO form_version "
                        "(id,form_id,revision,definition,definition_hash,published_engine,created_by) "
                        "VALUES (%s,%s,1,%s,%s,'compiled','admin') ON CONFLICT DO NOTHING",
                        (str(vid), str(COLLAB_FORM_ID),
                         json.dumps(definition, ensure_ascii=False), eng.definition_hash(definition)),
                    )
                    conn.commit()
                    forms_svc.build_plan(str(vid))
                else:
                    latest = str(existing[0])
                    conn.commit()
                    with get_pool().connection() as c2:
                        with c2.cursor() as cur2:
                            cur2.execute("SELECT status FROM plan_entry WHERE version_id=%s", (latest,))
                            pr = cur2.fetchone()
                    if not pr or pr[0] != "ready":
                        forms_svc.build_plan(latest)
                return
            cur.execute(
                "INSERT INTO form_definition (id,name,description,definition,revision,status,updated_by) "
                "VALUES (%s,%s,%s,%s,1,'published','admin')",
                (
                    str(COLLAB_FORM_ID),
                    "双人协办登记表（协作演示样例）",
                    "两位经办人按字段集合分权共同填写：独立说明、同改金额、设备选项与设备编号的显隐碰撞、权限中途撤回。仅标量字段。",
                    json.dumps(definition, ensure_ascii=False),
                ),
            )
            vid = uuid.uuid4()
            cur.execute(
                "INSERT INTO form_version "
                "(id,form_id,revision,definition,definition_hash,published_engine,created_by) "
                "VALUES (%s,%s,%s,%s,%s,'compiled','admin')",
                (
                    str(vid), str(COLLAB_FORM_ID), 1,
                    json.dumps(definition, ensure_ascii=False), eng.definition_hash(definition),
                ),
            )
        conn.commit()
    forms_svc.build_plan(str(vid))


# --------------------------------------------------------------------------- access


def access_for(cur, draft: dict, username: str, role: str) -> dict:
    """Field-set access of a user over a collab draft.

    kind: owner (all fields, grant + submit), reviewer (all read-only),
    granted (explicit edit/view sets), none (no access).
    """
    if username == draft["owner"]:
        return {"kind": "owner", "edit": None, "view": None, "can_grant": True, "can_submit": True}
    if role == "reviewer":
        return {"kind": "reviewer", "edit": set(), "view": None, "can_grant": False, "can_submit": False}
    cur.execute(
        "SELECT edit_fields, view_fields FROM collab_grant WHERE draft_id=%s AND username=%s",
        (str(draft["id"]), username),
    )
    row = _one(cur)
    if not row:
        return {"kind": "none", "edit": set(), "view": set(), "can_grant": False, "can_submit": False}
    edit = set(row["edit_fields"] or [])
    view = set(row["view_fields"] or []) | edit
    return {"kind": "granted", "edit": edit, "view": view, "can_grant": False, "can_submit": False}


def _accessible_view_ids(access: dict, field_ids: list[str]) -> list[str] | None:
    """None means 'all fields' (owner/reviewer); otherwise the granted view set."""
    if access["view"] is None:
        return list(field_ids)
    return [fid for fid in field_ids if fid in access["view"]]


# --------------------------------------------------------------------------- visibility explanation


def _condition_refs(cond: dict | None, out: list[str]):
    if not cond:
        return
    kind = cond.get("kind")
    if kind in ("and", "or"):
        for it in cond.get("items") or []:
            _condition_refs(it, out)
    elif kind == "not":
        _condition_refs(cond.get("item"), out)
    elif cond.get("fieldId"):
        out.append(cond["fieldId"])


def _literal_desc(f: dict | None, value: Any) -> str:
    if f is None:
        return str(value)
    if value is None:
        return "空（未填写或已隐藏）"
    if f.get("type") == "boolean":
        return "是" if value is True else "否"
    if f.get("type") == "decimal" and isinstance(value, int) and not isinstance(value, bool):
        return format_minor(value, f.get("scale", 0))
    if f.get("type") == "single_select":
        for o in f.get("options") or []:
            if o.get("value") == value:
                return o.get("label", str(value))
    return str(value)


def _leaf_explanation(cond: dict, eff: dict, fields_by_id: dict) -> str | None:
    """Explain a false leaf condition against canonical effective values."""
    kind = cond["kind"]
    fid = cond.get("fieldId")
    f = fields_by_id.get(fid)
    label = f.get("label", fid) if f else fid
    v = eff.get(fid)
    if kind == "isEmpty":
        if v is not None:
            return f"「{label}」当前为 {_literal_desc(f, v)}，不满足“为空”"
        return None
    if kind == "equals":
        operand = eng._operand_canon(f, cond["operand"]) if f else cond["operand"]
        if v is None:
            return f"「{label}」当前为空，条件要求等于「{_literal_desc(f, operand)}」"
        if v != operand:
            return f"「{label}」当前为 {_literal_desc(f, v)}，不等于「{_literal_desc(f, operand)}」"
        return None
    if kind == "num":
        from ..core.decimal_util import parse_decimal_to_minor

        operand = parse_decimal_to_minor(cond["operand"], f["scale"]) if f else cond["operand"]
        op_text = {"lt": "小于", "le": "小于等于", "gt": "大于", "ge": "大于等于"}[cond["op"]]
        if v is None:
            return f"「{label}」当前为空，条件要求{op_text} {_literal_desc(f, operand)}"
        ok = {"lt": v < operand, "le": v <= operand, "gt": v > operand, "ge": v >= operand}[cond["op"]]
        if not ok:
            return f"「{label}」当前为 {_literal_desc(f, v)}，不满足{op_text} {_literal_desc(f, operand)}"
        return None
    return None


def explain_hidden(definition: dict, fid: str, eff: dict) -> dict:
    """Return a human-readable reason + upstream facts for a hidden field."""
    fields_by_id = {f["id"]: f for f in definition.get("fields") or []}
    f = fields_by_id.get(fid)
    cond = f.get("condition") if f else None
    refs: list[str] = []
    _condition_refs(cond, refs)
    seen = []
    for r in refs:
        if r not in seen:
            seen.append(r)
    upstream = []
    for rfid in seen:
        rf = fields_by_id.get(rfid)
        if not rf:
            continue
        upstream.append(
            {
                "fieldId": rfid,
                "label": rf["label"],
                "value": eff.get(rfid),
                "valueText": _literal_desc(rf, eff.get(rfid)),
                "visible": rfid in eff,
            }
        )
    text = f"字段「{f['label'] if f else fid}」的显示条件当前不成立，因此处于隐藏状态"
    if cond is not None:
        # Walk to the first failing clause for a concrete explanation.
        def walk(c: dict) -> str | None:
            k = c.get("kind")
            if k in ("and", "or"):
                parts = [walk(it) for it in c.get("items") or []]
                parts = [p for p in parts if p]
                if k == "and":
                    return parts[0] if parts else None
                return "；".join(parts) if parts else None
            if k == "not":
                inner = eng.eval_condition_interpreted(c.get("item"), eff, fields_by_id)
                if inner:
                    return "被取反的条件当前成立（“并非”条件不满足）"
                return None
            return _leaf_explanation(c, eff, fields_by_id)

        why = walk(cond)
        if why:
            text = f"{text}：{why}。隐藏字段的更新会被拒绝，且系统不会自动复活其上游条件"
    return {"text": text, "upstream": upstream}


# --------------------------------------------------------------------------- snapshot / projection


def build_snapshot(draft: dict, version: dict, access: dict, username: str) -> dict:
    definition = version["definition"]
    fields = definition.get("fields") or []
    field_ids = [f["id"] for f in fields]
    plan = forms_svc.get_plan(str(version["id"]))
    answers_input = _stored_to_input(definition, draft.get("answers") or {})
    result = eng.evaluate(definition, answers_input, plan=plan)
    presented = eng.present_result(definition, result)
    visible_set = set(result["visible"])

    view_ids = _accessible_view_ids(access, field_ids)
    if access["edit"] is None:
        edit_ids = list(field_ids) if access["kind"] == "owner" else []
    else:
        edit_ids = [fid for fid in field_ids if fid in access["edit"]]
    view_set = set(view_ids)

    projection_answers: dict[str, Any] = {}
    for fid in view_ids:
        val = presented["effective"].get(fid)
        if val is not None:
            projection_answers[fid] = val

    field_states: dict[str, dict] = {}
    open_draft = draft["status"] == "open"
    for f in fields:
        fid = f["id"]
        if fid not in view_set and fid not in set(edit_ids):
            continue
        vis = fid in visible_set
        editable = bool(open_draft and vis and (access["kind"] == "owner" or fid in edit_ids))
        state: dict[str, Any] = {"visible": vis, "editable": editable}
        if not vis:
            state["reason"] = explain_hidden(definition, fid, result["effective"])
        field_states[fid] = state

    order = _pos_index(definition)
    return {
        "id": str(draft["id"]),
        "formId": str(draft["form_id"]),
        "versionId": str(draft["version_id"]),
        "versionRevision": version["revision"],
        "owner": draft["owner"],
        "revision": draft["revision"],
        "status": draft["status"],
        "submissionId": str(draft["submission_id"]) if draft.get("submission_id") else None,
        "createdAt": str(draft["created_at"]),
        "updatedAt": str(draft["updated_at"]),
        "definition": definition,
        "visible": result["visible"],
        "projection": {"answers": projection_answers},
        "fieldStates": field_states,
        "myAccess": {
            "username": username,
            "kind": access["kind"],
            "editFields": sorted(edit_ids, key=lambda x: (order.get(x, 0), x)),
            "viewFields": sorted(view_ids, key=lambda x: (order.get(x, 0), x)),
        },
    }


def get_snapshot(draft_id: str, user: dict) -> dict:
    did = _uuid_or_404(draft_id)
    with get_pool().connection() as conn:
        with conn.cursor() as cur:
            cur.execute(
                "SELECT id, form_id, version_id, owner, answers, revision, status, submission_id, "
                "created_at, updated_at FROM collab_draft WHERE id=%s",
                (str(did),),
            )
            draft = _one(cur)
            if not draft:
                raise HTTPException(404, {"code": "not_found", "message": "协作草稿不存在"})
            access = access_for(cur, draft, user["username"], user["role"])
            if access["kind"] == "none":
                raise HTTPException(403, {"code": "collab_access_denied", "message": "你不是该协作草稿的所有者或被授权协作者"})
    version = forms_svc.get_version_raw(str(draft["version_id"]))
    return build_snapshot(draft, version, access, user["username"])


def _uuid_or_404(draft_id: str) -> uuid.UUID:
    try:
        return uuid.UUID(draft_id)
    except (ValueError, TypeError):
        raise HTTPException(404, {"code": "not_found", "message": "协作草稿不存在"})


# --------------------------------------------------------------------------- create / list


def create_collab_draft(version_id: str, initial_answers: dict, owner: str) -> dict:
    version = forms_svc.get_version_raw(version_id)
    definition = version["definition"]
    did = uuid.uuid4()
    # Normalize + propagate the initial answers so the shared store starts in
    # the same invariant as after a command (hidden seed values are evicted).
    candidate_input = _stored_to_input(definition, _canonicalize(definition, initial_answers or {}))
    plan = forms_svc.get_plan(version_id)
    result = eng.evaluate(definition, candidate_input, plan=plan)
    new_stored = {fid: result["effective"][fid] for fid in result["visible"]
                  if result["effective"].get(fid) is not None}
    with get_pool().connection() as conn:
        with conn.cursor() as cur:
            cur.execute(
                "INSERT INTO collab_draft (id, form_id, version_id, owner, answers, revision, status) "
                "VALUES (%s,%s,%s,%s,%s,0,'open')",
                (str(did), version["formId"], version["id"], owner,
                 json.dumps(new_stored, ensure_ascii=False, default=str)),
            )
            cur.execute(
                "INSERT INTO collab_event (draft_id, revision, actor, type, field_ids, detail) "
                "VALUES (%s,0,%s,'create',%s,%s)",
                (str(did), owner, json.dumps(list(new_stored.keys())),
                 json.dumps({"versionId": version["id"], "seededFields": list(new_stored.keys())}, ensure_ascii=False)),
            )
        conn.commit()
    draft = _load_row(str(did))
    access = {"kind": "owner", "edit": None, "view": None, "can_grant": True, "can_submit": True}
    return build_snapshot(draft, version, access, owner)


def _canonicalize(definition: dict, answers: dict) -> dict:
    fields_by_id = {f["id"]: f for f in definition.get("fields") or []}
    out: dict[str, Any] = {}
    for fid, raw in (answers or {}).items():
        f = fields_by_id.get(fid)
        if not f:
            continue
        ok, val, _code, _msg = canonical_value(f, raw)
        if ok and val is not None:
            out[fid] = val
    return out


def _load_row(draft_id: str) -> dict:
    with get_pool().connection() as conn:
        with conn.cursor() as cur:
            cur.execute(
                "SELECT id, form_id, version_id, owner, answers, revision, status, submission_id, "
                "created_at, updated_at FROM collab_draft WHERE id=%s",
                (draft_id,),
            )
            row = _one(cur)
    if not row:
        raise HTTPException(404, {"code": "not_found", "message": "协作草稿不存在"})
    return row


def list_collab_drafts(username: str, role: str) -> dict:
    with get_pool().connection() as conn:
        with conn.cursor() as cur:
            if role == "reviewer":
                cur.execute(
                    "SELECT d.*, f.name AS form_name FROM collab_draft d "
                    "JOIN form_definition f ON f.id = d.form_id ORDER BY d.updated_at DESC"
                )
                drafts = _rows(cur)
            else:
                cur.execute(
                    "SELECT d.*, f.name AS form_name FROM collab_draft d "
                    "JOIN form_definition f ON f.id = d.form_id "
                    "WHERE d.owner=%s OR EXISTS (SELECT 1 FROM collab_grant g "
                    "  WHERE g.draft_id=d.id AND g.username=%s) "
                    "ORDER BY d.updated_at DESC",
                    (username, username),
                )
                drafts = _rows(cur)
            cur.execute("SELECT draft_id, username, edit_fields, view_fields FROM collab_grant")
            grants = _rows(cur)
    grants_by_draft: dict[str, list[dict]] = {}
    for g in grants:
        grants_by_draft.setdefault(str(g["draft_id"]), []).append(g)
    out = []
    for d in drafts:
        did = str(d["id"])
        if username == d["owner"]:
            kind = "owner"
            # Owner has implicit access to every field; null sets mean "all".
            edit_fields: list[str] | None = None
            view_fields: list[str] | None = None
        elif role == "reviewer":
            kind = "reviewer"
            edit_fields = []
            view_fields = None
        else:
            mine = next((g for g in grants_by_draft.get(did, []) if g["username"] == username), None)
            if mine:
                kind = "granted"
                edit_fields = sorted(mine["edit_fields"] or [])
                view_fields = sorted(set(mine["view_fields"] or []) | set(mine["edit_fields"] or []))
            else:
                kind = "none"
                edit_fields, view_fields = [], []
        out.append({
            "id": did,
            "formId": str(d["form_id"]),
            "formName": d["form_name"],
            "versionId": str(d["version_id"]),
            "owner": d["owner"],
            "revision": d["revision"],
            "status": d["status"],
            "submissionId": str(d["submission_id"]) if d.get("submission_id") else None,
            "createdAt": str(d["created_at"]),
            "updatedAt": str(d["updated_at"]),
            "myAccess": {"kind": kind, "editFields": edit_fields, "viewFields": view_fields},
        })
    return {"drafts": out}


# --------------------------------------------------------------------------- commands


def _record_rejection(cur, conn, draft_id: str, actor: str, body, fingerprint: str,
                     http_status: int, detail: dict, field_ids: list[str]) -> None:
    """Persist the rejected attempt (idempotent outcome + audit event), then raise."""
    cmd_id = uuid.uuid4()
    cur.execute(
        "INSERT INTO collab_command (id, draft_id, actor, request_no, base_revision, seen_revision, "
        "changes, fingerprint, status, http_status, error_code, outcome) "
        "VALUES (%s,%s,%s,%s,%s,%s,%s,%s,'rejected',%s,%s,%s) "
        "ON CONFLICT (draft_id, actor, request_no) DO NOTHING",
        (
            str(cmd_id), draft_id, actor, body.requestNo, body.baseRevision, body.seenRevision,
            json.dumps(body.changes or {}, ensure_ascii=False, default=str), fingerprint,
            http_status, detail.get("code"),
            json.dumps({"httpStatus": http_status, "detail": detail}, ensure_ascii=False, default=str),
        ),
    )
    cur.execute(
        "INSERT INTO collab_event (draft_id, revision, actor, type, field_ids, detail) "
        "VALUES (%s,NULL,%s,'command_rejected',%s,%s)",
        (
            draft_id, actor, json.dumps(field_ids, ensure_ascii=False),
            json.dumps({"requestNo": body.requestNo, **detail}, ensure_ascii=False, default=str),
        ),
    )
    conn.commit()
    raise HTTPException(http_status, detail)


def post_command(draft_id: str, body, user: dict) -> dict:
    did = _uuid_or_404(draft_id)
    username = user["username"]
    fingerprint = _fingerprint(body.baseRevision, body.seenRevision, body.changes or {})

    with get_pool().connection() as conn:
        with conn.cursor() as cur:
            # Serializer boundary: all commands of one draft queue on this lock.
            cur.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))", (f"collab:{did}",))
            cur.execute(
                "SELECT id, form_id, version_id, owner, answers, revision, status, submission_id, "
                "created_at, updated_at FROM collab_draft WHERE id=%s FOR UPDATE",
                (str(did),),
            )
            draft = _one(cur)
            if not draft:
                raise HTTPException(404, {"code": "not_found", "message": "协作草稿不存在"})

            # Idempotency first: a repeated request returns its stored outcome,
            # whether the original attempt was accepted or rejected.
            cur.execute(
                "SELECT status, http_status, outcome, fingerprint FROM collab_command "
                "WHERE draft_id=%s AND actor=%s AND request_no=%s",
                (str(did), username, body.requestNo),
            )
            prior = _one(cur)
            if prior:
                if prior["fingerprint"] != fingerprint:
                    raise HTTPException(409, {
                        "code": "request_conflict",
                        "message": f"请求号 {body.requestNo} 已用于不同内容的命令",
                    })
                stored = prior["outcome"] or {}
                if prior["status"] == "accepted":
                    resp = dict(stored.get("response") or stored)
                    resp["replay"] = True
                    return resp
                detail = (stored.get("detail") or {})
                detail["replay"] = True
                raise HTTPException(prior["http_status"] or 409, detail)

            access = access_for(cur, draft, username, user["role"])
            changes = body.changes or {}
            changed_ids = list(changes.keys())

            if access["kind"] == "none":
                _record_rejection(cur, conn, str(did), username, body, fingerprint, 403, {
                    "code": "collab_access_denied",
                    "message": "你不是该协作草稿的所有者或被授权协作者，命令未应用",
                }, changed_ids)

            version = forms_svc.get_version_raw(str(draft["version_id"]))
            definition = version["definition"]
            fields_by_id = {f["id"]: f for f in definition.get("fields") or []}
            order = _pos_index(definition)

            # Check 1: every directly changed field must be in the actor's edit set.
            if access["kind"] != "owner":
                denied = [fid for fid in changed_ids if fid not in access["edit"]]
                if denied:
                    _record_rejection(cur, conn, str(did), username, body, fingerprint, 403, {
                        "code": "collab_forbidden",
                        "message": "你没有下列字段的编辑权；权限可能已被草稿所有者中途撤回，命令未应用且不会排队重放",
                        "deniedFields": sorted(denied, key=lambda x: (order.get(x, 0), x)),
                        "myEditFields": sorted(access["edit"], key=lambda x: (order.get(x, 0), x)),
                    }, denied)

            # Check 2: draft still open.
            if draft["status"] != "open":
                _record_rejection(cur, conn, str(did), username, body, fingerprint, 409, {
                    "code": "draft_closed",
                    "message": f"草稿已于修订 r{draft['revision']} 正式提交（{draft['submission_id']}），不能再修改",
                    "submissionId": str(draft["submission_id"]) if draft.get("submission_id") else None,
                }, changed_ids)

            # Check 3: revision fence against the serialized latest revision.
            if body.baseRevision != draft["revision"]:
                _record_rejection(cur, conn, str(did), username, body, fingerprint, 409, {
                    "code": "revision_conflict",
                    "message": f"你所见为 r{body.baseRevision}，草稿当前已是 r{draft['revision']}（其他协作者先提交）；请获取最新获准投影后按最新修订重试",
                    "baseRevision": body.baseRevision,
                    "currentRevision": draft["revision"],
                }, changed_ids)

            # Check 4: field identity + type validation (server is authoritative).
            unknown = [fid for fid in changed_ids if fid not in fields_by_id]
            if unknown:
                _record_rejection(cur, conn, str(did), username, body, fingerprint, 422, {
                    "code": "unknown_field",
                    "message": "命令包含登记表中不存在的字段",
                    "unknownFields": unknown,
                }, unknown)

            canon_changes: dict[str, Any] = {}
            type_errors: list[dict] = []
            for fid, raw in changes.items():
                ok, val, code, msg = canonical_value(fields_by_id[fid], raw)
                if ok:
                    canon_changes[fid] = val
                else:
                    type_errors.append({"fieldId": fid, "code": code, "message": msg})
            if type_errors:
                _record_rejection(cur, conn, str(did), username, body, fingerprint, 422, {
                    "code": "collab_field_type",
                    "message": "命令中的字段值未通过服务端类型/精度校验",
                    "errors": type_errors,
                }, [e["fieldId"] for e in type_errors])

            # Check 5: editability under the CURRENT upstream answers. A field that
            # is hidden right now cannot be written; explain the upstream change.
            stored = draft.get("answers") or {}
            plan = forms_svc.get_plan(str(version["id"]))
            current_result = eng.evaluate(definition, _stored_to_input(definition, stored), plan=plan)
            current_visible = set(current_result["visible"])
            hidden_attempts = [fid for fid in changed_ids if fid not in current_visible]
            if hidden_attempts:
                reasons = [explain_hidden(definition, fid, current_result["effective"]) for fid in hidden_attempts]
                _record_rejection(cur, conn, str(did), username, body, fingerprint, 409, {
                    "code": "field_hidden_update_rejected",
                    "message": "提交时隐藏字段的更新一律拒绝：隐藏值不会被写入共享有效答案，系统也不会自动复活其上游条件。请先恢复上游显示条件后再写。",
                    "fields": [{"fieldId": fid, "reason": r} for fid, r in zip(hidden_attempts, reasons)],
                    "currentRevision": draft["revision"],
                }, hidden_attempts)

            # ---- Apply: merge direct changes, propagate conditions, evict ----
            candidate = dict(stored)
            for fid, canon in canon_changes.items():
                if canon is None:
                    candidate.pop(fid, None)
                else:
                    candidate[fid] = canon
            result = eng.evaluate(definition, _stored_to_input(definition, candidate), plan=plan)
            new_stored = {
                fid: result["effective"][fid]
                for fid in result["visible"]
                if result["effective"].get(fid) is not None
            }
            evicted = sorted(
                [fid for fid in stored.keys() if fid not in new_stored],
                key=lambda x: (order.get(x, 0), x),
            )

            old_present = eng.present_result(definition, current_result)["effective"]
            new_present = eng.present_result(definition, result)["effective"]
            delta: list[dict] = []
            all_touched = sorted(set(stored) | set(new_stored) | set(changed_ids),
                                 key=lambda x: (order.get(x, 0), x))
            for fid in all_touched:
                old_v = old_present.get(fid) if fid in stored else None
                new_v = new_present.get(fid) if fid in new_stored else None
                if json.dumps(old_v, sort_keys=True, default=str) != json.dumps(new_v, sort_keys=True, default=str):
                    kind = "evicted" if fid in stored and fid not in new_stored else (
                        "cleared" if new_v is None else "set")
                    delta.append({"fieldId": fid, "kind": kind, "from": old_v, "to": new_v})

            evict_details = [
                {"fieldId": fid, "reason": explain_hidden(definition, fid, result["effective"])}
                for fid in evicted
            ]

            new_revision = draft["revision"] + 1
            cur.execute(
                "UPDATE collab_draft SET answers=%s, revision=%s, updated_at=now() "
                "WHERE id=%s AND revision=%s",
                (json.dumps(new_stored, ensure_ascii=False, default=str), new_revision,
                 str(did), draft["revision"]),
            )
            if cur.rowcount != 1:
                # The row lock + advisory lock make this unreachable; keep the CAS honest.
                conn.rollback()
                raise HTTPException(409, {"code": "revision_conflict",
                                          "message": "提交时草稿修订已变化，请重试",
                                          "currentRevision": new_revision - 1})

            applied = {fid: new_present.get(fid) for fid in changed_ids}
            cur.execute(
                "INSERT INTO collab_event (draft_id, revision, actor, type, field_ids, detail) "
                "VALUES (%s,%s,%s,'command_accepted',%s,%s)",
                (
                    str(did), new_revision, username,
                    json.dumps(changed_ids, ensure_ascii=False),
                    json.dumps({
                        "requestNo": body.requestNo,
                        "changes": body.changes or {},
                        "applied": applied,
                        "delta": delta,
                    }, ensure_ascii=False, default=str),
                ),
            )
            if evicted:
                cur.execute(
                    "INSERT INTO collab_event (draft_id, revision, actor, type, field_ids, detail) "
                    "VALUES (%s,%s,%s,'evict',%s,%s)",
                    (str(did), new_revision, username,
                     json.dumps(evicted, ensure_ascii=False),
                     json.dumps({"evicted": evict_details, "requestNo": body.requestNo},
                                ensure_ascii=False, default=str)),
                )

            updated_draft = dict(draft)
            updated_draft["answers"] = new_stored
            updated_draft["revision"] = new_revision
            snapshot = build_snapshot(updated_draft, version, access, username)

            response = {
                "requestNo": body.requestNo,
                "replay": False,
                "status": "accepted",
                "revision": new_revision,
                "baseRevision": body.baseRevision,
                "applied": applied,
                "evicted": evict_details,
                "delta": delta,
                "snapshot": snapshot,
            }
            cur.execute(
                "INSERT INTO collab_command (id, draft_id, actor, request_no, base_revision, seen_revision, "
                "changes, fingerprint, status, http_status, error_code, outcome, revision_after) "
                "VALUES (%s,%s,%s,%s,%s,%s,%s,%s,'accepted',200,NULL,%s,%s)",
                (
                    str(uuid.uuid4()), str(did), username, body.requestNo,
                    body.baseRevision, body.seenRevision,
                    json.dumps(body.changes or {}, ensure_ascii=False, default=str), fingerprint,
                    json.dumps({"response": response}, ensure_ascii=False, default=str), new_revision,
                ),
            )
        conn.commit()
    return response


# --------------------------------------------------------------------------- grants


def upsert_grant(draft_id: str, target_username: str, edit_fields: list[str],
                 view_fields: list[str], actor: dict) -> dict:
    did = _uuid_or_404(draft_id)
    if target_username not in auth.ACCOUNTS:
        raise HTTPException(422, {"code": "unknown_account", "message": f"本地账号 {target_username} 不存在"})
    with get_pool().connection() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))", (f"collab:{did}",))
            cur.execute("SELECT id, owner, revision FROM collab_draft WHERE id=%s FOR UPDATE", (str(did),))
            draft = _one(cur)
            if not draft:
                raise HTTPException(404, {"code": "not_found", "message": "协作草稿不存在"})
            if actor["username"] != draft["owner"]:
                raise HTTPException(403, {"code": "owner_only", "message": "只有草稿所有者可以授予/撤回字段权限"})
            if target_username == draft["owner"]:
                raise HTTPException(422, {"code": "owner_implicit", "message": "草稿所有者天然拥有全部字段权限，无需授权"})
            version = forms_svc.get_version_raw(_version_id_of(cur, str(did)))
            field_ids = {f["id"] for f in version["definition"].get("fields") or []}
            raw_edit = list(edit_fields or [])
            raw_view = list(view_fields or [])
            invalid = [f for f in (raw_edit + raw_view) if f not in field_ids]
            if invalid:
                raise HTTPException(422, {"code": "unknown_field", "message": "授权集合包含不存在的字段",
                                          "unknownFields": sorted(set(invalid))})
            edit_fields = [f for f in dict.fromkeys(raw_edit) if f in field_ids]
            view_fields = [f for f in dict.fromkeys(raw_view) if f in field_ids]
            order = _pos_index(version["definition"])
            edit_fields.sort(key=lambda x: (order.get(x, 0), x))
            view_fields.sort(key=lambda x: (order.get(x, 0), x))

            revoked = not edit_fields and not view_fields
            if revoked:
                cur.execute("DELETE FROM collab_grant WHERE draft_id=%s AND username=%s",
                            (str(did), target_username))
                action = "revoke"
            else:
                cur.execute(
                    "INSERT INTO collab_grant (draft_id, username, edit_fields, view_fields) "
                    "VALUES (%s,%s,%s,%s) "
                    "ON CONFLICT (draft_id, username) DO UPDATE SET edit_fields=EXCLUDED.edit_fields, "
                    "view_fields=EXCLUDED.view_fields, updated_at=now()",
                    (str(did), target_username,
                     json.dumps(edit_fields, ensure_ascii=False), json.dumps(view_fields, ensure_ascii=False)),
                )
                action = "upsert"
            new_rev = draft["revision"] + 1
            cur.execute("UPDATE collab_draft SET revision=%s, updated_at=now() WHERE id=%s",
                        (new_rev, str(did)))
            cur.execute(
                "INSERT INTO collab_event (draft_id, revision, actor, type, field_ids, detail) "
                "VALUES (%s,%s,%s,'grant_change',%s,%s)",
                (str(did), new_rev, actor["username"],
                 json.dumps(sorted(set(edit_fields) | set(view_fields)), ensure_ascii=False),
                 json.dumps({"target": target_username, "action": action,
                             "editFields": edit_fields, "viewFields": view_fields},
                            ensure_ascii=False)),
            )
        conn.commit()
    return {"grants": list_grants(draft_id, actor, _skip_auth=True), "revision": new_rev}


def _version_id_of(cur, draft_id: str) -> str:
    cur.execute("SELECT version_id FROM collab_draft WHERE id=%s", (draft_id,))
    row = cur.fetchone()
    return str(row[0])


def list_grants(draft_id: str, user: dict | None = None, _skip_auth: bool = False) -> dict:
    did = _uuid_or_404(draft_id)
    with get_pool().connection() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT owner FROM collab_draft WHERE id=%s", (str(did),))
            row = cur.fetchone()
            if not row:
                raise HTTPException(404, {"code": "not_found", "message": "协作草稿不存在"})
            owner = row[0]
            if not _skip_auth and user is not None and user["username"] != owner:
                raise HTTPException(403, {"code": "owner_only", "message": "只有草稿所有者可以查看完整授权清单"})
            cur.execute(
                "SELECT username, edit_fields, view_fields, updated_at FROM collab_grant "
                "WHERE draft_id=%s ORDER BY username",
                (str(did),),
            )
            rows = _rows(cur)
    grants = []
    for g in rows:
        acct = auth.ACCOUNTS.get(g["username"], {})
        grants.append({
            "username": g["username"],
            "displayName": acct.get("name", g["username"]),
            "role": acct.get("role", ""),
            "editFields": g["edit_fields"] or [],
            "viewFields": g["view_fields"] or [],
            "updatedAt": str(g["updated_at"]),
        })
    return {"owner": owner, "grants": grants}


# --------------------------------------------------------------------------- audit events (projected)


def _redact_detail(detail: dict, view_set: set[str] | None) -> dict:
    """Remove values of fields the caller may not view. Structure/ids stay.

    The audit timeline is shared across collaborators, so every embedded value
    (command changes, applied values, delta from/to, evicted values and the
    upstream facts inside hidden-reason explanations) is projected through the
    caller's field-set view scope. Free-text reason strings that cite a
    non-viewable upstream are replaced with a generic explanation.
    """
    if view_set is None:
        return detail  # owner / reviewer: full audit
    redacted_fields: set[str] = set()

    def scrub(node: Any) -> Any:
        if isinstance(node, dict):
            # A field-fact object: {"fieldId": ..., "value": ..., "valueText": ...}
            fid = node.get("fieldId")
            if isinstance(fid, str) and ("value" in node or "valueText" in node) and fid not in view_set:
                redacted_fields.add(fid)
                out = dict(node)
                if "value" in out:
                    out["value"] = None
                if "valueText" in out:
                    out["valueText"] = "（你无该字段查看权，值已隐去）"
                return out
            # A hidden-reason object whose text cites upstream facts.
            if isinstance(node.get("reason"), dict) and "upstream" in node["reason"]:
                reason = node["reason"]
                bad = [u.get("fieldId") for u in reason.get("upstream") or []
                       if isinstance(u, dict) and u.get("fieldId") not in view_set]
                cleaned_reason = scrub(reason)
                if bad:
                    redacted_fields.update(bad)
                    cleaned_reason = {**cleaned_reason,
                                      "text": "显示条件当前不成立；部分上游字段你无查看权，具体值已隐去"}
                return {**node, "reason": cleaned_reason}
            cleaned = {}
            for k, v in node.items():
                if k in ("changes", "applied") and isinstance(v, dict):
                    cleaned[k] = {
                        fid: (val if fid in view_set else None) for fid, val in v.items()
                    }
                    redacted_fields.update(fid for fid in v if fid not in view_set)
                elif k in ("from", "to") and isinstance(node.get("fieldId"), str):
                    cleaned[k] = v if node["fieldId"] in view_set else None
                    if node["fieldId"] not in view_set:
                        redacted_fields.add(node["fieldId"])
                else:
                    cleaned[k] = scrub(v)
            return cleaned
        if isinstance(node, list):
            return [scrub(x) for x in node]
        return node

    out = scrub(json.loads(json.dumps(detail, default=str)))
    if redacted_fields:
        out["redactedFields"] = sorted(redacted_fields)
    return out


def list_events(draft_id: str, user: dict, after_seq: int = 0, limit: int = 100) -> dict:
    did = _uuid_or_404(draft_id)
    limit = max(1, min(int(limit), 300))
    with get_pool().connection() as conn:
        with conn.cursor() as cur:
            cur.execute(
                "SELECT id, owner FROM collab_draft WHERE id=%s", (str(did),))
            drow = _one(cur)
            if not drow:
                raise HTTPException(404, {"code": "not_found", "message": "协作草稿不存在"})
            access = access_for(cur, drow, user["username"], user["role"])
            if access["kind"] == "none":
                raise HTTPException(403, {"code": "collab_access_denied", "message": "无权查看该协作草稿的记录"})
            cur.execute(
                "SELECT seq, revision, actor, type, field_ids, detail, created_at "
                "FROM collab_event WHERE draft_id=%s AND seq > %s ORDER BY seq ASC LIMIT %s",
                (str(did), after_seq, limit + 1),
            )
            rows = _rows(cur)
    has_more = len(rows) > limit
    rows = rows[:limit]
    view_set = None if access["view"] is None else set(access["view"])
    events = []
    for r in rows:
        acct = auth.ACCOUNTS.get(r["actor"], {})
        events.append({
            "seq": r["seq"],
            "revision": r["revision"],
            "actor": r["actor"],
            "actorName": acct.get("name", r["actor"]),
            "type": r["type"],
            "fieldIds": r["field_ids"] or [],
            "detail": _redact_detail(r["detail"] or {}, view_set),
            "createdAt": str(r["created_at"]),
        })
    next_seq = events[-1]["seq"] if events else after_seq
    return {"events": events, "nextSeq": next_seq, "hasMore": has_more}


# --------------------------------------------------------------------------- owner formal submit


def submit_collab(draft_id: str, request_no: str, expected_revision: int, user: dict) -> dict:
    did = _uuid_or_404(draft_id)
    username = user["username"]
    with get_pool().connection() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))", (f"collab:{did}",))
            cur.execute(
                "SELECT id, form_id, version_id, owner, answers, revision, status, submission_id "
                "FROM collab_draft WHERE id=%s FOR UPDATE",
                (str(did),),
            )
            draft = _one(cur)
            if not draft:
                raise HTTPException(404, {"code": "not_found", "message": "协作草稿不存在"})
            if username != draft["owner"]:
                raise HTTPException(403, {"code": "owner_only", "message": "只有草稿所有者可以正式提交"})

            # Idempotent submit request number (same convention as single-user submit).
            cur.execute(
                "SELECT id, payload_hash, effective FROM submission WHERE created_by=%s AND request_no=%s",
                (username, request_no),
            )
            existing = _one(cur)
            fp = _submit_fingerprint(expected_revision)
            if existing:
                if existing["payload_hash"] != fp:
                    raise HTTPException(409, {"code": "request_conflict",
                                              "message": f"请求号 {request_no} 已用于不同修订的提交"})
                return {
                    "submissionId": str(existing["id"]),
                    "idempotentReplay": True,
                    "effective": existing["effective"],
                    "revision": draft["revision"],
                    "versionId": str(draft["version_id"]),
                }

            # Revision lock: the owner's submit must be based on the current revision.
            if draft["revision"] != expected_revision:
                cur.execute(
                    "INSERT INTO collab_event (draft_id, revision, actor, type, field_ids, detail) "
                    "VALUES (%s,%s,%s,'submit_rejected',%s,%s)",
                    (str(did), draft["revision"], username, "[]",
                     json.dumps({"requestNo": request_no, "code": "collab_review_required",
                                 "expectedRevision": expected_revision,
                                 "currentRevision": draft["revision"]}, ensure_ascii=False)),
                )
                conn.commit()
                snap = get_snapshot(str(did), user)
                raise HTTPException(409, {
                    "code": "collab_review_required",
                    "message": f"你发起提交时基于 r{expected_revision}，但协作者已先把草稿更新到 r{draft['revision']}；"
                               "旧提交不能覆盖新内容，请复核变更后按最新修订重新提交",
                    "expectedRevision": expected_revision,
                    "currentRevision": draft["revision"],
                    "snapshot": snap,
                })

            if draft["status"] == "submitted" and draft.get("submission_id"):
                raise HTTPException(409, {"code": "draft_closed",
                                          "message": "该协作草稿已正式提交",
                                          "submissionId": str(draft["submission_id"])})

            version = forms_svc.get_version_raw(str(draft["version_id"]))
            definition = version["definition"]
            plan = forms_svc.get_plan(str(version["id"]))
            result = eng.evaluate(definition, _stored_to_input(definition, draft["answers"] or {}), plan=plan)
            if result["errors"]:
                cur.execute(
                    "INSERT INTO collab_event (draft_id, revision, actor, type, field_ids, detail) "
                    "VALUES (%s,%s,%s,'submit_rejected',%s,%s)",
                    (str(did), draft["revision"], username,
                     json.dumps(sorted({e["fieldId"] for e in result["errors"]}), ensure_ascii=False),
                     json.dumps({"requestNo": request_no, "code": "validation_failed",
                                 "errors": result["errors"]}, ensure_ascii=False, default=str)),
                )
                conn.commit()
                raise HTTPException(422, {
                    "code": "validation_failed",
                    "message": "提交未通过服务端校验（必填/类型），草稿保持开放",
                    "errors": result["errors"],
                })

            effective_present = eng.present_result(definition, result)["effective"]
            engine_used = "compiled" if plan else "interpreted"
            sid = uuid.uuid4()
            cur.execute(
                "INSERT INTO submission (id, form_id, version_id, version_revision, draft_id, collab_draft_id, "
                "draft_revision, request_no, payload_hash, answers, effective, engine_used, created_by) "
                "VALUES (%s,%s,%s,%s,NULL,%s,%s,%s,%s,%s,%s,%s,%s)",
                (
                    str(sid), str(draft["form_id"]), str(draft["version_id"]), version["revision"],
                    str(did), draft["revision"], request_no, fp,
                    json.dumps(draft["answers"] or {}, ensure_ascii=False, default=str),
                    json.dumps(effective_present, ensure_ascii=False, default=str),
                    engine_used, username,
                ),
            )
            new_rev = draft["revision"] + 1
            cur.execute(
                "UPDATE collab_draft SET status='submitted', submission_id=%s, revision=%s, updated_at=now() "
                "WHERE id=%s",
                (str(sid), new_rev, str(did)),
            )
            cur.execute(
                "INSERT INTO collab_event (draft_id, revision, actor, type, field_ids, detail) "
                "VALUES (%s,%s,%s,'submit',%s,%s)",
                (str(did), new_rev, username,
                 json.dumps(result["visible"], ensure_ascii=False),
                 json.dumps({"requestNo": request_no, "submissionId": str(sid),
                             "effectiveFields": result["visible"],
                             "ignoredHidden": result["ignoredHidden"]}, ensure_ascii=False)),
            )
        conn.commit()

    return {
        "submissionId": str(sid),
        "idempotentReplay": False,
        "revision": new_rev,
        "effective": effective_present,
        "versionId": str(draft["version_id"]),
        "versionRevision": version["revision"],
        "engineUsed": engine_used,
        "ignoredHidden": result["ignoredHidden"],
    }
