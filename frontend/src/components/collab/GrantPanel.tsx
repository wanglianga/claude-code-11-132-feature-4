import { useEffect, useMemo, useState } from "react";
import { api, ApiError } from "../../api";
import type { Account, CollabGrant, CollabSnapshot } from "../../types";
import { useToast } from "../Toast";

type AccessLevel = "none" | "view" | "edit";

function levelOf(g: CollabGrant | undefined, fid: string): AccessLevel {
  if (g?.editFields?.includes(fid)) return "edit";
  if (g?.viewFields?.includes(fid)) return "view";
  return "none";
}

/**
 * Owner-only field-set grant editor. For each local account (except the owner)
 * and each form field the owner can choose 无 / 查看 / 编辑. Saving writes the
 * edit and view field sets through the server; the server bumps the draft
 * revision and records a grant_change audit event.
 */
export function GrantPanel({
  snap,
  onChanged,
}: {
  snap: CollabSnapshot;
  onChanged: () => void;
}) {
  const toast = useToast();
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [grants, setGrants] = useState<CollabGrant[]>([]);
  const [loading, setLoading] = useState(true);
  const [savingUser, setSavingUser] = useState<string | null>(null);
  // Draft selection: username -> fieldId -> level
  const [draft, setDraft] = useState<Record<string, Record<string, AccessLevel>>>({});

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const [accs, g] = await Promise.all([api.accounts(), api.collab.grants(snap.id)]);
        if (!alive) return;
        setAccounts(accs.accounts);
        setGrants(g.grants);
        const d: Record<string, Record<string, AccessLevel>> = {};
        for (const a of accs.accounts) {
          if (a.username === snap.owner) continue;
          const gRow = g.grants.find((x) => x.username === a.username);
          d[a.username] = {};
          for (const f of snap.definition.fields) d[a.username][f.id] = levelOf(gRow, f.id);
        }
        setDraft(d);
      } catch (e) {
        toast.push((e as Error).message, "err");
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [snap.id, snap.owner, snap.definition.fields, toast]);

  const targets = useMemo(
    () => accounts.filter((a) => a.username !== snap.owner),
    [accounts, snap.owner],
  );
  const fields = useMemo(
    () => [...snap.definition.fields].sort((a, b) => a.position - b.position),
    [snap.definition.fields],
  );

  const setLevel = (user: string, fid: string, level: AccessLevel) => {
    setDraft((prev) => ({ ...prev, [user]: { ...prev[user], [fid]: level } }));
  };

  const save = async (user: string) => {
    const sel = draft[user] ?? {};
    const editFields = fields.filter((f) => sel[f.id] === "edit").map((f) => f.id);
    const viewFields = fields.filter((f) => sel[f.id] === "view").map((f) => f.id);
    setSavingUser(user);
    try {
      await api.collab.putGrant(snap.id, user, { editFields, viewFields });
      toast.push(`已更新 ${user} 的字段权限（修订 r${snap.revision + 1}）`, "ok");
      const g = await api.collab.grants(snap.id);
      setGrants(g.grants);
      onChanged();
    } catch (e) {
      const ae = e as ApiError;
      toast.push(ae.message || "授权保存失败", "err");
    } finally {
      setSavingUser(null);
    }
  };

  if (loading) {
    return (
      <div className="card">
        <div className="card-body small faint">加载授权清单…</div>
      </div>
    );
  }

  return (
    <div className="card grant-panel">
      <div className="card-head">
        <h3>字段权限授予（所有者）</h3>
        <span className="chip accent" style={{ marginLeft: "auto" }}>
          当前修订 r{snap.revision}
        </span>
      </div>
      <div className="card-body" style={{ paddingTop: 10 }}>
        <p className="hint" style={{ marginTop: 0 }}>
          按字段集合授予：<strong>编辑</strong> 隐含查看；<strong>查看</strong> 只读且值会下发到该协作者的投影；
          <strong>无</strong> 的字段值不会离开服务端（不是浏览器遮罩）。撤回后对方待发命令立即失效，重连只拿到新投影。
        </p>
        <div className="grant-table-wrap">
          <table className="grant-table">
            <thead>
              <tr>
                <th className="grant-user-col">协作者 / 字段</th>
                {fields.map((f) => (
                  <th key={f.id} title={f.id} className="grant-field-col">
                    <span className="grant-field-label">{f.label}</span>
                    <span className="mono faint grant-field-id">{f.id}</span>
                  </th>
                ))}
                <th className="grant-action-col" />
              </tr>
            </thead>
            <tbody>
              {targets.map((a) => {
                const gRow = grants.find((x) => x.username === a.username);
                const current = draft[a.username] ?? {};
                return (
                  <tr key={a.username}>
                    <td className="grant-user-cell">
                      <strong>{a.displayName}</strong>
                      <div className="small faint mono">{a.username} · {a.role === "filler" ? "填写员" : a.role}</div>
                      {gRow && (gRow.editFields.length + gRow.viewFields.length > 0) && (
                        <span className="chip ok" style={{ marginTop: 4 }}>
                          已授权 {new Set([...gRow.editFields, ...gRow.viewFields]).size} 字段
                        </span>
                      )}
                      {gRow && gRow.editFields.length === 0 && gRow.viewFields.length === 0 && (
                        <span className="chip danger" style={{ marginTop: 4 }}>已全部撤回</span>
                      )}
                    </td>
                    {fields.map((f) => {
                      const level = current[f.id] ?? "none";
                      return (
                        <td key={f.id} className="grant-field-cell">
                          <select
                            className={`grant-select level-${level}`}
                            value={level}
                            onChange={(e) => setLevel(a.username, f.id, e.target.value as AccessLevel)}
                          >
                            <option value="none">无</option>
                            <option value="view">查看</option>
                            <option value="edit">编辑</option>
                          </select>
                        </td>
                      );
                    })}
                    <td className="grant-action-cell">
                      <button
                        className="btn sm primary"
                        disabled={savingUser === a.username || snap.status !== "open"}
                        onClick={() => save(a.username)}
                      >
                        {savingUser === a.username ? <span className="spinner" /> : "保存授权"}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
