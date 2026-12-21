import { StrictMode, Suspense, lazy } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Navigate, Route, Routes } from "react-router";
import "./index.css";
import "./i18n";
import { initTheme } from "./lib/theme";
import { StoreProvider } from "./lib/store";
import { AuthProvider, RequireAuth, useAuth } from "./lib/auth";
import { MenuProvider, useMenus } from "./lib/menus";
import { AppLayout } from "./components/layout";
import { Toaster } from "@/components/shadcn/sonner";
import { TooltipProvider } from "@/components/shadcn/tooltip";
import { ConfirmProvider } from "./lib/confirm";
import { PAGE_COMPONENTS } from "./pages/registry";
import { type PageKey } from "./lib/page-meta";
// 登录页是公开入口，其余页面按路由加载。
import Login from "./pages/login";
import { useTranslation } from "react-i18next";
import { Compass } from "lucide-react";
import { Button, Spinner } from "./components/ui";

const Account = lazy(() => import("./pages/account"));
const ConfirmPage = lazy(() => import("./pages/confirm"));
const CredentialsPage = lazy(() => import("./pages/credentials"));
const DevicePage = lazy(() => import("./pages/device"));
const IMBindPage = lazy(() => import("./pages/im-bind"));
const PluginDetail = lazy(() => import("./pages/plugin-detail"));
const AssetDetail = lazy(() => import("./pages/asset-detail"));
const AssetEditor = lazy(() => import("./pages/asset-editor"));
const Report = lazy(() => import("./pages/report"));
const WebApp = lazy(() => import("./pages/web-app"));

function Status({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <div className="flex flex-col items-center px-6 py-24 text-center">
      <span aria-hidden className="mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-neutral-100 text-neutral-400 ring-1 ring-neutral-200/70 ring-inset">
        <Compass size={22} strokeWidth={1.6} />
      </span>
      <h1 className="text-2xl leading-8 font-bold tracking-[-0.02em] text-neutral-900">{title}</h1>
      {children && <p className="mt-2 max-w-md text-sm leading-6 text-neutral-600">{children}</p>}
    </div>
  );
}

/** 整页加载中：菜单、清单还没回来时的占位。 */
function PageLoading() {
  const { t } = useTranslation();
  return (
    <div role="status" className="flex items-center justify-center gap-2 py-24 text-sm text-neutral-500">
      <Spinner size={18} className="text-neutral-400" />
      {t("common.loading")}
    </div>
  );
}

function RequireConsoleAdmin({ children }: { children: React.ReactNode }) {
  const { user, logout } = useAuth();
  const { t } = useTranslation();
  if (user?.auth_only) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center bg-background px-6 text-center">
        <span aria-hidden className="mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-muted text-muted-foreground ring-1 ring-border ring-inset">
          <Compass size={22} strokeWidth={1.6} />
        </span>
        <h1 className="text-xl font-semibold tracking-tight text-foreground">{t("login.authOnlyTitle")}</h1>
        <p className="mt-2 max-w-md text-sm leading-6 text-muted-foreground">{t("login.authOnlyDesc")}</p>
        <Button className="mt-5" onClick={() => void logout()}>
          {t("login.switchToAdmin")}
        </Button>
      </div>
    );
  }
  return children;
}

function Start() {
  const { homePath, loading } = useMenus();
  const { t } = useTranslation();
  if (loading) return <PageLoading />;
  if (!homePath) return <Status title={t("shell.noPages")}>{t("shell.noPagesHint")}</Status>;
  return <Navigate to={homePath} replace />;
}

function NotFound() {
  const { loading } = useMenus();
  const { t } = useTranslation();
  if (loading) return <PageLoading />;
  return <Status title={t("shell.notFound")}>{t("shell.notFoundHint")}</Status>;
}

function AppRoutes() {
  const { menus } = useMenus();
  const pages = menus.filter((m) => m.kind === "page" && m.page_key in PAGE_COMPONENTS);
  const hasAdminRoot = pages.some((m) => m.path === "/admin");
  return (
    // 页面组件都是 React.lazy（见 pages/registry.tsx），切页拉 chunk 时显示整页骨架
    <Suspense
      fallback={
        <div className="flex min-h-[60vh] items-center justify-center">
          <div className="size-5 animate-spin rounded-full border-2 border-neutral-300 border-t-brand-500" aria-label="loading" />
        </div>
      }
    >
    <Routes>
      <Route index element={<Navigate to="/login" replace />} />
      <Route path="login" element={<Login />} />
      <Route path="register" element={<Navigate to="/login" replace />} />
      <Route
        path="device"
        element={
          <RequireAuth>
            <DevicePage />
          </RequireAuth>
        }
      />
      <Route
        path="im/bind/:code"
        element={
          <RequireAuth>
            <IMBindPage />
          </RequireAuth>
        }
      />
      <Route
        path="confirm/:id"
        element={
          <RequireAuth>
            <ConfirmPage />
          </RequireAuth>
        }
      />
      <Route
        path="credentials"
        element={
          <RequireAuth>
            <CredentialsPage />
          </RequireAuth>
        }
      />
      <Route
        path="credentials/:id"
        element={
          <RequireAuth>
            <CredentialsPage />
          </RequireAuth>
        }
      />
      <Route
        path="a/:slug"
        element={
          <RequireAuth>
            <RequireConsoleAdmin>
              <WebApp />
            </RequireConsoleAdmin>
          </RequireAuth>
        }
      />
      <Route
        path="report/monthly"
        element={
          <RequireAuth>
            <RequireConsoleAdmin>
              <Report />
            </RequireConsoleAdmin>
          </RequireAuth>
        }
      />
      <Route
        element={
          <RequireAuth>
            <RequireConsoleAdmin>
              <AppLayout />
            </RequireConsoleAdmin>
          </RequireAuth>
        }
      >
        <Route path="go" element={<Start />} />
        {!hasAdminRoot && <Route path="admin" element={<Start />} />}
        <Route path="account" element={<Account />} />
        <Route path="plugins/:name" element={<PluginDetail />} />
        <Route path="assets/new" element={<AssetEditor />} />
        <Route path="assets/:id" element={<AssetDetail />} />
        <Route path="assets/:id/edit" element={<AssetEditor />} />
        {pages.map((m) => {
          const Page = PAGE_COMPONENTS[m.page_key as PageKey];
          return Page && <Route key={m.id} path={m.path.replace(/^\//, "")} element={<Page />} />;
        })}
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
    </Suspense>
  );
}

// 首屏的 .dark 类已由 index.html 的内联脚本加好，这里接着做运行时切换与「跟随系统」
initTheme();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <AuthProvider>
      <StoreProvider>
        <MenuProvider>
          <TooltipProvider delayDuration={300}>
            <ConfirmProvider>
              <BrowserRouter>
                <AppRoutes />
              </BrowserRouter>
              <Toaster position="bottom-center" />
            </ConfirmProvider>
          </TooltipProvider>
        </MenuProvider>
      </StoreProvider>
    </AuthProvider>
  </StrictMode>,
);
