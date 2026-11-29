import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { getOrderByIdFromMySql } from "@/lib/mysql";
import { requireStaffAuth } from "@/lib/serverAuth";
import { verifyOrderTokenForRecord } from "@/lib/orderToken";
import OrderTrackingClient from "./OrderTrackingClient";

export const dynamic = "force-dynamic";

export default async function OrderProtectedPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const { id } = await params;
  const resolvedSearchParams = await searchParams;
  const rawToken = resolvedSearchParams?.token;
  const signedToken = typeof rawToken === "string" ? rawToken.trim() : "";

  // Cách A: Kiểm tra phiên đăng nhập Admin / Quản lý bằng requireStaffAuth
  const hdrs = await headers();
  const cookieHeader = hdrs.get("cookie") || "";
  const authCheckReq = new Request("http://localhost/order", {
    method: "GET",
    headers: cookieHeader ? { cookie: cookieHeader } : {},
  });
  const staffAuth = await requireStaffAuth(authCheckReq, {
    roles: ["SUPER_ADMIN", "STORE_MANAGER"],
  });

  // Chặn sớm toàn bộ truy cập công khai nếu không đăng nhập Admin và không có token
  if (!staffAuth.ok && !signedToken) {
    notFound();
  }

  const order = await getOrderByIdFromMySql(id);
  if (!order) {
    notFound();
  }

  // Cách B: Kiểm tra chữ ký HMAC-SHA256 từ ORDER_LINK_SECRET nếu chưa đăng nhập Admin
  const hasValidSignedToken = signedToken
    ? verifyOrderTokenForRecord(id, order, signedToken)
    : false;

  if (!staffAuth.ok && !hasValidSignedToken) {
    notFound();
  }

  return <OrderTrackingClient id={id} signedToken={hasValidSignedToken ? signedToken : ""} />;
}
