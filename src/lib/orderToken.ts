import crypto from "node:crypto";

function getOrderLinkSecret(): string {
  const raw = process.env.ORDER_LINK_SECRET;
  if (!raw) return "";
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function normalizeOrderIdentifier(orderId: string): string {
  return String(orderId || "").trim().toUpperCase();
}

/**
 * Tạo chữ ký HMAC-SHA256 cho mã đơn hàng dành riêng cho Admin/Chủ quán.
 * Tuyệt đối chỉ gọi ở phía Server (ví dụ khi gửi email thông báo cho Admin).
 */
export function signOrderToken(orderId: string): string {
  const secret = getOrderLinkSecret();
  const normalizedId = normalizeOrderIdentifier(orderId);
  if (!secret || !normalizedId) {
    return "";
  }

  return crypto
    .createHmac("sha256", secret)
    .update(`caxoi:order:${normalizedId}`)
    .digest("hex");
}

/**
 * Xác thực chữ ký HMAC-SHA256 bằng crypto.timingSafeEqual để chống timing attack.
 */
export function verifyOrderToken(orderId: string, token?: string | null): boolean {
  const secret = getOrderLinkSecret();
  const normalizedId = normalizeOrderIdentifier(orderId);
  if (!secret || !normalizedId || !token || typeof token !== "string") {
    return false;
  }

  const candidateHex = token.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(candidateHex)) {
    return false;
  }

  const expectedHex = signOrderToken(normalizedId);
  if (!expectedHex || expectedHex.length !== 64) {
    return false;
  }

  try {
    const expectedBuf = Buffer.from(expectedHex, "hex");
    const candidateBuf = Buffer.from(candidateHex, "hex");
    if (expectedBuf.length !== 32 || candidateBuf.length !== 32) {
      return false;
    }
    return crypto.timingSafeEqual(expectedBuf, candidateBuf);
  } catch {
    return false;
  }
}

/**
 * Kiểm tra token hợp lệ với tham số URL hoặc bản ghi đơn hàng (hỗ trợ cả orderCode và id).
 */
export function verifyOrderTokenForRecord(
  idParam: string,
  order: { id: string; orderCode: string } | null | undefined,
  token?: string | null
): boolean {
  if (!token) return false;
  if (verifyOrderToken(idParam, token)) {
    return true;
  }
  if (order) {
    if (order.orderCode && verifyOrderToken(order.orderCode, token)) {
      return true;
    }
    if (order.id && verifyOrderToken(order.id, token)) {
      return true;
    }
  }
  return false;
}

/**
 * Sinh đường dẫn xem chi tiết đơn hàng kèm token HMAC dành riêng cho Admin.
 */
export function buildSignedAdminOrderUrl(baseUrl: string, orderCodeOrId: string): string {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const encodedId = encodeURIComponent(orderCodeOrId);
  const token = signOrderToken(orderCodeOrId);
  if (!token) {
    return `${cleanBase}/order/${encodedId}`;
  }
  return `${cleanBase}/order/${encodedId}?token=${encodeURIComponent(token)}`;
}
