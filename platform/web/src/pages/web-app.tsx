import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useParams } from "react-router";
import { RefreshCw } from "lucide-react";
import { AppDataPanel } from "../components/app-data";
import { LivePane, type LoadSource, type SourceResult } from "../components/live-pane";
import { Button, Empty, Spinner, cx } from "../components/ui";
import { api } from "../lib/api";
import { useApi } from "../lib/use-api";
import type { WorkbenchPane } from "../lib/workbench-render";

export default function WebAppRoute() {
  const { slug = "" } = useParams();
  return <WebApp key={slug} slug={slug} />;
}

function WebApp({ slug }: { slug: string }) {
  const { t } = useTranslation();
  const { data: app, error, loading, reload } = useApi(() => api.webApp(slug));
  const [tab, setTab] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  const requests = useRef(new Map<string, Promise<SourceResult>>());
  // 同一面板的指标和表格可以共用一次查询。请求参数仍由服务端按组件位置读取。
  const load: LoadSource = (id, index, widget) => {
    const key = JSON.stringify([round, id, widget.source]);
    const existing = requests.current.get(key);
    if (existing) return existing;
    const promise = api.webAppSource(slug, id, index).finally(() => requests.current.delete(key));
    requests.current.set(key, promise);
    return promise;
  };

  if (loading) return <div className="flex justify-center py-24"><Spinner size={20} /></div>;
  if (error || !app) return <div className="mx-auto max-w-lg px-5 py-24 text-center" role="alert">
    <p className="mb-4">{error}</p>
    <Button onClick={reload}>{t("studio.refresh")}</Button>
  </div>;

  const panels = app.workbench?.panes.filter((p) => p.type === "panel") ?? [];
  const showData = app.tables && (tab === "" || !panels.length);
  const current = panels.find((p) => p.id === tab) ?? panels[0];
  const tabs = panels.map(({ id, title }) => ({ id, title }));
  if (app.tables) tabs.push({ id: "", title: t("appWeb.dataTab") });
  return (
    <main className="min-h-screen bg-neutral-50 px-3 py-5 sm:px-6 sm:py-9 dark:bg-background">
      <div className="mx-auto max-w-6xl space-y-5">
        <header className="flex items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight text-neutral-900">{app.title}</h1>
            <p className="mt-1 text-sm leading-6 text-neutral-600">{app.description}</p>
          </div>
          <Button variant="ghost" size="sm" onClick={() => setRound((r) => r + 1)}>
            <RefreshCw size={15} />{t("studio.refresh")}
          </Button>
        </header>
        {!app.web && <p className="text-sm text-amber-700">{t("appWeb.previewOnly")}</p>}
        {tabs.length > 1 && (
          <nav className="flex gap-5 overflow-x-auto border-b border-neutral-200">
            {tabs.map(({ id, title }) => {
              const active = showData ? !id : id === current?.id;
              return <button key={id} type="button" aria-pressed={active} onClick={() => setTab(id)}
                className={cx("border-b-2 px-1 pb-3 text-sm font-medium whitespace-nowrap",
                  active ? "border-brand-600 text-brand-700 dark:text-brand-300" : "border-transparent text-neutral-600 hover:text-neutral-900")}>
                {title}
              </button>;
            })}
          </nav>
        )}
        {showData ? <AppDataPanel key={round} slug={slug} /> : current ? (
          <LivePane key={current.id + ":" + round} mode="web" slug={slug} load={load}
            pane={current as unknown as WorkbenchPane} />
        ) : <Empty>{t("appWeb.noPanel")}</Empty>}
      </div>
    </main>
  );
}
