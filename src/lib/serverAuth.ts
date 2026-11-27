import { NextResponse } from "next/server";
import { COOKIE_NAME, Role, verifyAuthToken } from "@/lib/auth";
import { getAuthUserByIdFromMySql } from "@/lib/mysql";

export interface AuthenticatedStaff {
  id: string;
  username: string;
  fullName: string;
  role: Role;
  isActive: boolean;
  tokenVersion: number;
  permissions: string[];
}

export function extractCookieValue(request: Request, name: string): string | null {
  const cookieHeader = request.headers.get("cookie") || "";
  if (!cookieHeader) return null;
  const parts = cookieHeader.split(";");
  for (const part of parts) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return null;
}

export function getTrustedClientIp(request: Request): string {
  // Tin tưởng header proxy khi chạy trên Vercel hoặc khi bật TRUST_PROXY=true sau Nginx/Cloudflare/Hostinger
  if (process.env.TRUST_PROXY === "true" || process.env.VERCEL === "1") {
    const cfIp = request.headers.get("cf-connecting-ip")?.trim();
    if (cfIp) return cfIp.slice(0, 64);
    const realIp = request.headers.get("x-real-ip")?.trim();
    if (realIp) return realIp.slice(0, 64);
    const forwarded = request.headers.get("x-forwarded-for")?.trim();
    if (forwarded) {
      const hops = forwarded
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (hops.length > 0) {
        return (process.env.VERCEL === "1" ? hops[0] : hops[hops.length - 1]).slice(0, 64);
      }
    }
  }
  return "direct-local";
}

function normalizeSingleHost(raw?: string | null): string {
  if (!raw) return "";
  return raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .split("/")[0]
    .replace(/:(80|443)$/, "");
}

function extractNormalizedHosts(raw?: string | null): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((part) => normalizeSingleHost(part))
    .filter(Boolean);
}

/**
 * Xác định Origin công khai thực tế của request khi chạy sau Reverse Proxy / Vercel / Hostinger / Cloudflare.
 */
export function resolveRequestOrigin(request: Request): string {
  const originHeader = request.headers.get("origin")?.trim();
  if (originHeader) {
    try {
      const parsed = new URL(originHeader);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        return parsed.origin;
      }
    } catch {}
  }

  const forwardedHost = extractNormalizedHosts(request.headers.get("x-forwarded-host"))[0];
  const directHost = extractNormalizedHosts(request.headers.get("host"))[0];
  const candidateHost = forwardedHost || directHost;
  if (candidateHost && !candidateHost.startsWith("127.0.0.1") && !candidateHost.startsWith("0.0.0.0")) {
    const rawProto = (request.headers.get("x-forwarded-proto") || "").split(",")[0].trim().toLowerCase();
    const isLocal = candidateHost.startsWith("localhost");
    const proto = rawProto === "http" || rawProto === "https" ? rawProto : isLocal ? "http" : "https";
    return `${proto}://${candidateHost}`;
  }

  for (const envUrl of [
    process.env.APP_PUBLIC_URL,
    process.env.NEXT_PUBLIC_SITE_URL,
    process.env.VERCEL_PROJECT_PRODUCTION_URL
      ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL.replace(/^https?:\/\//, "")}`
      : "",
    process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL.replace(/^https?:\/\//, "")}` : "",
  ]) {
    if (envUrl && envUrl.trim()) {
      try {
        const parsed = new URL(envUrl.trim());
        if (!parsed.hostname.includes("localhost")) {
          return parsed.origin;
        }
      } catch {}
    }
  }

  try {
    return new URL(request.url).origin;
  } catch {
    return "http://localhost:3000";
  }
}

/**
 * Bảo vệ chủ động chống CSRF bằng cách xác minh Sec-Fetch-Site & Origin/Referer cùng nguồn
 * cho mọi yêu cầu ghi dữ liệu (POST/PUT/PATCH/DELETE) có sử dụng cookie phiên.
 */
export function verifySameOriginCsrf(request: Request): NextResponse | null {
  const method = (request.method || "GET").toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
    return null;
  }

  const fetchSite = (request.headers.get("sec-fetch-site") || "").trim().toLowerCase();
  if (fetchSite === "cross-site") {
    return NextResponse.json(
      { success: false, message: "Yêu cầu bị chặn bởi chính sách bảo vệ CSRF (cross-site)." },
      { status: 403 }
    );
  }

  const expectedHosts = new Set<string>();
  for (const h of extractNormalizedHosts(request.headers.get("x-forwarded-host"))) {
    expectedHosts.add(h);
  }
  for (const h of extractNormalizedHosts(request.headers.get("host"))) {
    expectedHosts.add(h);
  }
  try {
    const urlHost = normalizeSingleHost(new URL(request.url).host);
    if (urlHost) expectedHosts.add(urlHost);
  } catch {}
  for (const siteEnv of [
    process.env.NEXT_PUBLIC_SITE_URL,
    process.env.APP_PUBLIC_URL,
    process.env.VERCEL_PROJECT_PRODUCTION_URL,
    process.env.VERCEL_URL,
  ]) {
    for (const h of extractNormalizedHosts(siteEnv)) {
      expectedHosts.add(h);
    }
  }

  const origin = request.headers.get("origin")?.trim();
  if (origin) {
    try {
      const originHost = normalizeSingleHost(new URL(origin).host);
      if (!expectedHosts.has(originHost)) {
        return NextResponse.json(
          { success: false, message: "Yêu cầu bị chặn bởi chính sách bảo vệ CSRF (Origin không khớp)." },
          { status: 403 }
        );
      }
    } catch {
      return NextResponse.json(
        { success: false, message: "Header Origin không hợp lệ." },
        { status: 403 }
      );
    }
    return null;
  }

  const referer = request.headers.get("referer")?.trim();
  if (referer) {
    try {
      const refererHost = normalizeSingleHost(new URL(referer).host);
      if (!expectedHosts.has(refererHost)) {
        return NextResponse.json(
          { success: false, message: "Yêu cầu bị chặn bởi chính sách bảo vệ CSRF (Referer không khớp)." },
          { status: 403 }
        );
      }
    } catch {
      return NextResponse.json(
        { success: false, message: "Header Referer không hợp lệ." },
        { status: 403 }
      );
    }
  }

  return null;
}

/**
 * Trả về thông tin nhân viên đã xác thực (đối chiếu trực tiếp is_active & token_version trong MySQL).
 */
export async function getAuthenticatedStaff(request: Request): Promise<AuthenticatedStaff | null> {
  const token = extractCookieValue(request, COOKIE_NAME);
  if (!token) return null;

  const payload = await verifyAuthToken(token);
  if (!payload || !payload.sub) return null;

  const dbUser = await getAuthUserByIdFromMySql(payload.sub);
  if (!dbUser || !dbUser.isActive) return null;

  const tokenTv = typeof payload.tv === "number" ? payload.tv : 1;
  if (tokenTv !== dbUser.tokenVersion) return null;
  if (payload.role !== dbUser.role) return null;

  return dbUser;
}

/**
 * Bảo vệ bắt buộc cho mọi API nội bộ (chặn CSRF cross-site, 401 chưa đăng nhập và 403 không đủ quyền RBAC).
 */
export async function requireStaffAuth(
  request: Request,
  options?: {
    roles?: Role[];
    permission?: string;
    anyPermissions?: string[];
  }
): Promise<
  | { ok: true; staff: AuthenticatedStaff }
  | { ok: false; response: NextResponse }
> {
  const csrfError = verifySameOriginCsrf(request);
  if (csrfError) {
    return { ok: false, response: csrfError };
  }

  const staff = await getAuthenticatedStaff(request);
  if (!staff) {
    return {
      ok: false,
      response: NextResponse.json(
        { success: false, message: "Phiên đăng nhập không hợp lệ hoặc đã hết hạn. Vui lòng đăng nhập lại." },
        { status: 401 }
      ),
    };
  }

  if (options?.roles && !options.roles.includes(staff.role)) {
    return {
      ok: false,
      response: NextResponse.json(
        { success: false, message: "Bạn không có vai trò phù hợp để thực hiện thao tác này." },
        { status: 403 }
      ),
    };
  }

  if (staff.role !== "SUPER_ADMIN") {
    if (options?.permission && !staff.permissions.includes(options.permission)) {
      return {
        ok: false,
        response: NextResponse.json(
          { success: false, message: `Bạn không có quyền [${options.permission}] để thực hiện thao tác này.` },
          { status: 403 }
        ),
      };
    }
    if (
      options?.anyPermissions &&
      options.anyPermissions.length > 0 &&
      !options.anyPermissions.some((perm) => staff.permissions.includes(perm))
    ) {
      return {
        ok: false,
        response: NextResponse.json(
          { success: false, message: "Bạn không có quyền thực hiện thao tác này." },
          { status: 403 }
        ),
      };
    }
  }

  return { ok: true, staff };
}
