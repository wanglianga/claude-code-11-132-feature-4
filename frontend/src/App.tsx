import { useEffect, useMemo, useState } from "react";
import { api, currentUser, setCurrentUser } from "./api";
import type { Account } from "./types";
import { useHashRoute, Link } from "./router";
import { ToastProvider } from "./components/Toast";
import { HomePage } from "./pages/HomePage";
import { DesignerPage } from "./pages/DesignerPage";
import { FillPage } from "./pages/FillPage";
import { CollabPage } from "./pages/CollabPage";
import { SubmissionsPage } from "./pages/SubmissionsPage";
import { LabPage } from "./pages/LabPage";

interface Parsed {
  page: string;
  param?: string;
}

function parseHash(hash: string): Parsed {
  const raw = hash.replace(/^#\/?/, "");
  const clean = raw.split("?")[0];
  const [page, param] = clean.split("/");
  return { page: page || "home", param };
}

export default function App() {
  const hash = useHashRoute();
  const route = useMemo(() => parseHash(hash), [hash]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [user, setUser] = useState(currentUser());
  const [me, setMe] = useState<{ displayName: string; role: string } | null>(null);
  const [meta, setMeta] = useState<{ agency: string; noticeNo: string } | null>(null);

  useEffect(() => {
    api.accounts().then((r) => setAccounts(r.accounts)).catch(() => {});
    api.meta().then(setMeta).catch(() => {});
  }, []);

  useEffect(() => {
    api.me().then(setMe).catch(() => setMe(null));
  }, [user]);

  const switchUser = (u: string) => {
    setCurrentUser(u);
    setUser(u);
    // remount pages that cache per-user data
    window.location.reload();
  };

  const nav: { key: string; label: string; href: string; glyph: string; hint?: string }[] = [
    { key: "home", label: "总览", href: "#/", glyph: "◈" },
    { key: "design", label: "设计", href: "#/design", glyph: "✎", hint: "发布版本" },
    { key: "fill", label: "填写", href: "#/fill", glyph: "▤" },
    { key: "collab", label: "多人协作", href: "#/collab", glyph: "协", hint: "字段分权" },
    { key: "submissions", label: "提交列表", href: "#/submissions", glyph: "☰" },
    { key: "lab", label: "验证实验室", href: "#/lab", glyph: "⚗" },
  ];

  const activeKey =
    route.page === "design" || route.page === "fill" || route.page === "collab" ||
    route.page === "submissions" || route.page === "lab"
      ? route.page
      : "home";

  return (
    <ToastProvider>
      <div className="app">
        <aside className="rail">
          <div className="brand">
            <div className="brand-mark">登</div>
            <div>
              <div className="brand-name">条件登记表</div>
              <div className="brand-sub">设计与填写平台</div>
            </div>
          </div>

          <nav className="nav">
            <div className="nav-label">工作台</div>
            {nav.map((n) => (
              <Link key={n.key} href={n.href} className={`nav-item ${activeKey === n.key ? "active" : ""}`}>
                <span className="nav-glyph">{n.glyph}</span>
                {n.label}
                {n.hint && <small>{n.hint}</small>}
              </Link>
            ))}
          </nav>

          <div className="rail-foot">
            <div className="user-card">
              <div className="u-name">{me?.displayName ?? "—"}</div>
              <div className="u-role">{me?.role === "designer" ? "设计者" : me?.role === "filler" ? "填写员" : me?.role === "reviewer" ? "复核员" : "未登录"}</div>
              <div className="account-switch">
                <select value={user} onChange={(e) => switchUser(e.target.value)}>
                  {accounts.map((a) => (
                    <option key={a.username} value={a.username}>
                      {a.displayName}（{a.username}）
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </div>
        </aside>

        <div className="main">
          <header className="topbar">
            <div className="crumbs">
              <span>虚构示例</span>
              <span className="faint">/</span>
              <strong>
                {activeKey === "home" && "总览"}
                {activeKey === "design" && "设计登记表"}
                {activeKey === "fill" && "填写登记表"}
                {activeKey === "collab" && "多人协作填写"}
                {activeKey === "submissions" && "提交列表"}
                {activeKey === "lab" && "验证实验室"}
              </strong>
            </div>
            <div className="spacer" />
            <span className="notice-chip">{meta?.agency ?? "虚构示例登记处"} · {meta?.noticeNo ?? ""}</span>
          </header>
          <main>
            {route.page === "design" && route.param ? (
              <DesignerPage formId={route.param} />
            ) : route.page === "design" ? (
              <DesignLanding />
            ) : route.page === "fill" && route.param ? (
              <FillPage formId={route.param} />
            ) : route.page === "fill" ? (
              <FillLanding />
            ) : route.page === "collab" ? (
              <CollabPage param={route.param} />
            ) : route.page === "submissions" ? (
              <SubmissionsPage />
            ) : route.page === "lab" ? (
              <LabPage />
            ) : (
              <HomePage />
            )}
          </main>
        </div>
      </div>
    </ToastProvider>
  );
}

function DesignLanding() {
  const [forms, setForms] = useState<{ id: string; name: string }[]>([]);
  const [meta, setMeta] = useState<{ sampleFormId: string } | null>(null);
  useEffect(() => {
    api.forms().then((r) => setForms(r.forms)).catch(() => {});
    api.meta().then(setMeta).catch(() => {});
  }, []);
  if (meta && forms.some((f) => f.id === meta.sampleFormId)) {
    window.location.hash = `#/design/${meta.sampleFormId}`;
  }
  return (
    <div className="page">
      <div className="card card-pad">
        <h2 className="page-title" style={{ fontSize: 18 }}>选择要设计的登记表</h2>
        <div className="stack" style={{ marginTop: 12 }}>
          {forms.map((f) => (
            <Link key={f.id} className="btn" href={`#/design/${f.id}`}>{f.name}</Link>
          ))}
        </div>
      </div>
    </div>
  );
}

function FillLanding() {
  const [forms, setForms] = useState<{ id: string; name: string; versionCount: number }[]>([]);
  const [meta, setMeta] = useState<{ sampleFormId: string } | null>(null);
  useEffect(() => {
    api.forms().then((r) => setForms(r.forms)).catch(() => {});
    api.meta().then(setMeta).catch(() => {});
  }, []);
  const sample = forms.find((f) => meta && f.id === meta.sampleFormId);
  if (sample) window.location.hash = `#/fill/${sample.id}`;
  return (
    <div className="page">
      <div className="card card-pad">
        <h2 className="page-title" style={{ fontSize: 18 }}>选择要填写的登记表</h2>
        <div className="stack" style={{ marginTop: 12 }}>
          {forms.filter((f) => f.versionCount > 0).map((f) => (
            <Link key={f.id} className="btn" href={`#/fill/${f.id}`}>{f.name}</Link>
          ))}
        </div>
      </div>
    </div>
  );
}
