import { NextResponse } from "next/server";
import { getOrderByIdFromMySql } from "@/lib/mysql";
import {
  buildPayOsQrImageUrls,
  createOrGetPayOsPaymentLink,
  resolvePayOsConfig,
} from "@/lib/payos";
import { syncOrderPaymentWithPayOs } from "@/lib/payosSync";
import { isOrderPaidStatus } from "@/lib/paymentStatus";
import { getTrustedClientIp, resolveRequestOrigin } from "@/lib/serverAuth";
import { consumeRateLimit, createRateLimitResponse } from "@/lib/rateLimit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const fetchSite = (request.headers.get("sec-fetch-site") || "").trim().toLowerCase();
  if (fetchSite === "cross-site") {
    return NextResponse.json(
      { success: false, message: "Yêu cầu cross-site không được phép." },
      { status: 403 }
    );
  }

  try {
    const ip = getTrustedClientIp(request);
    const rl = await consumeRateLimit(`payos:create:${ip}`, 30, 60 * 1000);
    if (!rl.allowed) {
      return createRateLimitResponse(
        rl.retryAfterSeconds,
        `Bạn tạo mã thanh toán quá nhanh. Vui lòng thử lại sau ${rl.retryAfterSeconds} giây.`
      );
    }

    const cfg = await resolvePayOsConfig();
    if (!cfg.isConfigured) {
      return NextResponse.json({
        success: false,
        configured: false,
        missingVars: cfg.missingVars,
        message: "payOS chưa được cấu hình khóa kết nối trên máy chủ web.",
      });
    }

    const body = await request.json().catch(() => ({}));
    const orderIdOrCode = String(body.orderId || body.orderCode || "").trim();
    if (!orderIdOrCode) {
      return NextResponse.json(
        { success: false, message: "Thiếu mã đơn hàng." },
        { status: 400 }
      );
    }

    const order = await getOrderByIdFromMySql(orderIdOrCode);
    if (!order) {
      return NextResponse.json(
        { success: false, message: "Không tìm thấy đơn hàng." },
        { status: 404 }
      );
    }

    if (order.status === "CANCELLED") {
      return NextResponse.json({
        success: false,
        configured: true,
        message: "Đơn hàng đã bị hủy.",
      });
    }

    if (isOrderPaidStatus(order.paymentStatus)) {
      return NextResponse.json({
        success: true,
        configured: true,
        alreadyPaid: true,
        orderData: {
          id: order.id,
          orderCode: order.orderCode,
          status: order.status,
          paymentStatus: order.paymentStatus,
          paidAmount: order.paidAmount,
        },
      });
    }

    const origin = resolveRequestOrigin(request);
    const orderPageUrl = `${origin.replace(/\/+$/, "")}/order/${encodeURIComponent(order.orderCode)}`;

    const result = await createOrGetPayOsPaymentLink({
      order,
      returnUrl: `${orderPageUrl}?payos=success`,
      cancelUrl: `${orderPageUrl}?payos=cancel`,
    });

    if (!result.ok) {
      return NextResponse.json(
        {
          success: false,
          configured: result.configured !== false,
          message: result.message,
          code: result.code,
        },
        { status: result.configured === false ? 200 : 502 }
      );
    }

    // Nếu link cũ trên payOS đã được khách thanh toán trước đó -> đồng bộ sang PAID ngay lập tức
    if (result.alreadyPaid) {
      const syncRes = await syncOrderPaymentWithPayOs(order, { force: true, ipAddress: ip });
      if (syncRes.paid) {
        return NextResponse.json({
          success: true,
          configured: true,
          alreadyPaid: true,
          orderData: {
            id: syncRes.order.id,
            orderCode: syncRes.order.orderCode,
            status: syncRes.order.status,
            paymentStatus: syncRes.order.paymentStatus,
            paidAmount: syncRes.order.paidAmount,
          },
        });
      }
    }

    const { qrImageUrl, fallbackQrImageUrl } = buildPayOsQrImageUrls({
      qrCode: result.data.qrCode,
      bin: result.data.bin,
      accountNumber: result.data.accountNumber,
      accountName: result.data.accountName,
      amount: result.data.amount || order.totalAmount,
      description: result.data.description || order.orderCode,
    });

    return NextResponse.json({
      success: true,
      configured: true,
      data: {
        ...result.data,
        qrImageUrl,
        fallbackQrImageUrl,
      },
    });
  } catch (error: any) {
    console.error("[payOS Create Link Error]", error);
    return NextResponse.json(
      { success: false, message: error?.message || "Lỗi tạo mã thanh toán payOS." },
      { status: 500 }
    );
  }
}
