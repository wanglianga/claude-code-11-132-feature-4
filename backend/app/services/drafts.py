"""Draft lifecycle: created against a specific immutable version, optimistic saves."""
from __future__ import annotations

import json
import uuid

from fastapi import HTTPException

from ..db import get_pool
from . import forms as forms_svc


def _one(cur):
    cols = [d[0] for d in cur.description]
    row = cur.fetchone()
    return dict(zip(cols, row)) if row else None


def _draft_out(row: dict, version: dict) -> dict:
    return {
        "id": str(row["id"]),
        "formId": str(row["form_id"]),
        "versionId": str(row["version_id"]),
        "versionRevision": version["revision"],
        "answers": _answers_to_input(version["definition"], row["answers"] or {}),
        "stash": row["stash"],
        "revision": row["revision"],
        "createdBy": row["created_by"],
        "createdAt": str(row["created_at"]),
        "updatedAt": str(row["updated_at"]),
    }


def create_draft(version_id, answers, stash, username):
    version = forms_svc.get_version_raw(version_id)
    definition = version["definition"]
    did = uuid.uuid4()
    # Normalize answers to canonical stored value form so a restart keeps exact equality.
    result = forms_svc.eng.evaluate(definition, answers or {}, plan=None)
    stored = _canonical_answers(definition, answers or {})
    with get_pool().connection() as conn:
        with conn.cursor() as cur:
            cur.execute(
                "INSERT INTO draft (id, form_id, version_id, answers, stash, revision, created_by) "
                "VALUES (%s,%s,%s,%s,%s,0,%s)",
                (
                    str(did),
                    version["formId"],
                    version["id"],
                    json.dumps(stored, ensure_ascii=False, default=str),
                    json.dumps(stash or {}, ensure_ascii=False, default=str),
                    username,
                ),
            )
            cur.execute(
                "SELECT id, form_id, version_id, answers, stash, revision, created_by, created_at, updated_at "
                "FROM draft WHERE id=%s",
                (str(did),),
            )
            row = _one(cur)
        conn.commit()
    out = _draft_out(row, version)
    out["evaluation"] = forms_svc.eng.present_result(definition, result)
    return out


def _canonical_answers(definition: dict, answers: dict) -> dict:
    """Store logical values. Decimals stored as {minor int, scale}? We store JSON scalars:
    decimal minor units as int, everything else native. Field type lookup re-formats."""
    from ..core.decimal_util import canonical_value

    fields_by_id = {f["id"]: f for f in definition.get("fields") or []}
    stored = {}
    for fid, raw in answers.items():
        f = fields_by_id.get(fid)
        if not f:
            stored[fid] = raw
            continue
        ok, val, _code, _msg = canonical_value(f, raw)
        if ok:
            stored[fid] = val
        else:
            stored[fid] = raw
    return stored


def _answers_to_input(definition: dict, stored: dict) -> dict:
    """Convert stored canonical answers back to input literals for evaluation."""
    from ..core.decimal_util import format_minor

    fields_by_id = {f["id"]: f for f in definition.get("fields") or []}
    out = {}
    for fid, val in stored.items():
        f = fields_by_id.get(fid)
        if f and f.get("type") == "decimal" and isinstance(val, int) and not isinstance(val, bool):
            out[fid] = format_minor(val, f["scale"])
        else:
            out[fid] = val
    return out


def get_draft(draft_id: str, evaluate: bool = True) -> dict:
    try:
        uuid.UUID(draft_id)
    except ValueError:
        raise HTTPException(404, {"code": "not_found", "message": "草稿不存在"})
    with get_pool().connection() as conn:
        with conn.cursor() as cur:
            cur.execute(
                "SELECT id, form_id, version_id, answers, stash, revision, created_by, created_at, updated_at "
                "FROM draft WHERE id=%s",
                (draft_id,),
            )
            row = _one(cur)
    if not row:
        raise HTTPException(404, {"code": "not_found", "message": "草稿不存在"})
    version = forms_svc.get_version_raw(str(row["version_id"]))
    out = _draft_out(row, version)
    if evaluate:
        plan = forms_svc.get_plan(str(row["version_id"]))
        answers_input = _answers_to_input(version["definition"], row["answers"])
        result = forms_svc.eng.evaluate(version["definition"], answers_input, plan=plan)
        out["evaluation"] = forms_svc.eng.present_result(version["definition"], result)
    return out


def save_draft(draft_id, expected_revision, answers, stash):
    current = get_draft(draft_id, evaluate=False)
    if current["revision"] != expected_revision:
        raise HTTPException(
            409,
            {
                "code": "draft_conflict",
                "message": "草稿已在别处保存（并发写冲突），请刷新后再试",
                "currentRevision": current["revision"],
            },
        )
    version = forms_svc.get_version_raw(current["versionId"])
    stored = _canonical_answers(version["definition"], answers or {})
    with get_pool().connection() as conn:
        with conn.cursor() as cur:
            cur.execute(
                "UPDATE draft SET answers=%s, stash=%s, revision=revision+1, updated_at=now() "
                "WHERE id=%s AND revision=%s",
                (
                    json.dumps(stored, ensure_ascii=False, default=str),
                    json.dumps(stash or {}, ensure_ascii=False, default=str),
                    draft_id,
                    expected_revision,
                ),
            )
            updated = cur.rowcount
        conn.commit()
    if updated == 0:
        raise HTTPException(409, {"code": "draft_conflict", "message": "并发保存冲突，请刷新后再试"})
    return get_draft(draft_id)
