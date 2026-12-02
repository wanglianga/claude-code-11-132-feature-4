"""Local demo accounts (no external government system)."""
from fastapi import Depends, Header, HTTPException

ACCOUNTS = {
    "admin": {"name": "设计者 · 王设", "role": "designer", "password": "admin123"},
    "clerk": {"name": "经办人甲 · 李填", "role": "filler", "password": "clerk123"},
    "clerk2": {"name": "经办人乙 · 王协", "role": "filler", "password": "clerk2123"},
    "reviewer": {"name": "复核员 · 赵核", "role": "reviewer", "password": "review123"},
}


def current_user(x_user: str | None = Header(default=None, alias="X-User")) -> dict:
    name = x_user or "admin"
    if name not in ACCOUNTS:
        raise HTTPException(status_code=401, detail={"code": "auth", "message": "本地账号不存在"})
    acct = ACCOUNTS[name]
    return {"username": name, "displayName": acct["name"], "role": acct["role"]}


CurrentUser = Depends(current_user)
