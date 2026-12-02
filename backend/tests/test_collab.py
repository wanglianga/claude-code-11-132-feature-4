"""End-to-end tests for multi-user collaborative filling.

Covers the task's four required beats and the protocol guarantees:
* field-set grants scope BOTH edit and view; unauthorized values never leave
  the server in snapshots / command responses / audit events;
* two independent notes land without conflict; same-field amount gets a
  revision-conflict + retry;
* write-device-then-hide evicts the number from shared effective answers;
  hide-then-write rejects the later write with an upstream explanation;
* mid-way permission revocation blocks commands and shrinks projections;
* request ids are idempotent (accepted and rejected outcomes);
* owner submit is revision-locked: a concurrent newer revision forces
  re-review; duplicate submit replays; concurrent submits serialize;
* the audit timeline explains accept / reject / evict with redaction.
"""
import json
import uuid
from concurrent.futures import ThreadPoolExecutor

import pytest


CLERK = {"X-User": "clerk"}
PARTNER = {"X-User": "clerk2"}
ADMIN = {"X-User": "admin"}
REVIEWER = {"X-User": "reviewer"}

STANDARD_EDIT = ["partner_note", "amount", "device_no", "device_kind"]
STANDARD_VIEW = ["carry_device"]


def req_id(prefix="CMD"):
    return f"{prefix}-{uuid.uuid4().hex[:14]}"


def collab_form_version(client):
    cid = client.get("/api/meta").json()["collabFormId"]
    detail = client.get(f"/api/forms/{cid}").json()
    assert detail["status"] == "published"
    return cid, detail["versions"][0]["id"]


def create_draft(client, version_id, answers=None, headers=CLERK):
    r = client.post(
        "/api/collab/drafts",
        json={"versionId": version_id, "initialAnswers": answers or {}},
        headers=headers,
    )
    assert r.status_code == 201, r.text
    return r.json()


def snapshot(client, draft_id, headers):
    r = client.get(f"/api/collab/drafts/{draft_id}", headers=headers)
    assert r.status_code == 200, r.text
    return r.json()


def grant(client, draft_id, edit_fields, view_fields=None, headers=CLERK, target="clerk2"):
    r = client.put(
        f"/api/collab/drafts/{draft_id}/grants/{target}",
        json={"editFields": edit_fields, "viewFields": view_fields or []},
        headers=headers,
    )
    assert r.status_code == 200, r.text
    return r.json()


def command(client, draft_id, headers, changes, base=None, request_no=None):
    """Send a command; base defaults to the caller's current projected revision."""
    if base is None:
        base = snapshot(client, draft_id, headers)["revision"]
    body = {
        "requestNo": request_no or req_id(),
        "baseRevision": base,
        "seenRevision": base,
        "changes": changes,
    }
    return client.post(f"/api/collab/drafts/{draft_id}/commands", json=body, headers=headers)


@pytest.fixture
def ready(client):
    """Collab draft on the seeded demo form, carry on, clerk2 with the standard grant."""
    _cid, vid = collab_form_version(client)
    d = create_draft(client, vid, {"carry_device": True})
    grant(client, d["id"], STANDARD_EDIT, STANDARD_VIEW)
    return {"cid": _cid, "vid": vid, "did": d["id"]}


# ----------------------------------------------------------------- seed / access


def test_collab_seed_form_published(client):
    cid, vid = collab_form_version(client)
    v = client.get(f"/api/versions/{vid}").json()
    ids = {f["id"] for f in v["definition"]["fields"]}
    assert {"owner_note", "partner_note", "amount", "carry_device",
            "device_no", "device_kind", "internal_note"} <= ids
    assert v["evalMode"] == "compiled"


def test_projection_is_field_scoped_and_values_never_leak(client, ready):
    did = ready["did"]
    # Owner stores an owner-only secret and an owner note.
    r = command(client, did, CLERK, {"internal_note": "INTERNAL-SECRET-9", "owner_note": "OWNER-NOTE-7"})
    assert r.status_code == 200, r.text
    owner_snap = snapshot(client, did, CLERK)
    assert owner_snap["projection"]["answers"]["internal_note"] == "INTERNAL-SECRET-9"

    partner_snap = snapshot(client, did, PARTNER)
    assert partner_snap["myAccess"]["kind"] == "granted"
    assert "internal_note" not in partner_snap["projection"]["answers"]
    assert "owner_note" not in partner_snap["projection"]["answers"]
    raw = json.dumps(partner_snap, ensure_ascii=False)
    assert "INTERNAL-SECRET-9" not in raw
    assert "OWNER-NOTE-7" not in raw
    # Structural visibility is present (no answer values for non-granted fields).
    assert partner_snap["fieldStates"]["device_no"]["visible"] is True
    assert partner_snap["fieldStates"]["device_no"]["editable"] is True
    assert partner_snap["fieldStates"]["carry_device"]["editable"] is False  # view-only grant


def test_stranger_and_reviewer_access(client, ready):
    did = ready["did"]
    # admin is neither owner nor granted -> denied.
    r = client.get(f"/api/collab/drafts/{did}", headers=ADMIN)
    assert r.status_code == 403
    # reviewer sees the full projection but cannot command.
    rv = snapshot(client, did, REVIEWER)
    assert rv["myAccess"]["kind"] == "reviewer"
    rcmd = command(client, did, REVIEWER, {"partner_note": "x"})
    assert rcmd.status_code == 403
    assert rcmd.json()["detail"]["code"] == "collab_forbidden"
    # List scoping.
    mine = {d["id"] for d in client.get("/api/collab/drafts", headers=CLERK).json()["drafts"]}
    partner_list = {d["id"] for d in client.get("/api/collab/drafts", headers=PARTNER).json()["drafts"]}
    admin_list = {d["id"] for d in client.get("/api/collab/drafts", headers=ADMIN).json()["drafts"]}
    review_list = {d["id"] for d in client.get("/api/collab/drafts", headers=REVIEWER).json()["drafts"]}
    assert did in mine and did in partner_list and did in review_list
    assert did not in admin_list


def test_grant_management_owner_only_and_validation(client, ready):
    did = ready["did"]
    r = client.put(f"/api/collab/drafts/{did}/grants/clerk2",
                   json={"editFields": ["partner_note"], "viewFields": []}, headers=PARTNER)
    assert r.status_code == 403
    # Unknown field in grant set -> 422.
    r2 = client.put(
        f"/api/collab/drafts/{did}/grants/clerk2",
        json={"editFields": ["partner_note", "ghost_field"], "viewFields": []},
        headers=CLERK,
    )
    assert r2.status_code == 422
    assert r2.json()["detail"]["code"] == "unknown_field"
    # Owner cannot grant to themselves.
    r3 = client.put(f"/api/collab/drafts/{did}/grants/clerk",
                    json={"editFields": ["owner_note"], "viewFields": []}, headers=CLERK)
    assert r3.status_code == 422
    assert r3.json()["detail"]["code"] == "owner_implicit"
    grants = client.get(f"/api/collab/drafts/{did}/grants", headers=CLERK).json()
    usernames = {g["username"] for g in grants["grants"]}
    assert "clerk2" in usernames


# ----------------------------------------------------------------- beat 1: independent notes


def test_two_clerks_edit_independent_fields(client, ready):
    did = ready["did"]
    r1 = command(client, did, CLERK, {"owner_note": "甲的独立说明"})
    assert r1.status_code == 200, r1.text
    assert r1.json()["status"] == "accepted"
    r2 = command(client, did, PARTNER, {"partner_note": "乙的独立说明"})
    assert r2.status_code == 200, r2.text
    assert r2.json()["revision"] == r1.json()["revision"] + 1

    owner = snapshot(client, did, CLERK)
    assert owner["projection"]["answers"]["owner_note"] == "甲的独立说明"
    assert owner["projection"]["answers"]["partner_note"] == "乙的独立说明"
    partner = snapshot(client, did, PARTNER)
    assert partner["projection"]["answers"]["partner_note"] == "乙的独立说明"
    assert "owner_note" not in partner["projection"]["answers"]


# ----------------------------------------------------------------- beat 2: same amount conflict


def test_same_amount_stale_revision_conflict_and_retry(client, ready):
    did = ready["did"]
    # ready: create r0, grant bumps to r1.
    r1 = command(client, did, CLERK, {"amount": "100.00"}, base=1)
    assert r1.status_code == 200, r1.text
    assert r1.json()["revision"] == 2

    # Partner still based on r1 (the grant revision, before the owner's amount commit).
    r_stale = command(client, did, PARTNER, {"amount": "200.00"}, base=1)
    assert r_stale.status_code == 409
    detail = r_stale.json()["detail"]
    assert detail["code"] == "revision_conflict"
    assert detail["currentRevision"] == 2
    # Stale command did not apply.
    assert snapshot(client, did, PARTNER)["projection"]["answers"]["amount"] == "100.00"

    # Rebase onto the current projection and retry with a fresh command.
    r_retry = command(client, did, PARTNER, {"amount": "200.00"})
    assert r_retry.status_code == 200, r_retry.text
    assert r_retry.json()["revision"] == 3
    final = snapshot(client, did, CLERK)
    assert final["projection"]["answers"]["amount"] == "200.00"


# ----------------------------------------------------------------- beat 3a: write device then hide


def test_write_device_no_then_hide_evicts_shared_value(client, ready):
    did = ready["did"]
    rw = command(client, did, PARTNER, {"device_no": "DEV-2026-001", "device_kind": "wheelchair"})
    assert rw.status_code == 200, rw.text
    assert rw.json()["evicted"] == []
    owner_before = snapshot(client, did, CLERK)
    assert owner_before["projection"]["answers"]["device_no"] == "DEV-2026-001"

    rh = command(client, did, CLERK, {"carry_device": False})
    assert rh.status_code == 200, rh.text
    evicted_ids = {e["fieldId"] for e in rh.json()["evicted"]}
    assert {"device_no", "device_kind"} <= evicted_ids
    reason = next(e["reason"] for e in rh.json()["evicted"] if e["fieldId"] == "device_no")
    assert "是否携带设备" in reason["text"]

    # Shared authoritative answers no longer contain the device number.
    owner_after = snapshot(client, did, CLERK)
    assert "device_no" not in owner_after["projection"]["answers"]
    assert "device_kind" not in owner_after["projection"]["answers"]
    assert owner_after["projection"]["answers"]["carry_device"] is False

    # Partner projection: field hidden + not editable, value gone.
    partner_after = snapshot(client, did, PARTNER)
    assert partner_after["fieldStates"]["device_no"]["visible"] is False
    assert partner_after["fieldStates"]["device_no"]["editable"] is False
    assert "device_no" not in partner_after["projection"]["answers"]

    # Audit timeline records the derived eviction.
    events = client.get(f"/api/collab/drafts/{did}/events", headers=CLERK).json()["events"]
    types = [e["type"] for e in events]
    assert "evict" in types
    evict_event = next(e for e in events if e["type"] == "evict")
    assert "device_no" in evict_event["fieldIds"]


# ----------------------------------------------------------------- beat 3b: hide then write


def test_hide_then_write_rejected_with_upstream_explanation(client):
    _cid, vid = collab_form_version(client)
    d = create_draft(client, vid, {"carry_device": False})
    did = d["id"]
    grant(client, did, STANDARD_EDIT, STANDARD_VIEW)

    r = command(client, did, PARTNER, {"device_no": "DEV-2026-002"})
    assert r.status_code == 409
    detail = r.json()["detail"]
    assert detail["code"] == "field_hidden_update_rejected"
    f0 = detail["fields"][0]
    assert f0["fieldId"] == "device_no"
    assert "是否携带设备" in f0["reason"]["text"]
    assert any(u["fieldId"] == "carry_device" for u in f0["reason"]["upstream"])

    # Rejected write never entered shared state.
    assert "device_no" not in snapshot(client, did, CLERK)["projection"]["answers"]

    # Duplicate request repeats the stored rejection (no second application).
    req_id_ = req_id("HIDE-WRITE")
    body = {"requestNo": req_id_, "baseRevision": snapshot(client, did, PARTNER)["revision"],
            "seenRevision": 0, "changes": {"device_no": "DEV-2026-002"}}
    r1 = client.post(f"/api/collab/drafts/{did}/commands", json=body, headers=PARTNER)
    assert r1.status_code == 409 and r1.json()["detail"]["code"] == "field_hidden_update_rejected"
    r2 = client.post(f"/api/collab/drafts/{did}/commands", json=body, headers=PARTNER)
    assert r2.status_code == 409
    assert r2.json()["detail"].get("replay") is True

    # Restore the upstream switch -> field visible -> the same write now accepted.
    rh = command(client, did, CLERK, {"carry_device": True})
    assert rh.status_code == 200, rh.text
    r3 = command(client, did, PARTNER, {"device_no": "DEV-2026-002", "device_kind": "other"})
    assert r3.status_code == 200, r3.text
    assert snapshot(client, did, CLERK)["projection"]["answers"]["device_no"] == "DEV-2026-002"


# ----------------------------------------------------------------- beat 4: revocation


def test_permission_revocation_midway(client, ready):
    did = ready["did"]
    assert command(client, did, PARTNER, {"partner_note": "乙先写一条"}).status_code == 200

    # Owner removes device_no from the partner's edit set (and drops carry view).
    grant(client, did, ["partner_note", "amount"], [])
    p_snap = snapshot(client, did, PARTNER)
    assert p_snap["myAccess"]["editFields"] == ["partner_note", "amount"]
    assert "device_no" not in p_snap["fieldStates"]

    r = command(client, did, PARTNER, {"device_no": "DEV-AFTER-REVOKE"})
    assert r.status_code == 403
    detail = r.json()["detail"]
    assert detail["code"] == "collab_forbidden"
    assert detail["deniedFields"] == ["device_no"]
    # Revoked command did not apply.
    assert "device_no" not in snapshot(client, did, CLERK)["projection"]["answers"]

    # Full revocation: reconnect snapshot is denied entirely.
    grant(client, did, [], [])
    assert client.get(f"/api/collab/drafts/{did}", headers=PARTNER).status_code == 403
    # A command from the revoked user is rejected at the access check (no base snapshot needed).
    cur_rev = snapshot(client, did, CLERK)["revision"]
    r2 = client.post(
        f"/api/collab/drafts/{did}/commands",
        json={"requestNo": req_id("REVOKED-CMD"), "baseRevision": cur_rev,
              "seenRevision": cur_rev, "changes": {"partner_note": "再写"}},
        headers=PARTNER,
    )
    assert r2.status_code == 403
    assert r2.json()["detail"]["code"] == "collab_access_denied"


# ----------------------------------------------------------------- types / idempotency


def test_command_type_and_unknown_field_rejected(client, ready):
    did = ready["did"]
    r = command(client, did, PARTNER, {"amount": "0.001"})
    assert r.status_code == 422
    assert r.json()["detail"]["code"] == "collab_field_type"
    assert any(e["code"] == "decimal_precision" for e in r.json()["detail"]["errors"])

    r2 = command(client, did, PARTNER, {"amount": "not-a-number"})
    assert r2.status_code == 422

    r3 = command(client, did, CLERK, {"carry_device": "yes"})
    assert r3.status_code == 422
    assert any(e["code"] == "bool_type" for e in r3.json()["detail"]["errors"])

    r4 = command(client, did, CLERK, {"totally_unknown": "x"})
    assert r4.status_code == 422
    assert r4.json()["detail"]["code"] == "unknown_field"


def test_command_request_idempotency_and_conflict(client, ready):
    did = ready["did"]
    request_no = req_id("IDEM")
    body = {"requestNo": request_no, "baseRevision": 1, "seenRevision": 1,
            "changes": {"owner_note": "幂等内容"}}
    r1 = client.post(f"/api/collab/drafts/{did}/commands", json=body, headers=CLERK)
    assert r1.status_code == 200, r1.text
    rev_after = r1.json()["revision"]
    r2 = client.post(f"/api/collab/drafts/{did}/commands", json=body, headers=CLERK)
    assert r2.status_code == 200
    assert r2.json()["replay"] is True
    assert r2.json()["revision"] == rev_after

    # Same request number, different fingerprint -> conflict, no double apply.
    body3 = {**body, "changes": {"owner_note": "不同内容"}}
    r3 = client.post(f"/api/collab/drafts/{did}/commands", json=body3, headers=CLERK)
    assert r3.status_code == 409
    assert r3.json()["detail"]["code"] == "request_conflict"
    assert snapshot(client, did, CLERK)["projection"]["answers"]["owner_note"] == "幂等内容"


# ----------------------------------------------------------------- audit redaction


def test_audit_timeline_explains_and_redacts(client, ready):
    did = ready["did"]
    command(client, did, CLERK, {"internal_note": "AUDIT-SECRET-55", "owner_note": "AUDIT-OWNER-1"})
    command(client, did, PARTNER, {"partner_note": "AUDIT-PARTNER-2"})
    # Force an eviction so the timeline contains an evict explanation.
    command(client, did, PARTNER, {"device_no": "DEV-AUDIT", "device_kind": "walker"})
    command(client, did, CLERK, {"carry_device": False})

    partner_events = client.get(f"/api/collab/drafts/{did}/events", headers=PARTNER).json()["events"]
    blob = json.dumps(partner_events, ensure_ascii=False)
    assert "AUDIT-SECRET-55" not in blob
    assert "AUDIT-OWNER-1" not in blob
    types = {e["type"] for e in partner_events}
    assert {"command_accepted", "evict", "grant_change"} <= types
    # Partner can still read their own accepted change explanation.
    accepted = [e for e in partner_events if e["type"] == "command_accepted"]
    assert any("AUDIT-PARTNER-2" in json.dumps(e["detail"], ensure_ascii=False) for e in accepted)

    owner_events = client.get(f"/api/collab/drafts/{did}/events", headers=CLERK).json()["events"]
    owner_blob = json.dumps(owner_events, ensure_ascii=False)
    assert "AUDIT-SECRET-55" in owner_blob  # owner sees full audit

    # Paging cursor works.
    first = client.get(f"/api/collab/drafts/{did}/events?limit=2", headers=CLERK).json()
    assert len(first["events"]) == 2
    second = client.get(
        f"/api/collab/drafts/{did}/events?afterSeq={first['nextSeq']}&limit=2", headers=CLERK
    ).json()
    assert all(e["seq"] > first["nextSeq"] for e in second["events"])


# ----------------------------------------------------------------- owner submit lock


def _fill_required_for_submit(client, ready):
    did = ready["did"]
    assert command(client, did, PARTNER, {"device_no": "DEV-SUBMIT-1", "device_kind": "wheelchair"}).status_code == 200
    assert command(client, did, CLERK, {"owner_note": "所有者说明", "amount": "88.50"}).status_code == 200
    return snapshot(client, did, CLERK)["revision"]


def test_owner_submit_revision_lock_rereview_and_success(client, ready):
    did = ready["did"]
    rev = _fill_required_for_submit(client, ready)

    # Stale submit based on an older revision -> forced re-review.
    stale = client.post(
        f"/api/collab/drafts/{did}/submit",
        json={"requestNo": req_id("SUB-STALE"), "expectedRevision": rev - 1},
        headers=CLERK,
    )
    assert stale.status_code == 409
    assert stale.json()["detail"]["code"] == "collab_review_required"
    assert stale.json()["detail"]["currentRevision"] == rev
    assert "snapshot" in stale.json()["detail"]

    # Correct revision -> success and a normal submission row.
    sub_no = req_id("SUB-OK")
    ok = client.post(
        f"/api/collab/drafts/{did}/submit",
        json={"requestNo": sub_no, "expectedRevision": rev},
        headers=CLERK,
    )
    assert ok.status_code == 200, ok.text
    body = ok.json()
    assert body["idempotentReplay"] is False
    assert body["effective"]["device_no"] == "DEV-SUBMIT-1"
    assert body["effective"]["carry_device"] is True
    sid = body["submissionId"]

    # Idempotent replay of the same submit request.
    replay = client.post(
        f"/api/collab/drafts/{did}/submit",
        json={"requestNo": sub_no, "expectedRevision": rev},
        headers=CLERK,
    )
    assert replay.status_code == 200
    assert replay.json()["idempotentReplay"] is True
    assert replay.json()["submissionId"] == sid

    # Submission is visible in the shared submission list/detail.
    listing = client.get(f"/api/submissions?form_id={ready['cid']}", headers=CLERK).json()["submissions"]
    assert any(s["id"] == sid for s in listing)
    detail = client.get(f"/api/submissions/{sid}", headers=REVIEWER).json()
    assert detail.get("collab_draft_id") == did

    # Draft is locked: further commands rejected.
    locked = command(client, did, CLERK, {"owner_note": "提交后再改"})
    assert locked.status_code == 409
    assert locked.json()["detail"]["code"] == "draft_closed"

    # A submit by the partner is owner-only.
    partner_sub = client.post(
        f"/api/collab/drafts/{did}/submit",
        json={"requestNo": req_id("SUB-P"), "expectedRevision": rev + 1},
        headers=PARTNER,
    )
    assert partner_sub.status_code == 403
    assert partner_sub.json()["detail"]["code"] == "owner_only"


def test_submit_requires_visible_required_fields(client, ready):
    did = ready["did"]
    # carry is true but device_no/device_kind missing -> required validation fails.
    rev = snapshot(client, did, CLERK)["revision"]
    r = client.post(
        f"/api/collab/drafts/{did}/submit",
        json={"requestNo": req_id("SUB-INVALID"), "expectedRevision": rev},
        headers=CLERK,
    )
    assert r.status_code == 422
    codes = {e["fieldId"] for e in r.json()["detail"]["errors"]}
    assert {"device_no", "device_kind"} <= codes
    # Draft stays open and can be completed then submitted.
    assert command(client, did, PARTNER, {"device_no": "DEV-FIX", "device_kind": "other"}).status_code == 200
    rev2 = snapshot(client, did, CLERK)["revision"]
    ok = client.post(
        f"/api/collab/drafts/{did}/submit",
        json={"requestNo": req_id("SUB-FIX"), "expectedRevision": rev2},
        headers=CLERK,
    )
    assert ok.status_code == 200, ok.text


def test_concurrent_owner_submits_serialize_one_wins(client, ready):
    from app.services import collab as collab_svc

    did = ready["did"]
    rev = _fill_required_for_submit(client, ready)
    user = {"username": "clerk", "displayName": "经办人甲 · 李填", "role": "filler"}

    outcomes = []

    def do_submit(i):
        try:
            res = collab_svc.submit_collab(did, f"RACE-SUB-{uuid.uuid4().hex[:10]}-{i}", rev, user)
            return ("ok", res["submissionId"])
        except Exception as e:  # HTTPException
            code = getattr(getattr(e, "detail", {}), "get", lambda *_: None)("code") if isinstance(getattr(e, "detail", None), dict) else None
            return ("err", code or str(e))

    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(do_submit, i) for i in range(2)]
        outcomes = [f.result() for f in futures]

    oks = [o for o in outcomes if o[0] == "ok"]
    errs = [o for o in outcomes if o[0] == "err"]
    assert len(oks) == 1, outcomes
    assert len(errs) == 1
    assert errs[0][1] == "collab_review_required", outcomes
    snap = snapshot(client, did, CLERK)
    assert snap["status"] == "submitted"
    assert snap["revision"] == rev + 1
