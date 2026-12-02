"""Fictional registration sample: household assistive-device registry."""
import uuid

HOUSEHOLD_FORM_ID = uuid.UUID("00000000-0000-4000-8000-000000000001")

HOUSEHOLD_FIELDS = [
    {
        "id": "carry_device",
        "label": "是否携带设备",
        "position": 0,
        "type": "boolean",
        "required": True,
        "condition": None,
    },
    {
        "id": "device_no",
        "label": "设备编号",
        "position": 1,
        "type": "text",
        "required": True,
        "condition": {"kind": "equals", "fieldId": "carry_device", "operand": True},
    },
    {
        "id": "device_kind",
        "label": "设备类别",
        "position": 2,
        "type": "single_select",
        "required": True,
        "condition": {"kind": "equals", "fieldId": "carry_device", "operand": True},
        "options": [
            {"value": "wheelchair", "label": "轮椅"},
            {"value": "walker", "label": "助行器"},
            {"value": "other", "label": "其他"},
        ],
    },
    {
        "id": "quantity",
        "label": "设备数量",
        "position": 3,
        "type": "decimal",
        "required": False,
        "scale": 0,
        "condition": None,
    },
    {
        "id": "subsidy_amount",
        "label": "申请补贴金额（元，两位小数）",
        "position": 4,
        "type": "decimal",
        "required": False,
        "scale": 2,
        "condition": {"kind": "num", "fieldId": "quantity", "op": "gt", "operand": "0"},
    },
    {
        "id": "needs_delivery",
        "label": "是否需要送货上门",
        "position": 5,
        "type": "boolean",
        "required": True,
        "condition": {
            "kind": "and",
            "items": [
                {"kind": "equals", "fieldId": "carry_device", "operand": True},
                {"kind": "num", "fieldId": "quantity", "op": "ge", "operand": "1"},
            ],
        },
    },
    {
        "id": "contact_note",
        "label": "备注",
        "position": 6,
        "type": "text",
        "required": False,
        "condition": None,
    },
    {
        "id": "emergency_contact",
        "label": "紧急联系人电话（仅在不携带设备时需要）",
        "position": 7,
        "type": "text",
        "required": True,
        "condition": {
            "kind": "and",
            "items": [
                {"kind": "not", "item": {"kind": "equals", "fieldId": "carry_device", "operand": True}},
                {"kind": "isEmpty", "fieldId": "contact_note"},
            ],
        },
    },
]


def sample_definition():
    return {
        "schemaVersion": 1,
        "fields": HOUSEHOLD_FIELDS,
    }


# ---------------------------------------------------------------------------
# Dedicated two-clerk collaboration demo form (scalar fields only).
# It exercises exactly the four required beats:
#   1. two independent free-text notes (owner_note / partner_note),
#   2. one shared decimal amount both clerks may edit (same-field conflict),
#   3. the device switch + device-no collision (hide vs in-flight write),
#   4. an owner-only internal note that must never reach a granted clerk.
# ---------------------------------------------------------------------------

COLLAB_FORM_ID = uuid.UUID("00000000-0000-4000-8000-000000000002")

COLLAB_FIELDS = [
    {
        "id": "owner_note",
        "label": "经办人甲说明（草稿所有者）",
        "position": 0,
        "type": "text",
        "required": False,
        "condition": None,
    },
    {
        "id": "partner_note",
        "label": "经办人乙说明（协办字段）",
        "position": 1,
        "type": "text",
        "required": False,
        "condition": None,
    },
    {
        "id": "amount",
        "label": "登记金额（元，两位小数）",
        "position": 2,
        "type": "decimal",
        "required": False,
        "scale": 2,
        "condition": None,
    },
    {
        "id": "carry_device",
        "label": "是否携带设备（设备选项）",
        "position": 3,
        "type": "boolean",
        "required": True,
        "condition": None,
    },
    {
        "id": "device_no",
        "label": "设备编号",
        "position": 4,
        "type": "text",
        "required": True,
        "condition": {"kind": "equals", "fieldId": "carry_device", "operand": True},
    },
    {
        "id": "device_kind",
        "label": "设备类别",
        "position": 5,
        "type": "single_select",
        "required": True,
        "condition": {"kind": "equals", "fieldId": "carry_device", "operand": True},
        "options": [
            {"value": "wheelchair", "label": "轮椅"},
            {"value": "walker", "label": "助行器"},
            {"value": "other", "label": "其他"},
        ],
    },
    {
        "id": "partner_phone",
        "label": "协办人联系电话",
        "position": 6,
        "type": "text",
        "required": False,
        "condition": None,
    },
    {
        "id": "internal_note",
        "label": "内部备注（仅草稿所有者可见）",
        "position": 7,
        "type": "text",
        "required": False,
        "condition": None,
    },
]


def collab_sample_definition():
    return {
        "schemaVersion": 1,
        "fields": COLLAB_FIELDS,
    }


def seed_reference_data(conn):
    """2025 fictional demo reference manifest."""
    return {
        "agency": "虚构示例登记处（非真实政务系统）",
        "noticeNo": "XJ-2026-0001",
        "items": [
            {"code": "wheelchair", "name": "标准轮椅", "unit": "台"},
            {"code": "walker", "name": "助行器", "unit": "台"},
        ],
    }
