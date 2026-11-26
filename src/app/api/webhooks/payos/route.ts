import { NextResponse } from "next/server";
import crypto from "node:crypto";
import {
  getOrderByIdFromMySql,
  processBankWebhookInMySql,
  recordAuditLogInMySql,
} from "@/lib/mysql";
import {
  buildOrderCodeCandidatesFromPayOsNumeric,
  resolvePayOsConfig,
  verifyPayOsWebhookSignature,
} from "@/lib/payos";
import { extractOrderCodeCandidates } from "@/lib/paymentStatus";
import { getTrustedClientIp } from "@/lib/serverAuth";
import { sendOrderNotificationEmail } from "@/lib/mail";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return NextResponse.json(
    {
      success: true,
      verified: true,
      service: "Cà Xòi Coffee payOS Webhook",
      status: "ready",
    },
    { status: 200 }
  );
}

export async function HEAD() {
  return new Response(null, { status: 200 });
}

export async function POST(request: Request) {
  try {
    let payload: Record<string, any> | null = null;
    try {
      const rawText = await request.text();
      if (!rawText || !rawText.trim()) {
        return NextResponse.json(
          { success: true, verified: true, reason: "EMPTY_BODY_PING" },
          { status: 200 }
        );
      }
      payload = JSON.parse(rawText);
    } catch {
      return NextResponse.json(
        { success: true, ignored: true, reason: "INVALID_JSON" },
        { status: 200 }
      );
    }

    if (!payload || typeof payload !== "object" || Object.keys(payload).length === 0) {
      return NextResponse.json(
        { success: true, verified: true, reason: "EMPTY_PAYLOAD_PING" },
        { status: 200 }
      );
    }

    const data = payload.data && typeof payload.data === "object" ? payload.data : null;
    const signature = typeof payload.signature === "string" ? payload.signature.trim() : "";

    const cfg = await resolvePayOsConfig();

    // 1. Xử lý gói tin kiểm tra kết nối (Confirm Webhook) từ my.payos.vn -> luôn trả HTTP 200 OK khi hợp lệ
    const isPayOsVerificationProbe =
      !data ||
      Number(data.orderCode) === 123 ||
      String(data.description || "").trim().toUpperCase() === "VQRIO123";

    if (isPayOsVerificationProbe) {
      if (data && cfg.checksumKey && signature) {
        if (!verifyPayOsWebhookSignature(data, signature, cfg.checksumKey)) {
          return NextResponse.json(
            {
              success: false,
              message:
                "Chữ ký xác thực Webhook không khớp PAYOS_CHECKSUM_KEY trên máy chủ. Vui lòng kiểm tra lại Checksum Key.",
            },
            { status: 401 }
          );
        }
      }

      return NextResponse.json(
        {
          success: true,
          verified: true,
          message: "payOS Webhook verified successfully.",
        },
        { status: 200 }
      );
    }

    // 2. Bắt buộc kiểm tra khóa & xác thực chữ ký HMAC-SHA256 cho mọi giao dịch thanh toán thật
    if (!cfg.checksumKey) {
      return NextResponse.json(
        { success: false, message: "payOS chưa được cấu hình PAYOS_CHECKSUM_KEY trên máy chủ." },
        { status: 503 }
      );
    }

    if (!verifyPayOsWebhookSignature(data, signature, cfg.checksumKey)) {
      return NextResponse.json(
        { success: false, message: "Unauthorized. Chữ ký payOS (signature) không hợp lệ." },
        { status: 401 }
      );
    }

    // 3. Chỉ xử lý giao dịch thành công (code === "00" và amount > 0)
    const isSuccessCode = String(payload.code || data?.code || "") === "00";
    if (!isSuccessCode || payload.success === false || !data) {
      return NextResponse.json(
        { success: true, ignored: true, reason: "NON_SUCCESS_PAYOS_EVENT" },
        { status: 200 }
      );
    }

    const transferAmount = Number(data.amount ?? 0);
    if (!Number.isFinite(transferAmount) || transferAmount <= 0) {
      return NextResponse.json(
        { success: true, ignored: true, reason: "NON_POSITIVE_AMOUNT" },
        { status: 200 }
      );
    }

    const description = String(data.description || "").trim();
    const numericOrderCode =
      data.orderCode !== undefined && data.orderCode !== null ? String(data.orderCode).trim() : "";
    const paymentLinkId = data.paymentLinkId ? String(data.paymentLinkId).trim().slice(0, 128) : null;
    const referenceCode = data.reference ? String(data.reference).trim().slice(0, 128) : null;
    const accountNumber =
      (data.virtualAccountNumber || data.accountNumber)
        ? String(data.virtualAccountNumber || data.accountNumber)
            .replace(/\s+/g, "")
            .slice(0, 50)
        : null;
    const transactionDate = String(data.transactionDateTime || new Date().toISOString())
      .trim()
      .slice(0, 64);

    const rawTxKey =
      referenceCode ||
      (paymentLinkId ? `${paymentLinkId}_${numericOrderCode}` : "") ||
      crypto
        .createHash("sha256")
        .update(`payos|${numericOrderCode}|${transactionDate}|${transferAmount}|${description}`)
        .digest("hex");
    const txId = `payos_${rawTxKey}`.slice(0, 128);

    // 4. Tách mã đơn hàng từ cả description (VD: CF2611-003 / CF2611003) lẫn numeric orderCode của payOS
    const orderCodeCandidates = Array.from(
      new Set([
        ...extractOrderCodeCandidates(description),
        ...buildOrderCodeCandidatesFromPayOsNumeric(numericOrderCode),
      ])
    );

    // 5. Thực thi đối soát nguyên tử trong MySQL (ưu tiên khớp payos_payment_link_id / payos_order_code + order_code)
    const result = await processBankWebhookInMySql({
      sepayId: txId,
      gateway: "payOS",
      transactionDate,
      accountNumber,
      transferType: "in",
      transferAmount,
      content: description || `payOS #${numericOrderCode}`,
      referenceCode,
      orderCodeCandidates,
      payosOrderCode: numericOrderCode || null,
      payosPaymentLinkId: paymentLinkId,
      rawPayload: payload,
    });

    const ip = getTrustedClientIp(request);

    if (result.outcome === "MATCHED" && result.orderId && result.orderCode) {
      recordAuditLogInMySql({
        actorUsername: "webhook:payos",
        actorRole: "SYSTEM",
        action: "PAYOS_PAYMENT_MATCHED",
        targetType: "ORDER",
        targetId: result.orderCode,
        summary: `payOS tự động xác nhận ${transferAmount.toLocaleString("vi-VN")}đ cho đơn ${result.orderCode} (Ref: ${referenceCode || numericOrderCode})`,
        metadata: {
          txId,
          payosOrderCode: numericOrderCode,
          paymentLinkId,
          orderId: result.orderId,
          transferAmount,
          paidAmount: result.paidAmount,
          totalAmount: result.totalAmount,
          referenceCode,
        },
        ipAddress: ip,
      }).catch((err) => console.error("[payOS Webhook] Audit log error:", err));

      getOrderByIdFromMySql(result.orderId)
        .then((updatedOrder) => {
          if (updatedOrder) return sendOrderNotificationEmail(updatedOrder);
        })
        .catch((err) => console.error("[payOS Webhook] Email error:", err));
    } else if (result.outcome === "UNDERPAID" && result.orderCode) {
      recordAuditLogInMySql({
        actorUsername: "webhook:payos",
        actorRole: "SYSTEM",
        action: "PAYOS_PAYMENT_UNDERPAID",
        targetType: "ORDER",
        targetId: result.orderCode,
        summary: `payOS nhận thiếu tiền đơn ${result.orderCode}: +${transferAmount.toLocaleString("vi-VN")}đ (${Number(result.paidAmount || 0).toLocaleString("vi-VN")}đ / ${Number(result.totalAmount || 0).toLocaleString("vi-VN")}đ)`,
        metadata: {
          txId,
          payosOrderCode: numericOrderCode,
          transferAmount,
          paidAmount: result.paidAmount,
          totalAmount: result.totalAmount,
          shortfall: result.shortfall,
        },
        ipAddress: ip,
      }).catch((err) => console.error("[payOS Webhook] Audit log error:", err));
    } else if (result.outcome === "UNMATCHED") {
      recordAuditLogInMySql({
        actorUsername: "webhook:payos",
        actorRole: "SYSTEM",
        action: "PAYOS_TX_UNMATCHED",
        targetType: "BANK_TRANSACTION",
        targetId: txId,
        summary: `payOS nhận ${transferAmount.toLocaleString("vi-VN")}đ chưa khớp đơn hàng (ND: ${description.slice(0, 120)})`,
        metadata: { txId, payosOrderCode: numericOrderCode, transferAmount, description, orderCodeCandidates },
        ipAddress: ip,
      }).catch((err) => console.error("[payOS Webhook] Audit log error:", err));
    }

    return NextResponse.json(
      {
        success: true,
        outcome: result.outcome,
        orderCode: result.orderCode || null,
      },
      { status: 200 }
    );
  } catch (error) {
    console.error("[payOS Webhook Error]", error);
    return NextResponse.json(
      { success: false, message: "Internal error processing payOS webhook" },
      { status: 500 }
    );
  }
}
