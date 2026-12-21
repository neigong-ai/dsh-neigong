import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import {
  CheckCircle2,
  Link2,
  Loader2,
  MessageSquare,
  PlugZap,
  Plus,
  RefreshCw,
  Send,
  Settings2,
  ShieldCheck,
  Trash2,
  Unlink,
  Wifi,
  WifiOff,
} from "lucide-react";
import {
  api,
  formatTime,
  type IMChannel,
  type IMChannelConfig,
  type IMChannelPayload,
  type IMPlatform,
  type IMTestResult,
} from "../../lib/api";
import { useStore } from "../../lib/store";
import { useConfirm } from "../../lib/confirm";
import { useAction, useApi } from "../../lib/use-api";
import { ErrorNote, LoadState } from "../../components/api-ui";
import { Drawer } from "../../components/drawer";
import { Combobox } from "../../components/pickers";
import { WeComDirectoryCard } from "../../components/wecom-directory-card";
import { Badge, Button, Card, Empty, Field, Notice, PageHeader, PasswordInput, ToggleRow, cx, inputCls, type Tone } from "../../components/ui";

const PLATFORMS: {
  id: IMPlatform;
  accent: string;
  badgeText: string;
}[] = [
  { id: "feishu", accent: "bg-sky-500/12 text-sky-700 ring-sky-500/25 dark:text-sky-300", badgeText: "飞" },
  { id: "dingtalk", accent: "bg-blue-500/12 text-blue-700 ring-blue-500/25 dark:text-blue-300", badgeText: "钉" },
  { id: "wecom", accent: "bg-emerald-500/12 text-emerald-700 ring-emerald-500/25 dark:text-emerald-300", badgeText: "企" },
];

const STATUS_TONE: Record<IMChannel["status"], Tone> = {
  connected: "green",
  connecting: "amber",
  standby: "brand",
  disconnected: "slate",
  error: "red",
};

interface DraftState {
  editingId: number | null;
  platform: IMPlatform;
  name: string;
  enabled: boolean;
  primaryId: string;
  secret: string;
  secretHint: string;
  robotCode: string;
  defaultAppSlug: string;
  defaultModel: string;
  allowGroup: boolean;
  groupReadOnly: boolean;
  allowSelfBind: boolean;
  streamReply: boolean;
  apiBase: string;
  wsUrl: string;
}

function emptyDraft(platform: IMPlatform, defaultName: string): DraftState {
  return {
    editingId: null,
    platform,
    name: defaultName,
    enabled: true,
    primaryId: "",
    secret: "",
    secretHint: "",
    robotCode: "",
    defaultAppSlug: "",
    defaultModel: "",
    allowGroup: true,
    groupReadOnly: true,
    allowSelfBind: true,
    streamReply: true,
    apiBase: "",
    wsUrl: "",
  };
}

function draftFromChannel(ch: IMChannel): DraftState {
  const cfg: IMChannelConfig = ch.config ?? {};
  return {
    editingId: ch.id,
    platform: ch.platform,
    name: ch.name,
    enabled: ch.enabled,
    primaryId: ch.primary_id || "",
    secret: "",
    secretHint: ch.secret_hint || "",
    robotCode: ch.robot_code || "",
    defaultAppSlug: cfg.default_app_slug || "",
    defaultModel: cfg.default_model || "",
    allowGroup: cfg.allow_group ?? true,
    groupReadOnly: cfg.group_readonly_only ?? true,
    allowSelfBind: cfg.allow_self_bind ?? true,
    streamReply: cfg.stream_reply ?? true,
    apiBase: cfg.api_base || "",
    wsUrl: cfg.ws_url || "",
  };
}

function payloadFromDraft(d: DraftState): IMChannelPayload {
  const config: IMChannelConfig = {
    default_app_slug: d.defaultAppSlug.trim() || undefined,
    default_model: d.defaultModel.trim() || undefined,
    allow_group: d.allowGroup,
    group_readonly_only: d.groupReadOnly,
    allow_self_bind: d.allowSelfBind,
    stream_reply: d.streamReply,
    api_base: d.apiBase.trim() || undefined,
    ws_url: d.wsUrl.trim() || undefined,
  };
  const body: IMChannelPayload = {
    platform: d.platform,
    name: d.name.trim(),
    enabled: d.enabled,
    mode: "longconn",
    config,
  };
  if (d.platform === "feishu") {
    body.app_id = d.primaryId.trim();
    if (d.secret.trim()) body.app_secret = d.secret.trim();
  } else if (d.platform === "dingtalk") {
    body.client_id = d.primaryId.trim();
    if (d.secret.trim()) body.client_secret = d.secret.trim();
    if (d.robotCode.trim()) body.robot_code = d.robotCode.trim();
  } else if (d.platform === "wecom") {
    body.bot_id = d.primaryId.trim();
    if (d.secret.trim()) body.secret = d.secret.trim();
  }
  return body;
}

export default function AdminIMChannels() {
  const { t } = useTranslation();
  const { notify } = useStore();
  const confirm = useConfirm();
  const [tab, setTab] = useState<"channels" | "bindings">("channels");

  const channelsApi = useApi(api.imChannels);
  const bindingsApi = useApi(() => api.imBindings());
  const usersApi = useApi(() => api.users());

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [draft, setDraft] = useState<DraftState>(() => emptyDraft("feishu", ""));
  const [saveErr, setSaveErr] = useState<string | null>(null);
  const saveAct = useAction();

  // 每条渠道的连通测试展开与结果
  const [testingId, setTestingId] = useState<number | null>(null);
  const [testTarget, setTestTarget] = useState("");
  const [testResults, setTestResults] = useState<Record<number, IMTestResult>>({});
  const testAct = useAction();
  const opAct = useAction();

  // 手动绑定表单
  const [bindPlatform, setBindPlatform] = useState<IMPlatform>("feishu");
  const [bindExternalId, setBindExternalId] = useState("");
  const [bindExternalName, setBindExternalName] = useState("");
  const [bindUserId, setBindUserId] = useState("");
  const [bindErr, setBindErr] = useState<string | null>(null);
  const bindAct = useAction();

  const refreshSoon = () => {
    channelsApi.reload();
    window.setTimeout(() => channelsApi.reload(), 2200);
  };

  const openCreate = (platform: IMPlatform) => {
    const label = t(`im.platforms.${platform}.name`);
    setDraft(emptyDraft(platform, `${label}机器人`));
    setSaveErr(null);
    setDrawerOpen(true);
  };

  const openEdit = (ch: IMChannel) => {
    setDraft(draftFromChannel(ch));
    setSaveErr(null);
    setDrawerOpen(true);
  };

  const submitChannel = async (e: FormEvent) => {
    e.preventDefault();
    setSaveErr(null);
    const payload = payloadFromDraft(draft);
    const res = await saveAct.run(() =>
      draft.editingId ? api.updateIMChannel(draft.editingId, payload) : api.createIMChannel(payload),
    );
    if (!res.ok) {
      setSaveErr(res.error);
      return;
    }
    notify(t(draft.editingId ? "im.drawer.saved" : "im.drawer.created"));
    setDrawerOpen(false);
    refreshSoon();
  };

  const toggleEnabled = async (ch: IMChannel) => {
    const next = !ch.enabled;
    const d = draftFromChannel(ch);
    d.enabled = next;
    const res = await opAct.run(() => api.updateIMChannel(ch.id, payloadFromDraft(d)));
    if (!res.ok) {
      notify(res.error);
      return;
    }
    notify(t("im.drawer.saved"));
    refreshSoon();
  };

  const reconnectChannel = async (ch: IMChannel) => {
    const res = await opAct.run(() => api.reconnectIMChannel(ch.id));
    if (!res.ok) {
      notify(res.error);
      return;
    }
    notify(t("im.drawer.reconnected"));
    refreshSoon();
  };

  const deleteChannel = async (ch: IMChannel) => {
    const ok = await confirm({
      kind: "delete",
      description: `「${ch.name}」：${t("im.channel.deleteConfirm")}`,
    });
    if (!ok) return;
    const res = await opAct.run(() => api.deleteIMChannel(ch.id));
    if (!res.ok) {
      notify(res.error);
      return;
    }
    notify(t("im.drawer.deleted"));
    channelsApi.reload();
  };

  const runTest = async (ch: IMChannel) => {
    const res = await testAct.run(() => api.testIMChannel(ch.id, testTarget.trim() || undefined));
    if (res.ok) {
      setTestResults((prev) => ({ ...prev, [ch.id]: res.value }));
      notify(res.value.ok ? t("im.channel.testOk") : res.value.error || t("im.channel.testFail"));
    } else {
      setTestResults((prev) => ({ ...prev, [ch.id]: { ok: false, error: res.error } }));
      notify(res.error);
    }
  };

  const submitManualBind = async (e: FormEvent) => {
    e.preventDefault();
    setBindErr(null);
    const uid = Number(bindUserId);
    if (!bindExternalId.trim() || !uid) {
      setBindErr(`${t("im.bindings.externalId")} / ${t("im.bindings.user")}`);
      return;
    }
    const res = await bindAct.run(() =>
      api.createIMBinding({
        platform: bindPlatform,
        external_user_id: bindExternalId.trim(),
        external_name: bindExternalName.trim() || undefined,
        user_id: uid,
      }),
    );
    if (!res.ok) {
      setBindErr(res.error);
      return;
    }
    setBindExternalId("");
    setBindExternalName("");
    setBindUserId("");
    notify(t("im.bindings.boundOk"));
    bindingsApi.reload();
  };

  const unbindUser = async (id: number) => {
    const res = await opAct.run(() => api.deleteIMBinding(id));
    if (!res.ok) {
      notify(res.error);
      return;
    }
    notify(t("im.bindings.unboundOk"));
    bindingsApi.reload();
  };

  const channels = channelsApi.data?.items ?? [];
  const appOptions = [
    { value: "", label: t("im.drawer.appNone") },
    ...(channelsApi.data?.apps ?? []),
  ];
  const modelOptions = [
    { value: "", label: t("im.drawer.modelDefault") },
    ...(channelsApi.data?.models ?? []),
  ];
  const userOptions = (usersApi.data ?? [])
    .filter((u) => !u.disabled && u.account_type !== "bot")
    .map((u) => ({
      value: String(u.id),
      label: `${u.display_name || u.username} (${u.username})${u.department ? ` · ${u.department}` : ""}`,
    }));

  const currentGuideSteps = t(`im.platforms.${draft.platform}.steps`, { returnObjects: true }) as string[];

  return (
    <div id="im-channels" className="max-w-5xl space-y-6">
      <PageHeader
        title={t("pages.admin-im")}
        desc={t("pageDesc.admin-im")}
        actions={
          <Button variant="secondary" size="sm" onClick={() => { channelsApi.reload(); bindingsApi.reload(); }}>
            <RefreshCw size={14} />
            {t("common.refresh")}
          </Button>
        }
      />

      <Notice tone="info">
        <div className="font-medium text-neutral-900">{t("im.bannerTitle")}</div>
        <p className="mt-0.5 text-neutral-600">{t("im.bannerDesc")}</p>
      </Notice>

      {/* 一键接入三大国内 IM 卡片 */}
      <section className="space-y-3">
        <h2 className="text-sm font-semibold text-neutral-900">{t("im.quickAddTitle")}</h2>
        <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(240px,1fr))]">
          {PLATFORMS.map((p) => (
            <Card key={p.id} className="flex min-w-0 flex-col justify-between p-4">
              <div className="min-w-0 space-y-2.5">
                <div className="flex items-center gap-2.5">
                  <span className={cx("flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-sm font-bold ring-1 ring-inset", p.accent)}>
                    {p.badgeText}
                  </span>
                  <div className="min-w-0">
                    <div className="text-sm font-semibold text-neutral-900">{t(`im.platforms.${p.id}.name`)}</div>
                    <div className="truncate text-xs text-neutral-500">{t(`im.platforms.${p.id}.protocol`)}</div>
                  </div>
                </div>
                <p className="text-xs leading-5 text-neutral-600 break-words [overflow-wrap:anywhere]">{t(`im.platforms.${p.id}.desc`)}</p>
              </div>
              <div className="mt-4 pt-3 border-t border-neutral-100 dark:border-white/[0.06]">
                <Button size="sm" className="w-full" onClick={() => openCreate(p.id)}>
                  <Plus size={14} />
                  {t("im.quickAddBtn")} {t(`im.platforms.${p.id}.name`)}
                </Button>
              </div>
            </Card>
          ))}
        </div>
      </section>

      {/* 分栏切换：已接入渠道 / 员工身份绑定 */}
      <div className="flex items-center gap-1 border-b border-border">
        {(["channels", "bindings"] as const).map((k) => (
          <button
            key={k}
            type="button"
            onClick={() => setTab(k)}
            className={cx(
              "relative -mb-px px-3.5 py-2 text-sm font-medium transition-colors",
              tab === k ? "border-b-2 border-primary text-neutral-900" : "text-neutral-500 hover:text-neutral-800",
            )}
          >
            {t(`im.tabs.${k}`)}
            <span className="ml-1.5 rounded-full bg-neutral-100 px-1.5 py-0.5 text-[11px] tabular-nums text-neutral-600 dark:bg-white/10 dark:text-neutral-300">
              {k === "channels" ? channels.length : (bindingsApi.data?.length ?? 0)}
            </span>
          </button>
        ))}
      </div>

      {tab === "channels" ? (
        <LoadState loading={channelsApi.loading} error={channelsApi.error} onRetry={channelsApi.reload}>
          {channels.length === 0 ? (
            <Card className="p-8">
              <Empty icon={MessageSquare} title={t("im.tabs.channels")}>
                {t("im.channel.empty")}
              </Empty>
            </Card>
          ) : (
            <div className="space-y-3">
              {channels.map((ch) => {
                const pMeta = PLATFORMS.find((x) => x.id === ch.platform) ?? PLATFORMS[0];
                const tr = testResults[ch.id];
                const testExpanded = testingId === ch.id;
                return (
                  <Card key={ch.id} className="p-4 space-y-3">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="flex min-w-0 items-start gap-3">
                        <span className={cx("mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-sm font-bold ring-1 ring-inset", pMeta.accent)}>
                          {pMeta.badgeText}
                        </span>
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm font-semibold text-neutral-900">{ch.name}</span>
                            <Badge tone="slate">{t(`im.platforms.${ch.platform}.name`)}</Badge>
                            <Badge tone={STATUS_TONE[ch.status]}>
                              {ch.status === "connected" ? <Wifi size={12} /> : ch.status === "connecting" ? <Loader2 size={12} className="animate-spin" /> : <WifiOff size={12} />}
                              {t(`im.status.${ch.status}`)}
                            </Badge>
                          </div>
                          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-neutral-500">
                            <span className="font-mono">{ch.primary_id}</span>
                            {ch.secret_hint && <span>Secret: {ch.secret_hint}</span>}
                            <span>
                              {ch.config?.default_app_slug
                                ? t("im.channel.boundApp", { slug: ch.config.default_app_slug })
                                : t("im.channel.allApps")}
                            </span>
                            {ch.config?.default_model && (
                              <span>{t("im.channel.defaultModel", { model: ch.config.default_model })}</span>
                            )}
                            {ch.last_connected_at && (
                              <span>{t("im.channel.lastConnected", { time: formatTime(ch.last_connected_at) })}</span>
                            )}
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                            {ch.config?.allow_group === false ? (
                              <Badge tone="slate">{t("im.channel.groupDisabled")}</Badge>
                            ) : (ch.config?.group_readonly_only ?? true) ? (
                              <Badge tone="brand">
                                <ShieldCheck size={11} />
                                {t("im.channel.groupReadOnly")}
                              </Badge>
                            ) : null}
                            {(ch.config?.allow_self_bind ?? true) && (
                              <Badge tone="slate">
                                <Link2 size={11} />
                                {t("im.channel.selfBindOn")}
                              </Badge>
                            )}
                          </div>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() => {
                            setTestingId(testExpanded ? null : ch.id);
                            setTestTarget("");
                          }}
                        >
                          <PlugZap size={13} />
                          {t("im.channel.testBtn")}
                        </Button>
                        {ch.enabled && (
                          <Button size="sm" variant="secondary" disabled={opAct.busy} onClick={() => void reconnectChannel(ch)}>
                            <RefreshCw size={13} />
                            {t("im.channel.reconnectBtn")}
                          </Button>
                        )}
                        <Button size="sm" variant="secondary" onClick={() => openEdit(ch)}>
                          <Settings2 size={13} />
                          {t("im.channel.editBtn")}
                        </Button>
                        <Button size="sm" variant="ghost" disabled={opAct.busy} onClick={() => void toggleEnabled(ch)}>
                          {t(ch.enabled ? "im.channel.disableBtn" : "im.channel.enableBtn")}
                        </Button>
                        <Button size="sm" variant="danger" disabled={opAct.busy} onClick={() => void deleteChannel(ch)}>
                          <Trash2 size={13} />
                        </Button>
                      </div>
                    </div>

                    {ch.last_error && (
                      <Notice tone={ch.status === "standby" ? "info" : "danger"} className="text-xs">
                        {ch.last_error}
                      </Notice>
                    )}

                    {testExpanded && (
                      <div className="rounded-lg border border-border bg-neutral-50/70 p-3 space-y-2.5 dark:bg-white/[0.03]">
                        <div className="text-xs text-neutral-600">{t("im.channel.testTargetPrompt")}</div>
                        <div className="flex flex-wrap gap-2">
                          <input
                            className={cx(inputCls, "min-w-60 flex-1 font-mono")}
                            value={testTarget}
                            onChange={(e) => setTestTarget(e.target.value)}
                            placeholder={t(`im.platforms.${ch.platform}.targetPlaceholder`)}
                          />
                          <Button size="sm" disabled={testAct.busy} onClick={() => void runTest(ch)}>
                            {testAct.busy ? <Loader2 size={13} className="animate-spin" /> : <Send size={13} />}
                            {t("im.channel.sendTestNow")}
                          </Button>
                        </div>
                        {tr && (
                          <Notice tone={tr.ok ? "success" : "danger"} className="text-xs">
                            {tr.ok ? tr.detail || t("im.channel.testOk") : tr.error || t("im.channel.testFail")}
                          </Notice>
                        )}
                      </div>
                    )}
                  </Card>
                );
              })}
            </div>
          )}
        </LoadState>
      ) : (
        <div className="space-y-4">
          <p className="text-sm text-neutral-600">{t("im.bindings.desc")}</p>

          <WeComDirectoryCard onAligned={() => bindingsApi.reload()} />

          <Card className="p-4">
            <h3 className="mb-3 text-sm font-semibold text-neutral-900">{t("im.bindings.addTitle")}</h3>
            <form onSubmit={submitManualBind} className="grid gap-3 grid-cols-[repeat(auto-fit,minmax(170px,1fr))] items-end">
              <div className="min-w-0">
                <Field label={t("im.bindings.platform")}>
                  <select
                    className={inputCls}
                    value={bindPlatform}
                    onChange={(e) => setBindPlatform(e.target.value as IMPlatform)}
                  >
                    <option value="feishu">{t("im.platforms.feishu.name")}</option>
                    <option value="dingtalk">{t("im.platforms.dingtalk.name")}</option>
                    <option value="wecom">{t("im.platforms.wecom.name")}</option>
                  </select>
                </Field>
              </div>
              <div className="min-w-0">
                <Field label={t("im.bindings.externalId")}>
                  <input
                    className={cx(inputCls, "font-mono")}
                    value={bindExternalId}
                    onChange={(e) => setBindExternalId(e.target.value)}
                    placeholder={t("im.bindings.externalIdPlaceholder")}
                  />
                </Field>
              </div>
              <div className="min-w-0">
                <Field label={t("im.bindings.externalName")}>
                  <input
                    className={inputCls}
                    value={bindExternalName}
                    onChange={(e) => setBindExternalName(e.target.value)}
                  />
                </Field>
              </div>
              <div className="min-w-0">
                <Field label={t("im.bindings.user")}>
                  <Combobox
                    value={bindUserId}
                    onChange={setBindUserId}
                    options={userOptions}
                    placeholder={t("im.bindings.userPlaceholder")}
                  />
                </Field>
              </div>
              <div className="min-w-0">
                <Button type="submit" className="w-full" disabled={bindAct.busy}>
                  <CheckCircle2 size={14} />
                  {t("im.bindings.bindBtn")}
                </Button>
              </div>
            </form>
            {bindErr && <div className="mt-3"><ErrorNote>{bindErr}</ErrorNote></div>}
          </Card>

          <LoadState loading={bindingsApi.loading} error={bindingsApi.error} onRetry={bindingsApi.reload}>
            {(bindingsApi.data?.length ?? 0) === 0 ? (
              <Card className="p-8">
                <Empty icon={Link2} title={t("im.tabs.bindings")}>
                  {t("im.bindings.empty")}
                </Empty>
              </Card>
            ) : (
              <Card className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead className="border-b border-border bg-neutral-50/70 text-xs text-neutral-500 dark:bg-white/[0.03]">
                    <tr>
                      <th className="px-4 py-2.5 font-medium">{t("im.bindings.colPlatform")}</th>
                      <th className="px-4 py-2.5 font-medium">{t("im.bindings.colExternal")}</th>
                      <th className="px-4 py-2.5 font-medium">{t("im.bindings.colEmployee")}</th>
                      <th className="px-4 py-2.5 font-medium">{t("im.bindings.colSource")}</th>
                      <th className="px-4 py-2.5 font-medium">{t("im.bindings.colTime")}</th>
                      <th className="px-4 py-2.5 text-right font-medium">{t("im.bindings.colAction")}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {(bindingsApi.data ?? []).map((b) => (
                      <tr key={b.id} className="hover:bg-neutral-50/60 dark:hover:bg-white/[0.02]">
                        <td className="px-4 py-2.5">
                          <Badge tone="slate">{t(`im.platforms.${b.platform}.name`)}</Badge>
                        </td>
                        <td className="px-4 py-2.5">
                          <div className="font-mono text-xs text-neutral-800 dark:text-neutral-200">{b.external_user_id}</div>
                          {b.external_name && <div className="text-xs text-neutral-500">{b.external_name}</div>}
                        </td>
                        <td className="px-4 py-2.5">
                          <div className="font-medium text-neutral-900">{b.display_name || b.username}</div>
                          <div className="text-xs text-neutral-500">
                            {b.username}{b.department ? ` · ${b.department}` : ""}
                          </div>
                        </td>
                        <td className="px-4 py-2.5">
                          <Badge tone={b.source === "auto" ? "green" : b.source === "bind_code" ? "brand" : "slate"}>
                            {t(`im.bindings.sources.${b.source}`)}
                          </Badge>
                        </td>
                        <td className="px-4 py-2.5 text-xs text-neutral-500 tabular-nums">{formatTime(b.updated_at)}</td>
                        <td className="px-4 py-2.5 text-right">
                          <Button size="sm" variant="ghost" disabled={opAct.busy} onClick={() => void unbindUser(b.id)}>
                            <Unlink size={13} />
                            {t("confirm.unbind.action")}
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </Card>
            )}
          </LoadState>
        </div>
      )}

      {/* 右侧接入/配置抽屉 */}
      <Drawer
        open={drawerOpen}
        onOpenChange={setDrawerOpen}
        title={t(draft.editingId ? "im.drawer.editTitle" : "im.drawer.createTitle", {
          platform: t(`im.platforms.${draft.platform}.name`),
        })}
      >
        <form onSubmit={submitChannel} className="space-y-4">
          <details open={!draft.editingId} className="rounded-lg border border-border bg-neutral-50/70 px-3.5 py-2.5 text-xs leading-5 dark:bg-white/[0.03]">
            <summary className="cursor-pointer font-medium text-neutral-800 dark:text-neutral-200">
              {t("im.drawer.guideSummary")}
            </summary>
            <ol className="mt-2 list-decimal space-y-1.5 pl-4 text-neutral-600 dark:text-neutral-300">
              {Array.isArray(currentGuideSteps) && currentGuideSteps.map((s, idx) => <li key={idx}>{s}</li>)}
            </ol>
          </details>

          <Field label={t("im.drawer.nameLabel")}>
            <input
              className={inputCls}
              value={draft.name}
              onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              placeholder={t("im.drawer.namePlaceholder")}
              required
            />
          </Field>

          <Field label={t(`im.platforms.${draft.platform}.idLabel`)}>
            <input
              className={cx(inputCls, "font-mono")}
              value={draft.primaryId}
              onChange={(e) => setDraft({ ...draft, primaryId: e.target.value })}
              placeholder={t(`im.platforms.${draft.platform}.idPlaceholder`)}
              required
            />
          </Field>

          <Field
            label={t(`im.platforms.${draft.platform}.secretLabel`)}
            hint={draft.editingId && draft.secretHint ? t("im.drawer.secretKeepHint", { hint: draft.secretHint }) : undefined}
          >
            <PasswordInput
              className={cx(inputCls, "font-mono")}
              value={draft.secret}
              onChange={(e) => setDraft({ ...draft, secret: e.target.value })}
              placeholder={t(`im.platforms.${draft.platform}.secretPlaceholder`)}
              required={!draft.editingId}
            />
          </Field>

          {draft.platform === "dingtalk" && (
            <Field label={t("im.platforms.dingtalk.robotCodeLabel")} hint={t("im.platforms.dingtalk.robotCodeHint")}>
              <input
                className={cx(inputCls, "font-mono")}
                value={draft.robotCode}
                onChange={(e) => setDraft({ ...draft, robotCode: e.target.value })}
              />
            </Field>
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={t("im.drawer.appLabel")} hint={t("im.drawer.appHint")}>
              <select
                className={inputCls}
                value={draft.defaultAppSlug}
                onChange={(e) => setDraft({ ...draft, defaultAppSlug: e.target.value })}
              >
                {appOptions.map((o) => (
                  <option key={o.value} value={o.value}>{o.label}</option>
                ))}
              </select>
            </Field>
            <Field label={t("im.drawer.modelLabel")} hint={t("im.drawer.modelHint")}>
              <select
                className={inputCls}
                value={draft.defaultModel}
                onChange={(e) => setDraft({ ...draft, defaultModel: e.target.value })}
              >
                {modelOptions.map((o) => (
                  <option key={o.value} value={o.value}>{o.label}</option>
                ))}
              </select>
            </Field>
          </div>

          <div className="space-y-3 border-t border-border pt-3">
            <ToggleRow
              label={t("im.drawer.enabledLabel")}
              desc={t("im.drawer.enabledDesc")}
              checked={draft.enabled}
              onChange={(v) => setDraft({ ...draft, enabled: v })}
            />
            <ToggleRow
              label={t("im.drawer.groupLabel")}
              desc={t("im.drawer.groupDesc")}
              checked={draft.allowGroup}
              onChange={(v) => setDraft({ ...draft, allowGroup: v })}
            />
            {draft.allowGroup && (
              <ToggleRow
                label={t("im.drawer.groupReadOnlyLabel")}
                desc={t("im.drawer.groupReadOnlyDesc")}
                checked={draft.groupReadOnly}
                onChange={(v) => setDraft({ ...draft, groupReadOnly: v })}
              />
            )}
            <ToggleRow
              label={t("im.drawer.selfBindLabel")}
              desc={t("im.drawer.selfBindDesc")}
              checked={draft.allowSelfBind}
              onChange={(v) => setDraft({ ...draft, allowSelfBind: v })}
            />
            <ToggleRow
              label={t("im.drawer.streamLabel")}
              desc={t("im.drawer.streamDesc")}
              checked={draft.streamReply}
              onChange={(v) => setDraft({ ...draft, streamReply: v })}
            />
          </div>

          <details className="rounded-lg border border-border px-3.5 py-2.5 text-xs">
            <summary className="cursor-pointer font-medium text-neutral-700 dark:text-neutral-300">
              {t("im.drawer.advancedSummary")}
            </summary>
            <div className="mt-3 space-y-3">
              {draft.platform !== "wecom" && (
                <Field label={t("im.drawer.apiBaseLabel")}>
                  <input
                    className={cx(inputCls, "font-mono")}
                    value={draft.apiBase}
                    onChange={(e) => setDraft({ ...draft, apiBase: e.target.value })}
                    placeholder={draft.platform === "feishu" ? "https://open.feishu.cn" : "https://api.dingtalk.com"}
                  />
                </Field>
              )}
              <Field label={t("im.drawer.wsUrlLabel")}>
                <input
                  className={cx(inputCls, "font-mono")}
                  value={draft.wsUrl}
                  onChange={(e) => setDraft({ ...draft, wsUrl: e.target.value })}
                  placeholder={draft.platform === "wecom" ? "wss://openws.work.weixin.qq.com" : "wss://..."}
                />
              </Field>
            </div>
          </details>

          {saveErr && <ErrorNote>{saveErr}</ErrorNote>}

          <div className="flex justify-end gap-2 border-t border-border pt-4">
            <Button type="button" variant="secondary" onClick={() => setDrawerOpen(false)}>
              {t("common.cancel")}
            </Button>
            <Button type="submit" disabled={saveAct.busy}>
              {saveAct.busy ? t("common.saving") : t("common.save")}
            </Button>
          </div>
        </form>
      </Drawer>
    </div>
  );
}
