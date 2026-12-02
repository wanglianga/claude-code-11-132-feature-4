"""Benchmark: interpreted (re-parse each fill) vs compiled plan reuse over 20 branches."""
from __future__ import annotations

import random
import time
import uuid

from fastapi import HTTPException

from ..core import engine as eng
from ..db import get_pool
from . import forms as forms_svc


def _one(cur):
    cols = [d[0] for d in cur.description]
    row = cur.fetchone()
    return dict(zip(cols, row)) if row else None


def _branch_definition(definition: dict) -> dict:
    fields = list(definition["fields"])
    base_pos = max(f.get("position", 0) for f in fields) + 1
    count = 20
    for i in range(count):
        fields.append(
            {
                "id": f"branch_{i}",
                "label": f"分支 {i + 1}：是否需要补充说明 {i + 1}",
                "position": base_pos + i,
                "type": "boolean",
                "required": True,
                "condition": {
                    "kind": "and",
                    "items": [
                        {"kind": "equals", "fieldId": "carry_device", "operand": True},
                        {"kind": "num", "fieldId": "quantity", "op": "ge", "operand": str(i % 4)},
                        {
                            "kind": "equals",
                            "fieldId": "device_kind",
                            "operand": ["wheelchair", "walker", "other"][i % 3],
                        },
                    ],
                },
            }
        )
    return {"schemaVersion": 1, "fields": fields}


def _fills(definition: dict, n: int, seed: int = 42) -> list[dict]:
    rng = random.Random(seed)
    fields = definition["fields"]
    kinds = ["wheelchair", "walker", "other"]
    out = []
    for _ in range(n):
        carry = rng.choice([True, False, None])
        answers = {}
        if carry is not None:
            answers["carry_device"] = carry
        if carry:
            answers["device_no"] = "D" + str(rng.randint(1000, 9999))
            answers["device_kind"] = rng.choice(kinds)
        answers["quantity"] = str(rng.randint(0, 5))
        for i in range(20):
            if rng.random() < 0.6:
                answers[f"branch_{i}"] = rng.choice([True, False])
        out.append(answers)
    return out


def run_bench(version_id: str, fills: int):
    version = forms_svc.get_version_raw(version_id)
    definition = _branch_definition(version["definition"])
    probes = _fills(definition, fills)
    # Ensure the mutated definition would be publishable; a real bench on a
    # published version uses its own fields. We add branches only in memory.

    plan = eng.compile_plan(definition)

    t0 = time.perf_counter()
    for ans in probes:
        eng.evaluate(definition, ans, plan=None)
    interpreted_ms = (time.perf_counter() - t0) * 1000

    t0 = time.perf_counter()
    for ans in probes:
        eng.evaluate(definition, ans, plan=plan)
    compiled_ms = (time.perf_counter() - t0) * 1000

    consistency = True
    for ans in probes[:200]:
        a = eng.evaluate(definition, ans, plan=None)
        b = eng.evaluate(definition, ans, plan=plan)
        if (a["visible"], a["effective"], a["errors"]) != (b["visible"], b["effective"], b["errors"]):
            consistency = False
            break

    rid = uuid.uuid4()
    with get_pool().connection() as conn:
        with conn.cursor() as cur:
            for mode, total in (("interpreted", interpreted_ms), ("compiled", compiled_ms)):
                cur.execute(
                    "INSERT INTO bench_run (id,version_id,mode,fills,branches,total_ms,per_fill_ms) "
                    "VALUES (%s,%s,%s,%s,%s,%s,%s)",
                    (
                        str(uuid.uuid4()),
                        version_id,
                        mode,
                        fills,
                        20,
                        total,
                        total / max(fills, 1),
                    ),
                )
        conn.commit()
    return {
        "fills": fills,
        "branches": 20,
        "interpretedMs": round(interpreted_ms, 2),
        "compiledMs": round(compiled_ms, 2),
        "speedup": round(interpreted_ms / compiled_ms, 2) if compiled_ms > 0 else None,
        "consistent": consistency,
        "note": "编译计划在发布时构建并对照解释语义核对；解释模式每次重新解析条件定义。",
    }


def list_runs():
    with get_pool().connection() as conn:
        with conn.cursor() as cur:
            cur.execute(
                "SELECT id, version_id, mode, fills, branches, total_ms, per_fill_ms, created_at "
                "FROM bench_run ORDER BY created_at DESC LIMIT 20"
            )
            rows = cur.fetchall()
            cols = [d[0] for d in cur.description]
    out = []
    for r in rows:
        d = dict(zip(cols, r))
        d["id"] = str(d["id"])
        d["versionId"] = str(d["version_id"])
        d["totalMs"] = float(d["total_ms"])
        d["perFillMs"] = float(d["per_fill_ms"])
        d["createdAt"] = str(d["created_at"])
        out.append(d)
    return out
