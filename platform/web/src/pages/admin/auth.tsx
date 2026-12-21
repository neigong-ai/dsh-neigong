import { AdminSection } from "../../components/admin-section";
import { useTranslation } from "react-i18next";
import { PageHeader } from "../../components/ui";
import LdapSettings from "./ldap-settings";
import OidcSettings from "./oidc-settings";
import { DirectoryMatches } from "../../components/directory-matches";
import { WeComDirectoryCard } from "../../components/wecom-directory-card";

/** 登录方式：LDAP / AD、企业统一登录（OIDC / 飞书）与企业微信通讯录对齐。 */
export default function AdminAuth() {
  const { t } = useTranslation();
  return (
    <div className="max-w-3xl">
      <PageHeader title={t("pages.admin-auth")} desc={t("pageDesc.admin-auth")} />
      <div className="space-y-6">
        <div className="rounded-lg border bg-card p-5 text-sm">{t("organization.localLogin")}</div>
        <AdminSection id="auth-ldap" title="LDAP / Active Directory"><LdapSettings /></AdminSection>
        <AdminSection id="auth-oidc" title={t("organization.ssoDirectory")}><OidcSettings /></AdminSection>
        <AdminSection id="auth-wecom" title={t("organization.wecomDirectory")}><WeComDirectoryCard /></AdminSection>
        <AdminSection id="directory-matches" title={t("organization.directoryMatches")}><DirectoryMatches /></AdminSection>
      </div>
    </div>
  );
}
