export function safeAuthNext(raw: string | null): string {
  if (!raw || /[\\\u0000-\u001f\u007f]/.test(raw)) return "/go";
  // 同源的完整 URL（如设备授权页的回调）取其路径部分，跨源的拒绝
  if (/^https?:\/\//i.test(raw)) {
    try {
      const u = new URL(raw);
      if (u.origin === window.location.origin) raw = u.pathname + u.search + u.hash;
      else return "/go";
    } catch {
      return "/go";
    }
  }
  if (!raw.startsWith("/") || raw.startsWith("//")) return "/go";
  return raw;
}

/** 属于员工个人浏览器授权动作的回跳路径（允许使用 /api/auth/authorize-login 签发短期受限会话）。 */
export function isEmployeeAuthNext(next: string): boolean {
  const path = next.split(/[?#]/, 1)[0] ?? "";
  return (
    path === "/device" ||
    path.startsWith("/confirm/") ||
    path === "/credentials" ||
    path.startsWith("/credentials/") ||
    /^\/a\/[a-z0-9]+(?:-[a-z0-9]+)*$/.test(path) ||
    path === "/api/oauth/callback"
  );
}
