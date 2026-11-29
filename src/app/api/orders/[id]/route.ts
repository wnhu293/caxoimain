import { NextResponse } from "next/server";
import {
  getOrderByIdFromMySql,
  updateOrderStatusInMySql,
  getBusinessSettingsFromMySql,
  recordAuditLogInMySql,
} from "@/lib/mysql";
import {
  getAuthenticatedStaff,
  getTrustedClientIp,
  requireStaffAuth,
  resolveRequestOrigin,
  verifySameOriginCsrf,
} from "@/lib/serverAuth";
import { isOrderPaidStatus } from "@/lib/paymentStatus";
import { createOrGetPayOsPaymentLink, resolvePayOsConfig } from "@/lib/payos";
import { syncOrderPaymentWithPayOs } from "@/lib/payosSync";
import { verifyOrderTokenForRecord } from "@/lib/orderToken";
import { Order } from "@/types";

export const dynamic = "force-dynamic";

const ALLOWED_STATUSES = new Set([
  "PENDING_PAYMENT",
  "CONFIRMED",
  "BREWING",
  "READY",
  "DELIVERING",
  "COMPLETED",
  "CANCELLED",
]);
const ALLOWED_PAYMENT_STATUSES = new Set([
  "UNPAID",
  "PENDING",
  "PARTIAL",
  "PAID",
  "MANUAL_PAID",
  "REFUNDED",
]);

function extractSignedAdminToken(request: Request): string {
  const { searchParams } = new URL(request.url);
  return (searchParams.get("token") || request.headers.get("x-order-token") || "").trim();
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  // Cách A: Đã đăng nhập quyền SUPER_ADMIN hoặc STORE_MANAGER
  const staffAuth = await requireStaffAuth(request, {
    roles: ["SUPER_ADMIN", "STORE_MANAGER"],
  });

  // Cách B: Có chữ ký HMAC-SHA256 hợp lệ từ ORDER_LINK_SECRET
  const signedToken = extractSignedAdminToken(request);

  // Chặn sớm nếu không có cả phiên Admin lẫn token chữ ký
  if (!staffAuth.ok && !signedToken) {
    return NextResponse.json(
      { success: false, message: "Forbidden. Chỉ Quản trị viên mới có quyền kiểm tra chi tiết đơn hàng." },
      { status: 403 }
    );
  }

  let order = await getOrderByIdFromMySql(id);

  if (!staffAuth.ok) {
    const validSignedToken = verifyOrderTokenForRecord(id, order, signedToken);
    if (!validSignedToken) {
      return NextResponse.json(
        { success: false, message: "Forbidden. Liên kết kiểm tra đơn hàng không hợp lệ hoặc không có quyền truy cập." },
        { status: 403 }
      );
    }
  }

  if (!order) {
    return NextResponse.json(
      { success: false, message: "Không tìm thấy đơn hàng" },
      { status: 404 }
    );
  }

  let payosConfigured: boolean | undefined = undefined;
  let payosInitError: string | undefined = undefined;

  if (
    order.paymentMethod === "VIETQR_BANKING" &&
    order.status !== "CANCELLED" &&
    !isOrderPaidStatus(order.paymentStatus)
  ) {
    try {
      const cfg = await resolvePayOsConfig();
      payosConfigured = cfg.isConfigured;

      if (cfg.isConfigured) {
        if (order.status === "PENDING_PAYMENT" && (!order.payosQrCode || !order.payosCheckoutUrl)) {
          const origin = resolveRequestOrigin(request).replace(/\/+$/, "");
          const linkRes = await createOrGetPayOsPaymentLink({
            order,
            returnUrl: `${origin}/cart?payos=success`,
            cancelUrl: `${origin}/cart?payos=cancel`,
          });

          if (linkRes.ok) {
            order = {
              ...order,
              payosOrderCode: linkRes.data.orderCode,
              payosPaymentLinkId: linkRes.data.paymentLinkId,
              payosCheckoutUrl: linkRes.data.checkoutUrl,
              payosQrCode: linkRes.data.qrCode,
              payosBin: linkRes.data.bin,
              payosAccountNumber: linkRes.data.accountNumber,
              payosAccountName: linkRes.data.accountName,
              payosDescription: linkRes.data.description,
              payosAmount: linkRes.data.amount,
            };
            if (linkRes.alreadyPaid) {
              const syncRes = await syncOrderPaymentWithPayOs(order, {
                force: true,
                ipAddress: getTrustedClientIp(request),
              });
              order = syncRes.order;
            }
          } else {
            payosInitError = linkRes.message;
          }
        } else {
          const syncRes = await syncOrderPaymentWithPayOs(order, {
            ipAddress: getTrustedClientIp(request),
          });
          order = syncRes.order;
        }
      }
    } catch (syncErr: any) {
      console.warn("[Orders GET] payOS active sync warning:", syncErr);
      payosInitError = syncErr?.message || "Lỗi khởi tạo liên kết thanh toán payOS.";
    }
  }

  const settings = await getBusinessSettingsFromMySql();
  const responseOrder: Order = { ...order, trackingToken: undefined };

  return NextResponse.json({
    success: true,
    data: responseOrder,
    isOwner: true,
    settings,
    payosConfigured,
    payosInitError,
  });
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await requireStaffAuth(request, { permission: "orders.update_status" });
  if (!auth.ok) return auth.response;

  const { id } = await params;
  const body = await request.json();

  const currentOrder = await getOrderByIdFromMySql(id);
  if (!currentOrder) {
    return NextResponse.json(
      { success: false, message: "Không tìm thấy đơn hàng" },
      { status: 404 }
    );
  }

  const targetStatus = body.status ? String(body.status) : currentOrder.status;
  if (!ALLOWED_STATUSES.has(targetStatus)) {
    return NextResponse.json(
      { success: false, message: "Trạng thái đơn hàng không hợp lệ." },
      { status: 400 }
    );
  }

  // Đổi trạng thái thanh toán hoặc phí ship chỉ dành cho SUPER_ADMIN / STORE_MANAGER / CASHIER
  const isFinancialChange = body.paymentStatus !== undefined || body.deliveryFee !== undefined;
  if (
    isFinancialChange &&
    !["SUPER_ADMIN", "STORE_MANAGER", "CASHIER"].includes(auth.staff.role)
  ) {
    return NextResponse.json(
      { success: false, message: "Chỉ Chủ quán, Quản lý hoặc Thu ngân mới có quyền sửa thanh toán và phí giao hàng." },
      { status: 403 }
    );
  }

  if (body.paymentStatus !== undefined && !ALLOWED_PAYMENT_STATUSES.has(String(body.paymentStatus))) {
    return NextResponse.json(
      { success: false, message: "Trạng thái thanh toán không hợp lệ." },
      { status: 400 }
    );
  }

  let validatedDeliveryFee: number | undefined = undefined;
  if (body.deliveryFee !== undefined) {
    const parsedFee = Number(body.deliveryFee);
    if (!Number.isFinite(parsedFee) || parsedFee < 0 || parsedFee > 500000) {
      return NextResponse.json(
        { success: false, message: "Phí giao hàng phải nằm trong khoảng từ 0đ đến 500.000đ." },
        { status: 400 }
      );
    }
    validatedDeliveryFee = Math.round(parsedFee);
  }

  // Nếu xác nhận đã thanh toán khi đơn đang chờ thanh toán, tự động chuyển sang CONFIRMED (trừ khi đã gửi status khác)
  const effectiveStatus =
    isOrderPaidStatus(body.paymentStatus) && currentOrder.status === "PENDING_PAYMENT" && !body.status
      ? "CONFIRMED"
      : targetStatus;

  const ok = await updateOrderStatusInMySql(currentOrder.id, effectiveStatus, {
    baristaNotes: body.baristaNotes !== undefined ? String(body.baristaNotes).slice(0, 300) : undefined,
    paymentStatus: body.paymentStatus !== undefined ? String(body.paymentStatus) : undefined,
    shipperName: body.shipperName !== undefined ? String(body.shipperName).trim().slice(0, 100) : undefined,
    shipperPhone: body.shipperPhone !== undefined ? String(body.shipperPhone).trim().slice(0, 20) : undefined,
    estimatedDeliveryTime:
      body.estimatedDeliveryTime !== undefined ? String(body.estimatedDeliveryTime).trim().slice(0, 80) : undefined,
    trackingNotes: body.trackingNotes !== undefined ? String(body.trackingNotes).trim().slice(0, 300) : undefined,
    deliveryNotes: body.deliveryNotes !== undefined ? String(body.deliveryNotes).trim().slice(0, 300) : undefined,
    deliveryFee: validatedDeliveryFee,
  });

  if (!ok) {
    return NextResponse.json(
      { success: false, message: "Lỗi cập nhật đơn hàng." },
      { status: 500 }
    );
  }

  const updatedOrder = await getOrderByIdFromMySql(currentOrder.id);

  // Ghi Nhật Ký Kiểm Toán cho thay đổi tài chính (thanh toán / phí ship) hoặc hủy đơn
  if (isFinancialChange || effectiveStatus === "CANCELLED") {
    const ip = getTrustedClientIp(request);
    const changes: string[] = [];
    if (body.paymentStatus !== undefined && body.paymentStatus !== currentOrder.paymentStatus) {
      changes.push(`Thanh toán: ${currentOrder.paymentStatus} -> ${body.paymentStatus}`);
    }
    if (validatedDeliveryFee !== undefined && validatedDeliveryFee !== currentOrder.deliveryFee) {
      changes.push(
        `Phí ship: ${currentOrder.deliveryFee.toLocaleString("vi-VN")}đ -> ${validatedDeliveryFee.toLocaleString("vi-VN")}đ`
      );
    }
    if (effectiveStatus !== currentOrder.status) {
      changes.push(`Trạng thái: ${currentOrder.status} -> ${effectiveStatus}`);
    }

    if (changes.length > 0) {
      await recordAuditLogInMySql({
        actorId: auth.staff.id,
        actorUsername: auth.staff.username,
        actorRole: auth.staff.role,
        action:
          body.paymentStatus !== undefined
            ? "ORDER_PAYMENT_UPDATED"
            : validatedDeliveryFee !== undefined
            ? "ORDER_DELIVERY_FEE_UPDATED"
            : "ORDER_STATUS_UPDATED",
        targetType: "ORDER",
        targetId: currentOrder.orderCode,
        summary: `Đơn ${currentOrder.orderCode}: ${changes.join(" | ")}`,
        metadata: {
          orderId: currentOrder.id,
          oldTotal: currentOrder.totalAmount,
          newTotal: updatedOrder?.totalAmount,
        },
        ipAddress: ip,
      });
    }
  }

  return NextResponse.json({
    success: true,
    message: "Cập nhật đơn hàng thành công",
    data: updatedOrder ? { ...updatedOrder, trackingToken: undefined } : null,
  });
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const csrfError = verifySameOriginCsrf(request);
  if (csrfError) return csrfError;

  const { id } = await params;
  const { searchParams } = new URL(request.url);
  const reason = (searchParams.get("reason") || "Hủy đơn hàng").trim().slice(0, 200);
  const ip = getTrustedClientIp(request);

  const currentOrder = await getOrderByIdFromMySql(id);
  if (!currentOrder) {
    return NextResponse.json(
      { success: false, message: "Không tìm thấy đơn hàng" },
      { status: 404 }
    );
  }

  if (currentOrder.status === "COMPLETED") {
    return NextResponse.json(
      { success: false, message: "Không thể hủy đơn hàng đã hoàn tất." },
      { status: 400 }
    );
  }
  if (currentOrder.status === "CANCELLED") {
    return NextResponse.json({
      success: true,
      message: "Đơn hàng đã được hủy trước đó.",
      data: { ...currentOrder, trackingToken: undefined },
    });
  }

  const staff = await getAuthenticatedStaff(request);
  const isAuthorizedStaff = Boolean(
    staff &&
      (staff.role === "SUPER_ADMIN" ||
        staff.role === "STORE_MANAGER" ||
        staff.permissions.includes("orders.cancel"))
  );

  const signedToken = extractSignedAdminToken(request);
  const hasValidAdminToken =
    !isAuthorizedStaff && Boolean(signedToken)
      ? verifyOrderTokenForRecord(id, currentOrder, signedToken)
      : false;

  if (!isAuthorizedStaff && !hasValidAdminToken) {
    return NextResponse.json(
      { success: false, message: "Forbidden. Chỉ Quản trị viên mới có quyền thao tác trên đơn hàng này." },
      { status: 403 }
    );
  }

  await updateOrderStatusInMySql(currentOrder.id, "CANCELLED", {
    trackingNotes: reason,
  });

  await recordAuditLogInMySql({
    actorId: isAuthorizedStaff && staff ? staff.id : null,
    actorUsername: isAuthorizedStaff && staff ? staff.username : "admin:signed-link",
    actorRole: isAuthorizedStaff && staff ? staff.role : "SUPER_ADMIN",
    action: "ORDER_CANCELLED",
    targetType: "ORDER",
    targetId: currentOrder.orderCode,
    summary: `Hủy đơn ${currentOrder.orderCode} (${reason})`,
    metadata: { orderId: currentOrder.id, previousStatus: currentOrder.status },
    ipAddress: ip,
  });

  const updatedOrder = await getOrderByIdFromMySql(currentOrder.id);

  return NextResponse.json({
    success: true,
    message: "Hủy đơn hàng thành công",
    data: updatedOrder ? { ...updatedOrder, trackingToken: undefined } : null,
  });
}
