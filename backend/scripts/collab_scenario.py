#!/usr/bin/env python3
"""Two-clerk joint-filling scenario over the live HTTP API (stdlib only).

Runs the exact four required beats against a running server:
  1. two clerks edit independent notes;
  2. both edit the same amount -> revision conflict -> rebase retry;
  3. write device number first, then hide the device option -> derived eviction;
     and hide first, then write -> rejection with upstream explanation + replay;
  4. owner revokes field grants mid-session -> commands blocked, projection shrinks;
  5. owner submit revision lock: stale submit is sent back for review, then the
     current-revision submit succeeds and replays idempotently.

Also asserts the projection privacy guarantee on every partner response:
values of fields clerk2 may not view (owner_note / internal_note) never appear.

Usage:
    python scripts/collab_scenario.py [BASE_URL]
Default BASE_URL=http://127.0.0.1:8000
Exit code 0 only when every assertion passes.
"""
from __future__ import annotations

import json
import sys
import uuid
import urllib.error
import urllib.request

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8000"

CLERK = "clerk"      # 经办人甲 / 草稿所有者
PARTNER = "clerk2"   # 经办人乙 / 被授权协办人

EDIT_STANDARD = ["partner_note", "amount", "device_no", "device_kind"]
VIEW_STANDARD = ["carry_device"]

checks: list[tuple[str, bool, str]] = []


def check(name: str, ok: bool, detail: str = ""):
    checks.append((name, bool(ok), detail))
    mark = "PASS" if ok else "FAIL"
    print(f"[{mark}] {name}" + (f" — {detail}" if detail else ""))
    if not ok:
        raise SystemExit(f"场景断言失败: {name} {detail}")


def call(method: str, path: str, user: str, body=None):
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    req = urllib.request.Request(
        BASE + path, data=data, method=method,
        headers={"Content-Type": "application/json", "X-User": user},
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            raw = resp.read().decode("utf-8")
            return resp.status, (json.loads(raw) if raw else {}), raw
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8")
        try:
            parsed = json.loads(raw)
        except json.JSONDecodeError:
            parsed = {}
        return e.code, parsed, raw


def rid(prefix: str) -> str:
    return f"{prefix}-{uuid.uuid4().hex[:12]}"


class Actor:
    def __init__(self, user: str):
        self.user = user

    def snap(self, did: str) -> dict:
        st, body, raw = call("GET", f"/api/collab/drafts/{did}", self.user)
        assert st == 200, f"snapshot {self.user} failed: {st} {raw}"
        body["_raw"] = raw
        return body

    def command(self, did: str, changes: dict, base: int | None = None,
                request_no: str | None = None) -> tuple[int, dict, str]:
        if base is None:
            base = self.snap(did)["revision"]
        return call("POST", f"/api/collab/drafts/{did}/commands", self.user, {
            "requestNo": request_no or rid("CMD"),
            "baseRevision": base,
            "seenRevision": base,
            "changes": changes,
        })

    def grant(self, did: str, target: str, edit: list[str], view: list[str]) -> dict:
        st, body, raw = call("PUT", f"/api/collab/drafts/{did}/grants/{target}", self.user,
                             {"editFields": edit, "viewFields": view})
        assert st == 200, f"grant failed: {st} {raw}"
        return body


def main():
    owner = Actor(CLERK)
    partner = Actor(PARTNER)

    st, meta, _ = call("GET", "/api/meta", CLERK)
    assert st == 200
    cid = meta["collabFormId"]
    st, form, _ = call("GET", f"/api/forms/{cid}", CLERK)
    vid = form["versions"][0]["id"]
    print(f"== 协作演示表单 {form['name']} version {vid[:8]} ==")

    secret = f"SECRET-{uuid.uuid4().hex[:8]}"
    st, created, raw = call("POST", "/api/collab/drafts", CLERK,
                             {"versionId": vid, "initialAnswers": {"carry_device": True,
                                                                    "internal_note": secret}})
    check("创建协作草稿（所有者 clerk，初始携带设备=是 + 所有者内部备注）", st == 201, f"status={st}")
    did = created["id"]
    print(f"   draft={did}")

    owner.grant(did, PARTNER, EDIT_STANDARD, VIEW_STANDARD)
    print("   已授予 clerk2：编辑 partner_note/amount/device_no/device_kind，查看 carry_device")

    # Privacy sentinel: every partner response must never contain the owner-only secret.
    def partner_clean(st: int, body: dict, raw: str, label: str):
        leak = secret in raw or "OWNER-ONLY-NOTE" in raw
        check(f"[{label}] clerk2 响应不含未授权字段值", not leak)

    # ---- Beat 1: independent notes ---------------------------------------
    st, b1, raw1 = owner.command(did, {"owner_note": "甲：独立说明A"})
    check("节拍1 所有者写 owner_note 被接受", st == 200 and b1["status"] == "accepted", f"r{b1.get('revision')}")

    st, b2, raw2 = partner.command(did, {"partner_note": "乙：独立说明B"})
    check("节拍1 协办写 partner_note 被接受（独立字段不互相阻塞）", st == 200, f"r{b2.get('revision')}")
    partner_clean(st, b2, raw2, "beat1-partner-cmd")
    psnap = partner.snap(did)
    partner_clean(200, psnap, psnap["_raw"], "beat1-partner-snapshot")
    check("节拍1 协办投影含自己的说明、不含 owner_note 值",
          psnap["projection"]["answers"].get("partner_note") == "乙：独立说明B"
          and "owner_note" not in psnap["projection"]["answers"])

    # ---- Beat 2: same amount conflict + retry ----------------------------
    rev_before = owner.snap(did)["revision"]
    st, b3, raw3 = owner.command(did, {"amount": "100.00"}, base=rev_before)
    check("节拍2 所有者先写金额 100.00", st == 200, f"r{b3.get('revision')}")
    stale_base = rev_before  # partner's screen was based on this revision
    st, b4, raw4 = partner.command(did, {"amount": "200.00"}, base=stale_base)
    check("节拍2 协办基于旧修订写同一金额 -> 409 revision_conflict",
          st == 409 and b4["detail"]["code"] == "revision_conflict",
          b4.get("detail", {}).get("code", ""))
    partner_clean(st, b4, raw4, "beat2-conflict")
    cur = partner.snap(did)["revision"]
    check("节拍2 冲突后协办看到当前金额仍是 100.00",
          partner.snap(did)["projection"]["answers"].get("amount") == "100.00")
    st, b5, raw5 = partner.command(did, {"amount": "200.00"}, base=cur)
    check("节拍2 协办按最新投影重试 -> 接受，金额=200.00",
          st == 200 and partner.snap(did)["projection"]["answers"].get("amount") == "200.00",
          f"r{b5.get('revision')}")
    partner_clean(st, b5, raw5, "beat2-retry")

    # ---- Beat 3a: write device no, then hide switch -> eviction -----------
    st, b6, raw6 = partner.command(did, {"device_no": "DEV-2026-001", "device_kind": "wheelchair"})
    check("节拍3a 协办在设备显示时写入编号/类别", st == 200, f"r{b6.get('revision')}")
    partner_clean(st, b6, raw6, "beat3a-write-device")
    rev_owner = owner.snap(did)["revision"]
    st, b7, raw7 = owner.command(did, {"carry_device": False}, base=rev_owner)
    evicted = {e["fieldId"] for e in b7.get("evicted", [])}
    check("节拍3a 所有者关闭设备选项 -> 命令接受并派生清退 device_no/device_kind",
          st == 200 and {"device_no", "device_kind"} <= evicted, f"evicted={sorted(evicted)}")
    owner_now = owner.snap(did)
    check("节拍3a 共享有效答案中设备编号已被移出",
          "device_no" not in owner_now["projection"]["answers"]
          and owner_now["projection"]["answers"].get("carry_device") is False)
    psnap = partner.snap(did)
    partner_clean(200, psnap, psnap["_raw"], "beat3a-partner-after-hide")
    check("节拍3a 协办投影中 device_no 隐藏且不可编辑、值已消失",
          psnap["fieldStates"]["device_no"]["visible"] is False
          and psnap["fieldStates"]["device_no"]["editable"] is False
          and "device_no" not in psnap["projection"]["answers"])
    check("节拍3a 清退原因解释引用上游“是否携带设备”",
          any("是否携带设备" in e["reason"]["text"] for e in b7.get("evicted", []) if e["fieldId"] == "device_no"))

    # ---- Beat 3b: hide first, then write -> reject + replay --------------
    hide_rev = partner.snap(did)["revision"]
    hide_req = rid("HIDE-WRITE")
    hide_body = {"requestNo": hide_req, "baseRevision": hide_rev, "seenRevision": hide_rev,
                 "changes": {"device_no": "DEV-2026-002"}}
    st, b8, raw8 = call("POST", f"/api/collab/drafts/{did}/commands", PARTNER, hide_body)
    check("节拍3b 隐藏状态下写设备编号 -> 409 field_hidden_update_rejected 并解释上游",
          st == 409 and b8["detail"]["code"] == "field_hidden_update_rejected"
          and "是否携带设备" in b8["detail"]["fields"][0]["reason"]["text"],
          b8.get("detail", {}).get("code", ""))
    partner_clean(st, b8, raw8, "beat3b-reject")
    st, b8b, _ = call("POST", f"/api/collab/drafts/{did}/commands", PARTNER, hide_body)
    check("节拍3b 同一请求号重放 -> 返回同一拒绝（不二次应用）",
          st == 409 and b8b["detail"].get("replay") is True)
    rev_owner = owner.snap(did)["revision"]
    st, b9, _ = owner.command(did, {"carry_device": True}, base=rev_owner)
    check("节拍3b 所有者恢复设备选项显示", st == 200)
    st, b10, raw10 = partner.command(did, {"device_no": "DEV-2026-002", "device_kind": "other"})
    check("节拍3b 恢复显示后协办写编号成功", st == 200, f"r{b10.get('revision')}")
    partner_clean(st, b10, raw10, "beat3b-restored-write")

    # ---- Beat 4: permission mid-way revocation ----------------------------
    owner.grant(did, PARTNER, ["partner_note", "amount"], [])
    psnap = partner.snap(did)
    check("节拍4 所有者收回 device_no 编辑权 -> 协办投影字段集合收缩",
          psnap["myAccess"]["editFields"] == ["partner_note", "amount"]
          and "device_no" not in psnap["fieldStates"])
    cur = owner.snap(did)["revision"]
    st, b11, raw11 = call("POST", f"/api/collab/drafts/{did}/commands", PARTNER, {
        "requestNo": rid("REVOKED-WRITE"), "baseRevision": cur, "seenRevision": cur,
        "changes": {"device_no": "DEV-AFTER-REVOKE"}})
    check("节拍4 被撤权字段的命令 -> 403 collab_forbidden",
          st == 403 and b11["detail"]["code"] == "collab_forbidden"
          and b11["detail"].get("deniedFields") == ["device_no"])
    partner_clean(st, b11, raw11, "beat4-revoked-command")
    owner.grant(did, PARTNER, [], [])
    st, _b, raw = call("GET", f"/api/collab/drafts/{did}", PARTNER)
    check("节拍4 全部权限撤回后断线重连拿不到投影 -> 403", st == 403)
    check("节拍4 撤回后响应仍无所有者机密", secret not in raw)

    # Re-grant so the owner can still demonstrate the submit flow with the partner data.
    owner.grant(did, PARTNER, EDIT_STANDARD, VIEW_STANDARD)

    # ---- Audit timeline + redaction --------------------------------------
    st, ev, raw_ev = call("GET", f"/api/collab/drafts/{did}/events?limit=300", PARTNER)
    check("审阅时间线（协办视角）可读取且含接受/拒绝/清退/授权事件",
          st == 200 and {"command_accepted", "command_rejected", "evict", "grant_change"}
          <= {e["type"] for e in ev["events"]})
    check("审阅时间线不泄露未授权的所有者内部值", secret not in raw_ev)
    st, evo, raw_evo = call("GET", f"/api/collab/drafts/{did}/events?limit=300", CLERK)
    owner_snap_final = owner.snap(did)
    check("所有者审阅时间线包含完整事件与自己写入的值",
          st == 200 and "甲：独立说明A" in raw_evo
          and owner_snap_final["projection"]["answers"].get("internal_note") == secret)

    # ---- Beat 5: owner submit revision lock -------------------------------
    rev = owner.snap(did)["revision"]
    st, s1, raw_s1 = call("POST", f"/api/collab/drafts/{did}/submit", CLERK, {
        "requestNo": rid("SUB-STALE"), "expectedRevision": rev - 1})
    check("节拍5 所有者旧修订提交 -> 409 collab_review_required 退回复核",
          st == 409 and s1["detail"]["code"] == "collab_review_required"
          and s1["detail"]["currentRevision"] == rev,
          f"current={s1.get('detail', {}).get('currentRevision')}")
    sub_no = rid("SUB-OK")
    st, s2, raw_s2 = call("POST", f"/api/collab/drafts/{did}/submit", CLERK, {
        "requestNo": sub_no, "expectedRevision": rev})
    check("节拍5 所有者按当前修订正式提交成功，有效答案含设备编号",
          st == 200 and s2.get("effective", {}).get("device_no") == "DEV-2026-002"
          and s2["effective"].get("carry_device") is True, f"status={st}")
    sid = s2.get("submissionId")
    st, s3, _ = call("POST", f"/api/collab/drafts/{did}/submit", CLERK, {
        "requestNo": sub_no, "expectedRevision": rev})
    check("节拍5 同一提交请求号重放 -> 同一 submissionId",
          st == 200 and s3.get("idempotentReplay") is True and s3.get("submissionId") == sid)
    st, listing, _ = call("GET", f"/api/submissions?form_id={cid}", CLERK)
    check("节拍5 正式提交出现在提交列表", st == 200 and any(x["id"] == sid for x in listing["submissions"]))
    st, closed, _ = owner.command(did, {"owner_note": "提交后再改"})
    check("节拍5 提交后草稿锁定，命令被拒绝 draft_closed",
          st == 409 and closed["detail"]["code"] == "draft_closed")

    print("\n================ 场景全部通过 ================")
    print(f"draft={did}  submission={sid}  checks={len(checks)}")
    print("SCENARIO_OK")


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception as e:  # noqa: BLE001
        print(f"SCENARIO_ERROR: {type(e).__name__}: {e}")
        sys.exit(2)
