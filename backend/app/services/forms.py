"""Form CRUD, validation, publishing, versions, and executable plans."""
from __future__ import annotations

import json
import time
import uuid

from fastapi import HTTPException

from ..core import engine as eng
from ..core.model import compute_graph, validate_definitions
from ..core.seed import HOUSEHOLD_FORM_ID, sample_definition
from ..db import get_pool


def _rows(cur):
    cols = [d[0] for d in cur.description]
    return [dict(zip(cols, r)) for r in cur.fetchall()]


def _one(cur):
    cols = [d[0] for d in cur.description]
    row = cur.fetchone()
    return dict(zip(cols, row)) if row else None


def bootstrap_sample():
    """Insert the fictional household sample once (as a published v1)."""
    with get_pool().connection() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT pg_advisory_xact_lock(720132001)")
            cur.execute("SELECT id FROM form_definition WHERE id = %s", (str(HOUSEHOLD_FORM_ID),))
            if cur.fetchone():
                # Definition exists but v1 (or its plan) may be missing from an
                # interrupted prior boot; repair it idempotently.
                cur.execute(
                    "SELECT id FROM form_version WHERE form_id=%s ORDER BY revision LIMIT 1",
                    (str(HOUSEHOLD_FORM_ID),),
                )
                existing = cur.fetchone()
                needs_repair = existing is None
                definition = sample_definition()
                if needs_repair:
                    vid = uuid.uuid4()
                    cur.execute(
                        "INSERT INTO form_version "
                        "(id,form_id,revision,definition,definition_hash,published_engine,created_by) "
                        "VALUES (%s,%s,1,%s,%s,'compiled','admin') ON CONFLICT DO NOTHING",
                        (str(vid), str(HOUSEHOLD_FORM_ID), json.dumps(definition, ensure_ascii=False),
                         eng.definition_hash(definition)),
                    )
                    conn.commit()
                    build_plan(str(vid))
                else:
                    latest = str(existing[0])
                    conn.commit()
                    with get_pool().connection() as c2:
                        with c2.cursor() as cur2:
                            cur2.execute("SELECT status FROM plan_entry WHERE version_id=%s", (latest,))
                            pr = cur2.fetchone()
                    if not pr or pr[0] != "ready":
                        build_plan(latest)
                return
            definition = sample_definition()
            cur.execute(
                "INSERT INTO form_definition (id,name,description,definition,revision,status,updated_by) "
                "VALUES (%s,%s,%s,%s,%s,%s,%s)",
                (
                    str(HOUSEHOLD_FORM_ID),
                    "家用辅助器具登记表（虚构样例）",
                    "虚构登记样例：用于演示随答案变化的显示条件。不连接任何真实政务系统。",
                    json.dumps(definition, ensure_ascii=False),
                    1,
                    "published",
                    "admin",
                ),
            )
            vid = uuid.uuid4()
            cur.execute(
                "INSERT INTO form_version (id,form_id,revision,definition,definition_hash,published_engine,created_by) "
                "VALUES (%s,%s,%s,%s,%s,%s,%s)",
                (
                    str(vid),
                    str(HOUSEHOLD_FORM_ID),
                    1,
                    json.dumps(definition, ensure_ascii=False),
                    eng.definition_hash(definition),
                    "compiled",
                    "admin",
                ),
            )
        conn.commit()
    build_plan(str(vid))


def list_forms():
    with get_pool().connection() as conn:
        with conn.cursor() as cur:
            cur.execute(
                "SELECT id,name,description,revision,status,updated_at,updated_by "
                "FROM form_definition ORDER BY updated_at DESC"
            )
            forms = _rows(cur)
            cur.execute("SELECT form_id, count(*) AS n, max(revision) AS latest FROM form_version GROUP BY form_id")
            vers = {str(r["form_id"]): r for r in _rows(cur)}
    for f in forms:
        f["id"] = str(f["id"])
        f["versionCount"] = vers.get(f["id"], {}).get("n", 0)
        f["latestVersionRevision"] = vers.get(f["id"], {}).get("latest")
    return forms


def create_form(name, description, definition, username):
    errors = validate_definitions(definition.get("fields") or [])
    if errors:
        raise HTTPException(422, {"code": "invalid_definition", "errors": errors})
    fid = uuid.uuid4()
    with get_pool().connection() as conn:
        with conn.cursor() as cur:
            cur.execute(
                "INSERT INTO form_definition (id,name,description,definition,revision,status,updated_by) "
                "VALUES (%s,%s,%s,%s,0,'draft',%s)",
                (str(fid), name, description, json.dumps(definition, ensure_ascii=False), username),
            )
        conn.commit()
    return get_form(str(fid))


def get_form_raw(form_id: str) -> dict:
    try:
        uuid.UUID(form_id)
    except ValueError:
        raise HTTPException(404, {"code": "not_found", "message": "登记表不存在"})
    with get_pool().connection() as conn:
        with conn.cursor() as cur:
            cur.execute(
                "SELECT id,name,description,definition,revision,status,updated_at,updated_by "
                "FROM form_definition WHERE id = %s",
                (form_id,),
            )
            row = _one(cur)
    if not row:
        raise HTTPException(404, {"code": "not_found", "message": "登记表不存在"})
    row["id"] = str(row["id"])
    return row


def get_form(form_id: str):
    form = get_form_raw(form_id)
    fields = (form.get("definition") or {}).get("fields") or []
    errors = validate_definitions(fields)
    graph = compute_graph(fields) if fields and not errors else {"deps": {}, "order": []}
    form["validationErrors"] = errors
    form["graph"] = graph
    with get_pool().connection() as conn:
        with conn.cursor() as cur:
            cur.execute(
                "SELECT id, revision, created_at, definition_hash, published_engine "
                "FROM form_version WHERE form_id = %s ORDER BY revision DESC",
                (form_id,),
            )
            versions = _rows(cur)
    for v in versions:
        v["id"] = str(v["id"])
    form["versions"] = versions
    return form


def save_draft(form_id, name, description, definition, username):
    form = get_form_raw(form_id)
    if name is None:
        name = form["name"]
    if description is None:
        description = form["description"]
    with get_pool().connection() as conn:
        with conn.cursor() as cur:
            cur.execute(
                "UPDATE form_definition SET definition=%s, name=%s, description=%s, updated_at=now(), updated_by=%s "
                "WHERE id=%s",
                (json.dumps(definition, ensure_ascii=False), name, description, username, form_id),
            )
        conn.commit()
    return get_form(form_id)


def publish(form_id, username):
    form = get_form_raw(form_id)
    definition = form.get("definition")
    if not definition:
        raise HTTPException(422, {"code": "no_definition", "message": "没有可发布的定义"})
    errors = validate_definitions(definition.get("fields") or [])
    if errors:
        raise HTTPException(422, {"code": "invalid_definition", "errors": errors})
    revision = int(form["revision"]) + 1
    vid = uuid.uuid4()
    with get_pool().connection() as conn:
        with conn.cursor() as cur:
            cur.execute(
                "INSERT INTO form_version (id,form_id,revision,definition,definition_hash,published_engine,created_by) "
                "VALUES (%s,%s,%s,%s,%s,'compiled',%s)",
                (
                    str(vid),
                    form_id,
                    revision,
                    json.dumps(definition, ensure_ascii=False),
                    eng.definition_hash(definition),
                    username,
                ),
            )
            cur.execute(
                "UPDATE form_definition SET revision=%s, status='published', updated_at=now(), updated_by=%s WHERE id=%s",
                (revision, username, form_id),
            )
        conn.commit()
    plan_info = build_plan(str(vid))
    result = get_version(str(vid))
    result["plan"] = plan_info
    return result


def list_versions(form_id):
    with get_pool().connection() as conn:
        with conn.cursor() as cur:
            cur.execute(
                "SELECT id, revision, created_at, definition_hash FROM form_version "
                "WHERE form_id=%s ORDER BY revision DESC",
                (form_id,),
            )
            rows = _rows(cur)
    for r in rows:
        r["id"] = str(r["id"])
    return rows


def latest_published_version(form_id: str) -> dict | None:
    with get_pool().connection() as conn:
        with conn.cursor() as cur:
            cur.execute(
                "SELECT id, revision FROM form_version WHERE form_id=%s ORDER BY revision DESC LIMIT 1",
                (form_id,),
            )
            row = _one(cur)
    if not row:
        return None
    row["id"] = str(row["id"])
    return row


def get_version_raw(version_id: str) -> dict:
    try:
        uuid.UUID(version_id)
    except ValueError:
        raise HTTPException(404, {"code": "not_found", "message": "版本不存在"})
    with get_pool().connection() as conn:
        with conn.cursor() as cur:
            cur.execute(
                "SELECT id, form_id, revision, definition, definition_hash, created_at, published_engine "
                "FROM form_version WHERE id=%s",
                (version_id,),
            )
            row = _one(cur)
    if not row:
        raise HTTPException(404, {"code": "not_found", "message": "版本不存在"})
    row["id"] = str(row["id"])
    row["formId"] = str(row["form_id"])
    return row


def get_version(version_id: str):
    version = get_version_raw(version_id)
    definition = version.pop("definition")
    fields = definition.get("fields") or []
    errors = validate_definitions(fields)
    version["definition"] = definition
    version["graph"] = compute_graph(fields) if fields and not errors else {"deps": {}, "order": []}
    plan = get_plan(version_id)
    version["planStatus"] = "ready" if plan else "none"
    version["evalMode"] = "compiled" if plan else "interpreted"
    return version


def build_plan(version_id: str) -> dict:
    """Compile the definition into an executable plan, verify it against interpretation."""
    version = get_version_raw(version_id)
    definition = version["definition"]
    with get_pool().connection() as conn:
        with conn.cursor() as cur:
            cur.execute("DELETE FROM plan_entry WHERE version_id=%s", (version_id,))
        conn.commit()
    t0 = time.perf_counter()
    plan = eng.compile_plan(definition)
    build_ms = (time.perf_counter() - t0) * 1000
    ok, detail = eng.verify_plan(definition, plan)
    probes = detail.get("probeCount", 0)
    status = "ready" if ok else "failed"
    with get_pool().connection() as conn:
        with conn.cursor() as cur:
            cur.execute(
                "INSERT INTO plan_entry (version_id, definition_hash, engine_version, plan, status, built_at, build_ms, verified_probes, verify_detail) "
                "VALUES (%s,%s,%s,%s,%s,now(),%s,%s,%s)",
                (
                    version_id,
                    plan["definitionHash"],
                    plan["engineVersion"],
                    json.dumps(plan, ensure_ascii=False),
                    status,
                    build_ms,
                    probes,
                    json.dumps(detail, ensure_ascii=False),
                ),
            )
        conn.commit()
    if not ok:
        raise HTTPException(
            500,
            {"code": "plan_verify_failed", "message": "编译计划与解释语义不一致，发布中止", "detail": detail},
        )
    return {"status": status, "buildMs": round(build_ms, 3), "verifiedProbes": probes}


def get_plan(version_id: str) -> dict | None:
    version = get_version_raw(version_id)
    with get_pool().connection() as conn:
        with conn.cursor() as cur:
            cur.execute(
                "SELECT plan, definition_hash, engine_version, status FROM plan_entry WHERE version_id=%s",
                (version_id,),
            )
            row = _one(cur)
    if not row or row["status"] != "ready" or not row["plan"]:
        return None
    if int(row["engine_version"]) != eng.ENGINE_VERSION:
        return None
    if row["definition_hash"] != eng.definition_hash(version["definition"]):
        return None
    if row["plan"].get("definitionHash") != row["definition_hash"]:
        return None
    return row["plan"]


def rebuild_plan(version_id: str, username: str):
    result = build_plan(version_id)
    result["rebuiltBy"] = username
    return result
