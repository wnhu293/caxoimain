import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { jwtVerify } from "jose";
import { COOKIE_NAME, resolveJwtSecretKey } from "@/lib/auth";

function normalizeEdgeHost(raw?: string | null): string {
  if (!raw) return "";
  return raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .split("/")[0]
    .replace(/:(80|443)$/, "");
}

function checkEdgeCsrf(request: NextRequest): NextResponse | null {
  const method = request.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
    return null;
  }

  const fetchSite = (request.headers.get("sec-fetch-site") || "").trim().toLowerCase();
  if (fetchSite === "cross-site") {
    return NextResponse.json(
      { success: false, message: "Forbidden. Yêu cầu cross-site bị chặn (CSRF)." },
      { status: 403 }
    );
  }

  const expectedHosts = new Set<string>();
  for (const rawHeader of [request.headers.get("x-forwarded-host"), request.headers.get("host")]) {
    if (!rawHeader) continue;
    for (const part of rawHeader.split(",")) {
      const h = normalizeEdgeHost(part);
      if (h) expectedHosts.add(h);
    }
  }
  if (request.nextUrl.host) {
    expectedHosts.add(normalizeEdgeHost(request.nextUrl.host));
  }
  for (const siteEnv of [
    process.env.NEXT_PUBLIC_SITE_URL,
    process.env.APP_PUBLIC_URL,
    process.env.VERCEL_PROJECT_PRODUCTION_URL,
    process.env.VERCEL_URL,
  ]) {
    if (siteEnv) {
      const h = normalizeEdgeHost(siteEnv);
      if (h) expectedHosts.add(h);
    }
  }

  const origin = request.headers.get("origin")?.trim();
  if (origin) {
    try {
      if (!expectedHosts.has(normalizeEdgeHost(new URL(origin).host))) {
        return NextResponse.json(
          { success: false, message: "Forbidden. Origin không khớp (CSRF)." },
          { status: 403 }
        );
      }
    } catch {
      return NextResponse.json(
        { success: false, message: "Forbidden. Origin không hợp lệ." },
        { status: 403 }
      );
    }
  }

  return null;
}

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  if (pathname === "/admin/login") {
    return NextResponse.next();
  }

  const isAdminRoute = pathname.startsWith("/admin");
  const isKdsRoute = pathname.startsWith("/kds");
  const isAdminApiRoute = pathname.startsWith("/api/admin");
  const isCsrfGuardedApi =
    isAdminApiRoute || pathname === "/api/settings" || pathname === "/api/auth/logout";

  if (isCsrfGuardedApi) {
    const csrfBlocked = checkEdgeCsrf(request);
    if (csrfBlocked) return csrfBlocked;
  }

  if (!isAdminRoute && !isKdsRoute && !isAdminApiRoute) {
    return NextResponse.next();
  }

  const secretKey = await resolveJwtSecretKey();
  if (!secretKey) {
    if (isAdminApiRoute) {
      return NextResponse.json(
        { success: false, message: "Lỗi cấu hình bảo mật máy chủ (JWT_SECRET)." },
        { status: 500 }
      );
    }
    return NextResponse.redirect(new URL("/admin/login", request.url));
  }

  const token = request.cookies.get(COOKIE_NAME)?.value;
  if (!token) {
    if (isAdminApiRoute) {
      return NextResponse.json(
        { success: false, message: "Unauthorized. Vui lòng đăng nhập." },
        { status: 401 }
      );
    }
    const loginUrl = new URL("/admin/login", request.url);
    loginUrl.searchParams.set("redirect", pathname);
    return NextResponse.redirect(loginUrl);
  }

  try {
    const { payload } = await jwtVerify(token, secretKey);
    const role = String(payload.role || "");

    const isCashierBankTxApi =
      pathname === "/api/admin/bank-transactions" ||
      pathname.startsWith("/api/admin/bank-transactions/");

    if (isAdminRoute || isAdminApiRoute) {
      const allowedAdminRoles = isCashierBankTxApi
        ? ["SUPER_ADMIN", "STORE_MANAGER", "CASHIER"]
        : ["SUPER_ADMIN", "STORE_MANAGER"];
      if (!allowedAdminRoles.includes(role)) {
        if (isAdminApiRoute) {
          return NextResponse.json(
            { success: false, message: "Forbidden. Bạn không có quyền quản trị." },
            { status: 403 }
          );
        }
        return NextResponse.redirect(new URL("/kds", request.url));
      }
    }

    if (isKdsRoute) {
      if (!["BARISTA", "CASHIER", "STORE_MANAGER", "SUPER_ADMIN"].includes(role)) {
        return NextResponse.redirect(new URL("/admin/login", request.url));
      }
    }

    return NextResponse.next();
  } catch {
    if (isAdminApiRoute) {
      return NextResponse.json(
        { success: false, message: "Session expired. Vui lòng đăng nhập lại." },
        { status: 401 }
      );
    }
    const loginUrl = new URL("/admin/login", request.url);
    loginUrl.searchParams.set("redirect", pathname);
    return NextResponse.redirect(loginUrl);
  }
}

export const config = {
  matcher: [
    "/admin",
    "/admin/:path*",
    "/kds",
    "/kds/:path*",
    "/api/admin",
    "/api/admin/:path*",
    "/api/settings",
    "/api/auth/logout",
  ],
};
