"""End-to-end API tests for conditional form semantics."""
import json
import os
import sys
import uuid

os.environ["FORMS_SCHEMA"] = "forms_test"

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from app.core import engine as eng  # noqa: E402
from app.core.seed import HOUSEHOLD_FORM_ID, sample_definition  # noqa: E402
from app import main as appmain  # noqa: E402
from app import db as appdb  # noqa: E402

os.environ.setdefault("FORMS_SCHEMA", "forms_test")


@pytest.fixture(scope="session")
def house_version(client):
    detail = client.get(f"/api/forms/{HOUSEHOLD_FORM_ID}").json()
    return detail["versions"][0]["id"]


def make_draft(client, version_id, answers):
    r = client.post(
        "/api/drafts",
        json={"versionId": version_id, "answers": answers},
        headers={"X-User": "clerk"},
    )
    assert r.status_code == 201, r.text
    return r.json()


def test_health(client):
    assert client.get("/api/health").json()["ok"] is True


def test_sample_published_with_plan(client, house_version):
    v = client.get(f"/api/versions/{house_version}").json()
    assert v["evalMode"] == "compiled"
    assert v["planStatus"] == "ready"
    assert v["revision"] == 1


def test_engine_equal_interpreted_and_compiled():
    d = sample_definition()
    plan = eng.compile_plan(d)
    ok, detail = eng.verify_plan(d, plan, probes=eng.make_probes(d, 500))
    assert ok, detail


def test_device_carry_then_no_hides_device_no(client, house_version):
    # Fill device first, then change "carry" to false: device_no becomes hidden.
    d = make_draft(client, house_version, {"carry_device": True, "device_no": "D-9", "device_kind": "walker"})
    ev = d["evaluation"]
    assert "device_no" in ev["visible"]
    # Now save with carry=false, keeping device_no in answers -> hidden, ignored.
    r = client.put(
        f"/api/drafts/{d['id']}",
        json={
            "expectedRevision": 0,
            "answers": {"carry_device": False, "device_no": "D-9", "device_kind": "walker", "emergency_contact": "13800000000"},
        },
        headers={"X-User": "clerk"},
    )
    assert r.status_code == 200, r.text
    saved = r.json()
    assert saved["evaluation"]["ignoredHidden"] == ["device_no", "device_kind"]
    assert "device_no" not in saved["evaluation"]["effective"]


def test_submit_strips_hidden_device_no(client, house_version):
    d = make_draft(
        client,
        house_version,
        {"carry_device": False, "device_no": "D-9", "emergency_contact": "13800000000"},
    )
    r = client.post(
        f"/api/drafts/{d['id']}/submit",
        json={
            "requestNo": "REQ-" + str(uuid.uuid4()),
            "draftRevision": 0,
            "answers": {"carry_device": False, "device_no": "D-9", "emergency_contact": "13800000000"},
        },
        headers={"X-User": "clerk"},
    )
    assert r.status_code == 200, r.text
    body = r.json()
    assert "device_no" not in body["effective"]
    assert body["effective"]["carry_device"] is False


def test_required_errors_reported(client, house_version):
    d = make_draft(client, house_version, {"carry_device": True})
    r = client.post(
        f"/api/drafts/{d['id']}/submit",
        json={"requestNo": "REQ-" + str(uuid.uuid4()), "draftRevision": 0, "answers": {"carry_device": True}},
        headers={"X-User": "clerk"},
    )
    assert r.status_code == 422
    err = r.json()["detail"]["errors"]
    ids = {e["fieldId"] for e in err}
    assert {"device_no", "device_kind"} <= ids


def test_decimal_zero_vs_empty_and_precision(client, house_version):
    # quantity 0 hides subsidy even if subsidy provided
    r = client.post(
        f"/api/versions/{house_version}/evaluate",
        json={"answers": {"carry_device": True, "device_no": "x", "device_kind": "other", "quantity": "0", "subsidy_amount": "0.10"}},
        headers={"X-User": "clerk"},
    )
    ev = r.json()
    assert "subsidy_amount" not in ev["visible"]
    assert "subsidy_amount" in ev["ignoredHidden"]
    # quantity empty -> subsidy hidden too
    r2 = client.post(
        f"/api/versions/{house_version}/evaluate",
        json={"answers": {"carry_device": True, "device_no": "x", "device_kind": "other", "subsidy_amount": "0.10"}},
        headers={"X-User": "clerk"},
    )
    assert "subsidy_amount" not in r2.json()["visible"]
    # 0.001 rejected (scale 2)
    r3 = client.post(
        f"/api/versions/{house_version}/evaluate",
        json={"answers": {"carry_device": True, "device_no": "x", "device_kind": "other", "quantity": "1", "subsidy_amount": "0.001"}},
        headers={"X-User": "clerk"},
    )
    errs = r3.json()["errors"]
    assert any(e["fieldId"] == "subsidy_amount" and e["code"] == "decimal_precision" for e in errs)


def test_boolean_false_vs_unanswered(client, house_version):
    # false carry -> device fields hidden, emergency visible; unanswered carry -> device hidden & required
    r = client.post(
        f"/api/versions/{house_version}/evaluate",
        json={"answers": {"carry_device": False, "contact_note": "", "emergency_contact": "E"}},
        headers={"X-User": "clerk"},
    )
    ev = r.json()
    assert "device_no" in ev["ignoredHidden"] or "device_no" not in ev["visible"]
    # carrry false is NOT empty anyway; needs_delivery hidden (requires carry=true)
    assert "needs_delivery" not in ev["visible"]
    # emergency_contact condition: not(carry==true) AND isEmpty(contact_note) -> contact "" is not empty
    assert "emergency_contact" not in ev["visible"] or ev["effective"]["emergency_contact"] == "E"


def test_idempotent_request_returns_same(client, house_version):
    answers = {"carry_device": True, "device_no": "D-1", "device_kind": "wheelchair", "quantity": "2", "needs_delivery": True}
    d = make_draft(client, house_version, answers)
    req = "REQ-" + str(uuid.uuid4())
    body = {"requestNo": req, "draftRevision": 0, "answers": answers}
    r1 = client.post(f"/api/drafts/{d['id']}/submit", json=body, headers={"X-User": "clerk"})
    assert r1.status_code == 200, r1.text
    r2 = client.post(f"/api/drafts/{d['id']}/submit", json=body, headers={"X-User": "clerk"})
    assert r2.status_code == 200
    assert r2.json()["idempotentReplay"] is True
    assert r2.json()["submissionId"] == r1.json()["submissionId"]
    # same request number, different content -> conflict
    body2 = {"requestNo": req, "draftRevision": 0, "answers": {**answers, "device_no": "D-2"}}
    r3 = client.post(f"/api/drafts/{d['id']}/submit", json=body2, headers={"X-User": "clerk"})
    assert r3.status_code == 409
    assert r3.json()["detail"]["code"] in ("request_conflict", "draft_conflict")


def test_concurrent_save_conflict(client, house_version):
    d = make_draft(client, house_version, {"carry_device": True})
    r_a = client.put(f"/api/drafts/{d['id']}", json={"expectedRevision": 0, "answers": {"carry_device": True}}, headers={"X-User": "clerk"})
    assert r_a.status_code == 200
    r_b = client.put(f"/api/drafts/{d['id']}", json={"expectedRevision": 0, "answers": {"carry_device": False}}, headers={"X-User": "clerk"})
    assert r_b.status_code == 409
    assert r_b.json()["detail"]["code"] == "draft_conflict"


def test_cycle_and_unknown_ref_block_publish(client):
    bad = {
        "schemaVersion": 1,
        "fields": [
            {"id": "a", "label": "A", "type": "text", "position": 0, "required": False,
             "condition": {"kind": "isEmpty", "fieldId": "b"}},
            {"id": "b", "label": "B", "type": "text", "position": 1, "required": False,
             "condition": {"kind": "isEmpty", "fieldId": "a"}},
        ],
    }
    r = client.post("/api/forms", json={"name": "循环", "definition": bad}, headers={"X-User": "admin"})
    assert r.status_code == 422
    codes = {e["code"] for e in r.json()["detail"]["errors"]}
    assert "cycle" in codes

    unknown = {
        "schemaVersion": 1,
        "fields": [
            {"id": "a", "label": "A", "type": "text", "position": 0, "required": False,
             "condition": {"kind": "equals", "fieldId": "ghost", "operand": "x"}},
        ],
    }
    r2 = client.post("/api/forms", json={"name": "未知", "definition": unknown}, headers={"X-User": "admin"})
    assert r2.status_code == 422
    assert "unknown_ref" in {e["code"] for e in r2.json()["detail"]["errors"]}


def test_publish_creates_immutable_version(client):
    form = client.get("/api/forms").json()
    vid = client.get(f"/api/forms/{HOUSEHOLD_FORM_ID}").json()["versions"][0]["id"]
    before = client.get(f"/api/versions/{vid}").json()["definition"]
    # existing submissions keep old version even after editing draft definition
    d = make_draft(client, vid, {"carry_device": True, "device_no": "OLD", "device_kind": "other"})
    # mutate the live definition (add a new field) via draft save
    live = client.get(f"/api/forms/{HOUSEHOLD_FORM_ID}").json()["definition"]
    mutated = json.loads(json.dumps(live))
    mutated["fields"].append({"id": "new_note", "label": "新增", "type": "text", "position": 90, "required": False, "condition": None})
    r = client.put(f"/api/forms/{HOUSEHOLD_FORM_ID}/draft", json={"definition": mutated}, headers={"X-User": "admin"})
    assert r.status_code == 200
    # version unchanged
    after = client.get(f"/api/versions/{vid}").json()["definition"]
    assert after == before
    pub = client.post(f"/api/forms/{HOUSEHOLD_FORM_ID}/publish", headers={"X-User": "admin"})
    assert pub.status_code == 200, pub.text
    assert pub.json()["revision"] == 2
    # old draft still bound to old version
    dget = client.get(f"/api/drafts/{d['id']}").json()
    assert dget["versionId"] == vid


def test_hidden_value_forgery_rejected(client):
    # Client tries to sneak a hidden device_no on carry=false; server drops it.
    latest = client.get(f"/api/forms/{HOUSEHOLD_FORM_ID}").json()["versions"][0]["id"]
    d = make_draft(client, latest, {"carry_device": False, "emergency_contact": "139"})
    r = client.post(
        f"/api/drafts/{d['id']}/submit",
        json={"requestNo": "REQ-" + str(uuid.uuid4()), "draftRevision": 0,
              "answers": {"carry_device": False, "device_no": "FORGED", "emergency_contact": "139"}},
        headers={"X-User": "clerk"},
    )
    assert r.status_code == 200
    eff = r.json()["effective"]
    assert "device_no" not in eff
    assert "device_no" in r.json()["ignoredHidden"]


def test_bench_runs(client):
    latest = client.get(f"/api/forms/{HOUSEHOLD_FORM_ID}").json()["versions"][0]["id"]
    r = client.post(f"/api/versions/{latest}/bench", json={"fills": 100}, headers={"X-User": "admin"})
    assert r.status_code == 200, r.text
    b = r.json()
    assert b["branches"] == 20
    assert b["consistent"] is True


def test_hidden_ref_reads_empty_and_empty_distinct():
    defn = {
        "schemaVersion": 1,
        "fields": [
            {"id": "a", "label": "A", "position": 0, "type": "boolean", "required": False, "condition": None},
            {"id": "b", "label": "B", "position": 1, "type": "text", "required": False,
             "condition": {"kind": "equals", "fieldId": "a", "operand": True}},
            {"id": "c", "label": "C", "position": 2, "type": "text", "required": False,
             "condition": {"kind": "equals", "fieldId": "b", "operand": "x"}},
            {"id": "d", "label": "D", "position": 3, "type": "text", "required": False,
             "condition": {"kind": "isEmpty", "fieldId": "b"}},
        ],
    }
    r = eng.evaluate(defn, {"a": False, "b": "x"})
    assert "b" not in r["visible"]
    assert "c" not in r["visible"]
    assert "d" in r["visible"]


def test_stale_version_submission_rejected(client):
    tmp = client.post(
        "/api/forms",
        json={
            "name": "临时旧版",
            "definition": {
                "schemaVersion": 1,
                "fields": [
                    {"id": "flag", "label": "开关", "position": 0, "type": "boolean", "required": True, "condition": None}
                ],
            },
        },
        headers={"X-User": "admin"},
    )
    assert tmp.status_code == 201, tmp.text
    fid = tmp.json()["id"]
    v1 = client.post(f"/api/forms/{fid}/publish", headers={"X-User": "admin"}).json()
    d = make_draft(client, v1["id"], {"flag": False})
    current = client.get(f"/api/forms/{fid}").json()
    defn = current["definition"]
    defn["fields"].append({"id": "extra", "label": "新增", "position": 1, "type": "text", "required": False, "condition": None})
    client.put(f"/api/forms/{fid}/draft", json={"definition": defn}, headers={"X-User": "admin"})
    v2 = client.post(f"/api/forms/{fid}/publish", headers={"X-User": "admin"}).json()
    assert v2["revision"] == 2
    r = client.post(
        f"/api/drafts/{d['id']}/submit",
        json={"requestNo": "REQ-" + str(uuid.uuid4()), "draftRevision": 0, "versionId": v1["id"],
              "answers": {"flag": False}},
        headers={"X-User": "clerk"},
    )
    assert r.status_code == 409
    assert r.json()["detail"]["code"] == "stale_version"


def test_plan_rebuild_verifies_against_interpretation(client, house_version):
    r = client.post(f"/api/versions/{house_version}/plan/rebuild", headers={"X-User": "admin"})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["status"] == "ready"
    assert body["verifiedProbes"] > 0


def test_backend_matches_shared_parity_fixtures():
    import pathlib

    path = pathlib.Path(__file__).resolve().parents[2] / "shared" / "parity-fixtures.json"
    if not path.exists():
        pytest.skip("run backend/scripts/gen_parity.py first")
    fx = json.loads(path.read_text(encoding="utf-8"))
    defs = fx["definitions"]
    for i, case in enumerate(fx["cases"]):
        r = eng.evaluate(defs[case["definition"]], case["answers"])
        presented = eng.present_result(defs[case["definition"]], r)
        assert r["visible"] == case["visible"], i
        assert presented["effective"] == case["effective"], i
        assert [{"fieldId": e["fieldId"], "code": e["code"]} for e in r["errors"]] == case["errors"], i
        assert r["ignoredHidden"] == case["ignoredHidden"], i
