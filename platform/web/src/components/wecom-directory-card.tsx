import { useEffect, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Loader2, PlugZap, RefreshCw, Users } from "lucide-react";
import {
  api,
  formatTime,
  type WeComDirectoryTestResult,
  type WeComSyncResult,
} from "../lib/api";
import { useStore } from "../lib/store";
import { useAction, useApi } from "../lib/use-api";
import { ErrorNote } from "./api-ui";
import { Badge, Button, Card, Field, Notice, PasswordInput, cx, inputCls } from "./ui";

/**
 * 企业微信全员个人号自动对齐卡片：
 * 同时挂载在「设置 → 登录与通讯录」与「设置 → IM 渠道 → 员工身份绑定」，
 * 支持免 CorpSecret 花名册 CSV 一键对齐与企微官方通讯录 API 每小时增量同步。
 */
export function WeComDirectoryCard({ onAligned }: { onAligned?: () => void }) {
  const { t } = useTranslation();
  const { notify } = useStore();
  const wecomDirApi = useApi(api.wecomDirectory);

  const [alignTab, setAlignTab] = useState<"roster" | "api">("roster");
  const [rosterCsv, setRosterCsv] = useState("");
  const [rosterAutoCreate, setRosterAutoCreate] = useState(false);
  const [rosterSyncDisable, setRosterSyncDisable] = useState(true);
  const [rosterSyncDepts, setRosterSyncDepts] = useState(false);
  const [alignResult, setAlignResult] = useState<WeComSyncResult | null>(null);
  const [alignErr, setAlignErr] = useState<string | null>(null);
  const alignAct = useAction();

  const [wcEnabled, setWcEnabled] = useState(false);
  const [wcCorpId, setWcCorpId] = useState("");
  const [wcSecret, setWcSecret] = useState("");
  const [wcApiBase, setWcApiBase] = useState("");
  const [wcAutoCreate, setWcAutoCreate] = useState(true);
  const [wcSyncDisable, setWcSyncDisable] = useState(true);
  const [wcSyncDepts, setWcSyncDepts] = useState(true);
  const [wcTestResult, setWcTestResult] = useState<WeComDirectoryTestResult | null>(null);
  const wcAct = useAction();

  useEffect(() => {
    const cfg = wecomDirApi.data?.config;
    if (!cfg) return;
    setWcEnabled(cfg.enabled);
    setWcCorpId(cfg.corp_id || "");
    setWcApiBase(cfg.api_base || "");
    setWcAutoCreate(cfg.auto_create);
    setWcSyncDisable(cfg.sync_disable);
    setWcSyncDepts(cfg.sync_departments);
  }, [wecomDirApi.data?.config]);

  const latestSyncResult = alignResult ?? wecomDirApi.data?.last ?? null;

  const submitRosterAlign = async (e: FormEvent) => {
    e.preventDefault();
    setAlignErr(null);
    if (!rosterCsv.trim()) {
      setAlignErr(t("im.bindings.autoAlign.csvLabel"));
      return;
    }
    const res = await alignAct.run(() =>
      api.alignIMBindings({
        platform: "wecom",
        csv: rosterCsv,
        auto_create: rosterAutoCreate,
        sync_disable: rosterSyncDisable,
        sync_departments: rosterSyncDepts,
      }),
    );
    if (!res.ok) {
      setAlignErr(res.error);
      return;
    }
    setAlignResult(res.value);
    notify(t("im.bindings.autoAlign.alignOk", { aligned: res.value.aligned }));
    wecomDirApi.reload();
    onAligned?.();
  };

  const saveWeComDir = async (e: FormEvent) => {
    e.preventDefault();
    setAlignErr(null);
    const res = await wcAct.run(() =>
      api.saveWeComDirectory({
        enabled: wcEnabled,
        corp_id: wcCorpId.trim(),
        ...(wcSecret.trim() ? { corp_secret: wcSecret.trim() } : {}),
        api_base: wcApiBase.trim(),
        auto_create: wcAutoCreate,
        sync_disable: wcSyncDisable,
        sync_departments: wcSyncDepts,
      }),
    );
    if (!res.ok) {
      setAlignErr(res.error);
      return;
    }
    setWcSecret("");
    notify(t("im.bindings.autoAlign.savedOk"));
    wecomDirApi.reload();
  };

  const testWeComDir = async () => {
    setAlignErr(null);
    const res = await wcAct.run(() =>
      api.testWeComDirectory({
        corp_id: wcCorpId.trim() || undefined,
        corp_secret: wcSecret.trim() || undefined,
        api_base: wcApiBase.trim() || undefined,
      }),
    );
    if (res.ok) {
      setWcTestResult(res.value);
      notify(res.value.ok ? (res.value.detail || t("im.channel.testOk")) : (res.value.error || t("im.channel.testFail")));
    } else {
      setWcTestResult({ ok: false, error: res.error });
      notify(res.error);
    }
  };

  const syncWeComDirNow = async () => {
    setAlignErr(null);
    const res = await wcAct.run(() => api.syncWeComDirectory());
    if (!res.ok) {
      setAlignErr(res.error);
      return;
    }
    setAlignResult(res.value);
    notify(res.value.ok ? t("im.bindings.autoAlign.syncOk", { aligned: res.value.aligned }) : (res.value.error || t("im.channel.testFail")));
    wecomDirApi.reload();
    onAligned?.();
  };

  return (
    <Card className="p-4 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-2.5 min-w-0">
          <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-emerald-500/12 text-emerald-700 ring-1 ring-inset ring-emerald-500/25 dark:text-emerald-300">
            <Users size={15} />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-semibold text-neutral-900">{t("im.bindings.autoAlign.title")}</h3>
              {latestSyncResult?.ok && (
                <Badge tone="green">
                  {t("im.bindings.autoAlign.lastSyncAt", { time: formatTime(latestSyncResult.at) })}
                </Badge>
              )}
            </div>
            <p className="mt-0.5 text-xs text-neutral-600">{t("im.bindings.autoAlign.desc")}</p>
          </div>
        </div>
        <div className="inline-flex rounded-lg border border-border bg-neutral-50 p-0.5 text-xs dark:bg-white/[0.04]">
          {(["roster", "api"] as const).map((m) => (
            <button
              key={m}
              type="button"
              onClick={() => { setAlignTab(m); setAlignErr(null); }}
              className={cx(
                "rounded-md px-2.5 py-1 font-medium transition-colors",
                alignTab === m ? "bg-white text-neutral-900 shadow-xs dark:bg-white/10 dark:text-white" : "text-neutral-500 hover:text-neutral-800",
              )}
            >
              {t(m === "roster" ? "im.bindings.autoAlign.tabRoster" : "im.bindings.autoAlign.tabApi")}
            </button>
          ))}
        </div>
      </div>

      {latestSyncResult && (
        <div className="grid gap-2 grid-cols-2 sm:grid-cols-5">
          {[
            { label: t("im.bindings.autoAlign.statRemote"), value: latestSyncResult.remote, tone: "text-neutral-900" },
            { label: t("im.bindings.autoAlign.statAligned"), value: latestSyncResult.aligned, tone: "text-emerald-700 dark:text-emerald-300" },
            { label: t("im.bindings.autoAlign.statCreated"), value: latestSyncResult.created, tone: "text-sky-700 dark:text-sky-300" },
            { label: t("im.bindings.autoAlign.statDisabled"), value: latestSyncResult.disabled?.length ?? 0, tone: "text-amber-700 dark:text-amber-300" },
            { label: t("im.bindings.autoAlign.statConflicts"), value: latestSyncResult.conflicts?.length ?? 0, tone: (latestSyncResult.conflicts?.length ?? 0) > 0 ? "text-rose-600" : "text-neutral-500" },
          ].map((s) => (
            <div key={s.label} className="rounded-lg border border-border bg-neutral-50/70 px-3 py-2 dark:bg-white/[0.03]">
              <div className="text-[11px] text-neutral-500">{s.label}</div>
              <div className={cx("mt-0.5 text-lg font-semibold tabular-nums", s.tone)}>{s.value}</div>
            </div>
          ))}
        </div>
      )}

      {latestSyncResult?.error && <ErrorNote>{latestSyncResult.error}</ErrorNote>}
      {(latestSyncResult?.conflicts?.length ?? 0) > 0 && (
        <Notice tone="warn" className="text-xs">
          <div className="font-medium">{t("im.bindings.autoAlign.statConflicts")}</div>
          <ul className="mt-1 list-disc pl-4 space-y-0.5">
            {latestSyncResult!.conflicts.slice(0, 8).map((c, idx) => <li key={idx}>{c}</li>)}
          </ul>
        </Notice>
      )}

      {alignTab === "roster" ? (
        <form onSubmit={submitRosterAlign} className="space-y-3">
          <Field label={t("im.bindings.autoAlign.csvLabel")}>
            <textarea
              rows={4}
              className={cx(inputCls, "font-mono text-xs leading-5 py-2")}
              value={rosterCsv}
              onChange={(e) => setRosterCsv(e.target.value)}
              placeholder={t("im.bindings.autoAlign.csvPlaceholder")}
            />
          </Field>
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-neutral-700 dark:text-neutral-300">
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={rosterAutoCreate} onChange={(e) => setRosterAutoCreate(e.target.checked)} />
              {t("im.bindings.autoAlign.autoCreate")}
            </label>
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={rosterSyncDisable} onChange={(e) => setRosterSyncDisable(e.target.checked)} />
              {t("im.bindings.autoAlign.syncDisable")}
            </label>
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={rosterSyncDepts} onChange={(e) => setRosterSyncDepts(e.target.checked)} />
              {t("im.bindings.autoAlign.syncDepts")}
            </label>
          </div>
          <div className="flex justify-end">
            <Button type="submit" size="sm" disabled={alignAct.busy}>
              {alignAct.busy ? <Loader2 size={14} className="animate-spin" /> : <Users size={14} />}
              {t("im.bindings.autoAlign.alignBtn")}
            </Button>
          </div>
        </form>
      ) : (
        <form onSubmit={saveWeComDir} className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={t("im.bindings.autoAlign.corpIdLabel")}>
              <input
                className={cx(inputCls, "font-mono")}
                value={wcCorpId}
                onChange={(e) => setWcCorpId(e.target.value)}
                placeholder={t("im.bindings.autoAlign.corpIdPlaceholder")}
              />
            </Field>
            <Field
              label={t("im.bindings.autoAlign.corpSecretLabel")}
              hint={wecomDirApi.data?.config?.secret_set && wecomDirApi.data?.config?.secret_hint
                ? t("im.drawer.secretKeepHint", { hint: wecomDirApi.data.config.secret_hint })
                : undefined}
            >
              <PasswordInput
                className={cx(inputCls, "font-mono")}
                value={wcSecret}
                onChange={(e) => setWcSecret(e.target.value)}
                placeholder={t("im.bindings.autoAlign.corpSecretPlaceholder")}
              />
            </Field>
          </div>
          <Field label={t("im.bindings.autoAlign.apiBaseLabel")}>
            <input
              className={cx(inputCls, "font-mono")}
              value={wcApiBase}
              onChange={(e) => setWcApiBase(e.target.value)}
              placeholder="https://qyapi.weixin.qq.com"
            />
          </Field>
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-neutral-700 dark:text-neutral-300">
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={wcEnabled} onChange={(e) => setWcEnabled(e.target.checked)} />
              {t("im.bindings.autoAlign.enabledLabel")}
            </label>
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={wcAutoCreate} onChange={(e) => setWcAutoCreate(e.target.checked)} />
              {t("im.bindings.autoAlign.autoCreate")}
            </label>
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={wcSyncDisable} onChange={(e) => setWcSyncDisable(e.target.checked)} />
              {t("im.bindings.autoAlign.syncDisable")}
            </label>
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={wcSyncDepts} onChange={(e) => setWcSyncDepts(e.target.checked)} />
              {t("im.bindings.autoAlign.syncDepts")}
            </label>
          </div>
          {wcTestResult && (
            <Notice tone={wcTestResult.ok ? "success" : "danger"} className="text-xs">
              {wcTestResult.ok ? wcTestResult.detail : wcTestResult.error}
            </Notice>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" size="sm" variant="secondary" disabled={wcAct.busy} onClick={() => void testWeComDir()}>
              <PlugZap size={13} />
              {t("im.bindings.autoAlign.testBtn")}
            </Button>
            <Button type="submit" size="sm" variant="secondary" disabled={wcAct.busy}>
              {t("im.bindings.autoAlign.saveBtn")}
            </Button>
            <Button type="button" size="sm" disabled={wcAct.busy} onClick={() => void syncWeComDirNow()}>
              {wcAct.busy ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />}
              {t("im.bindings.autoAlign.syncBtn")}
            </Button>
          </div>
        </form>
      )}
      {alignErr && <ErrorNote>{alignErr}</ErrorNote>}
    </Card>
  );
}
