import crypto from "node:crypto";
import { Order } from "@/types";
import { safeEqualStrings } from "@/lib/password";
import {
  getPayOsCredentialsFromMySql,
  saveOrderPayOsLinkInMySql,
} from "@/lib/mysql";

const PAYOS_API_BASE = "https://api-merchant.payos.vn";

export interface PayOsConfig {
  clientId: string;
  apiKey: string;
  checksumKey: string;
  webhookUrl: string;
  isConfigured: boolean;
  source: "env" | "database" | "none";
  missingVars: string[];
}

export interface PayOsPaymentLinkData {
  bin: string;
  accountNumber: string;
  accountName: string;
  amount: number;
  description: string;
  orderCode: number;
  currency: string;
  paymentLinkId: string;
  status: string;
  checkoutUrl: string;
  qrCode: string;
}

export interface PayOsTransactionItem {
  reference: string;
  amount: number;
  accountNumber?: string;
  description?: string;
  transactionDateTime?: string;
  virtualAccountNumber?: string;
  virtualAccountName?: string;
  counterAccountBankName?: string;
  counterAccountName?: string;
  counterAccountNumber?: string;
}

export interface PayOsPaymentStatusInfo {
  id: string;
  orderCode: number;
  amount: number;
  amountPaid: number;
  amountRemaining: number;
  status: string;
  transactions: PayOsTransactionItem[];
  raw: any;
}

function cleanEnv(val?: string | null): string {
  if (!val) return "";
  const trimmed = val.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function resolveDefaultSiteUrl(): string {
  const siteUrl = cleanEnv(process.env.APP_PUBLIC_URL || process.env.NEXT_PUBLIC_SITE_URL);
  if (siteUrl) return siteUrl.replace(/\/+$/, "");
  if (process.env.VERCEL_PROJECT_PRODUCTION_URL) {
    return `https://${cleanEnv(process.env.VERCEL_PROJECT_PRODUCTION_URL).replace(/^https?:\/\//, "").replace(/\/+$/, "")}`;
  }
  if (process.env.VERCEL_URL) {
    return `https://${cleanEnv(process.env.VERCEL_URL).replace(/^https?:\/\//, "").replace(/\/+$/, "")}`;
  }
  return "http://localhost:3000";
}

function buildConfigObject(params: {
  clientId: string;
  apiKey: string;
  checksumKey: string;
  webhookUrl: string;
  source: "env" | "database" | "none";
}): PayOsConfig {
  const missingVars: string[] = [];
  if (!params.clientId) missingVars.push("PAYOS_CLIENT_ID");
  if (!params.apiKey) missingVars.push("PAYOS_API_KEY");
  if (!params.checksumKey) missingVars.push("PAYOS_CHECKSUM_KEY");

  const defaultWebhook = `${resolveDefaultSiteUrl()}/api/webhooks/payos`;

  return {
    clientId: params.clientId,
    apiKey: params.apiKey,
    checksumKey: params.checksumKey,
    webhookUrl: params.webhookUrl || defaultWebhook,
    isConfigured: missingVars.length === 0,
    source: missingVars.length === 0 ? params.source : "none",
    missingVars,
  };
}

let dbCredsCache: {
  expiresAt: number;
  data: { clientId: string; apiKey: string; checksumKey: string; webhookUrl: string } | null;
} | null = null;

export function invalidatePayOsConfigCache(): void {
  dbCredsCache = null;
}

/**
 * Đọc cấu hình payOS đồng bộ từ biến môi trường phía Server (process.env).
 */
export function getPayOsConfig(): PayOsConfig {
  const clientId = cleanEnv(process.env.PAYOS_CLIENT_ID);
  const apiKey = cleanEnv(process.env.PAYOS_API_KEY);
  const checksumKey = cleanEnv(process.env.PAYOS_CHECKSUM_KEY);
  const webhookUrl = cleanEnv(process.env.PAYOS_WEBHOOK_URL);

  return buildConfigObject({
    clientId,
    apiKey,
    checksumKey,
    webhookUrl,
    source: clientId && apiKey && checksumKey ? "env" : "none",
  });
}

/**
 * Đọc cấu hình payOS phía Server với cơ chế ưu tiên:
 * 1. Biến môi trường Server (`PAYOS_CLIENT_ID`, `PAYOS_API_KEY`, `PAYOS_CHECKSUM_KEY`, `PAYOS_WEBHOOK_URL`) trên Vercel / Hostinger.
 * 2. Fallback tự động sang cấu hình lưu trong MySQL (`business_settings`) nếu Admin cấu hình qua trang Quản trị.
 */
export async function resolvePayOsConfig(): Promise<PayOsConfig> {
  const envClientId = cleanEnv(process.env.PAYOS_CLIENT_ID);
  const envApiKey = cleanEnv(process.env.PAYOS_API_KEY);
  const envChecksumKey = cleanEnv(process.env.PAYOS_CHECKSUM_KEY);
  const envWebhookUrl = cleanEnv(process.env.PAYOS_WEBHOOK_URL);

  if (envClientId && envApiKey && envChecksumKey) {
    return buildConfigObject({
      clientId: envClientId,
      apiKey: envApiKey,
      checksumKey: envChecksumKey,
      webhookUrl: envWebhookUrl,
      source: "env",
    });
  }

  const now = Date.now();
  if (!dbCredsCache || now >= dbCredsCache.expiresAt) {
    const dbData = await getPayOsCredentialsFromMySql();
    dbCredsCache = {
      expiresAt: now + 15_000,
      data: dbData,
    };
  }

  const dbCreds = dbCredsCache.data;
  const clientId = envClientId || cleanEnv(dbCreds?.clientId);
  const apiKey = envApiKey || cleanEnv(dbCreds?.apiKey);
  const checksumKey = envChecksumKey || cleanEnv(dbCreds?.checksumKey);
  const webhookUrl = envWebhookUrl || cleanEnv(dbCreds?.webhookUrl);

  const usedDb = Boolean(
    (!envClientId && dbCreds?.clientId) ||
      (!envApiKey && dbCreds?.apiKey) ||
      (!envChecksumKey && dbCreds?.checksumKey)
  );

  return buildConfigObject({
    clientId,
    apiKey,
    checksumKey,
    webhookUrl,
    source: usedDb ? "database" : "env",
  });
}

function sortObjDataByKey(obj: Record<string, any>): Record<string, any> {
  return Object.keys(obj)
    .sort()
    .reduce<Record<string, any>>((acc, key) => {
      acc[key] = obj[key];
      return acc;
    }, {});
}

function convertObjToQueryStr(obj: Record<string, any>): string {
  return Object.keys(obj)
    .filter((key) => obj[key] !== undefined)
    .map((key) => {
      let value = obj[key];
      if (value && Array.isArray(value)) {
        value = JSON.stringify(
          value.map((val) => (val && typeof val === "object" ? sortObjDataByKey(val) : val))
        );
      } else if (value && typeof value === "object") {
        value = JSON.stringify(sortObjDataByKey(value));
      }
      if ([null, undefined, "undefined", "null"].includes(value)) {
        value = "";
      }
      return `${key}=${value}`;
    })
    .join("&");
}

/**
 * Tính chữ ký HMAC-SHA256 chuẩn payOS cho object `data` (dùng cho Webhook & Payment Request).
 */
export function computePayOsDataSignature(
  data: Record<string, any>,
  checksumKey: string
): string {
  const sorted = sortObjDataByKey(data);
  const queryStr = convertObjToQueryStr(sorted);
  return crypto.createHmac("sha256", checksumKey).update(queryStr).digest("hex");
}

export function verifyPayOsWebhookSignature(
  data: Record<string, any> | null | undefined,
  signature: string | null | undefined,
  checksumKey: string
): boolean {
  if (!data || typeof data !== "object" || !signature || !checksumKey) {
    return false;
  }
  const expected = computePayOsDataSignature(data, checksumKey);
  return safeEqualStrings(expected.toLowerCase(), String(signature).trim().toLowerCase());
}

/**
 * Sinh mã orderCode dạng số nguyên dương cho payOS từ mã đơn hàng của quán.
 * Ví dụ: "CF2611-003" -> 2611003, "CX-1024" -> 1024.
 */
export function derivePayOsNumericOrderCode(orderCode: string): number {
  const digits = String(orderCode || "").replace(/[^\d]/g, "");
  if (digits.length >= 4 && digits.length <= 15) {
    const parsed = Number(digits);
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      return parsed;
    }
  }
  const hashHex = crypto.createHash("sha256").update(String(orderCode)).digest("hex").slice(0, 10);
  return (parseInt(hashHex, 16) % 900000000) + 100000000;
}

function deriveCollisionSafePayOsOrderCode(baseCode: number, attempt: number): number {
  const baseStr = String(baseCode).slice(0, 10);
  const randSuffix = String(((Date.now() + attempt * 97) % 8999) + 1000);
  const combined = Number(`${baseStr}${randSuffix}`);
  if (Number.isSafeInteger(combined) && combined > 0) {
    return combined;
  }
  return (Date.now() % 900000000000) + 100000000000 + attempt;
}

/**
 * Chuẩn hóa nội dung chuyển khoản cho payOS:
 * Tài khoản ngân hàng không liên kết trực tiếp trên payOS (như Sacombank) chỉ cho phép tối đa 9 ký tự chữ-số.
 * Ví dụ: "CF2611-003" -> "CF2611003" (đúng 9 ký tự, khớp 100% bộ tách mã đơn của hệ thống).
 */
export function formatPayOsTransferDescriptions(
  orderCode: string,
  numericOrderCode: number
): { primary: string; shortFallback: string } {
  const alnum = String(orderCode || "")
    .replace(/[^A-Za-z0-9]/g, "")
    .toUpperCase();
  const digits = String(orderCode || "").replace(/[^\d]/g, "");

  if (alnum && alnum.length <= 9) {
    return { primary: alnum, shortFallback: alnum };
  }

  const shortFallback =
    digits.length >= 4
      ? `CF${digits.slice(-7)}`.slice(0, 9)
      : (alnum || `DH${numericOrderCode}`).slice(0, 9);

  return {
    primary: (alnum || shortFallback).slice(0, 25),
    shortFallback,
  };
}

/**
 * Suy ngược các ứng viên mã đơn Cà Xòi từ numeric orderCode của payOS (VD: 2611003 -> "CF2611-003").
 */
export function buildOrderCodeCandidatesFromPayOsNumeric(
  numericCode: number | string | null | undefined
): string[] {
  const digits = String(numericCode ?? "").replace(/[^\d]/g, "");
  if (!digits) return [];
  const candidates: string[] = [];
  if (digits.length >= 7 && digits.length <= 10) {
    candidates.push(`CF${digits.slice(0, 4)}-${digits.slice(4)}`);
  }
  if (digits.length > 10) {
    // Trường hợp mã orderCode có hậu tố tránh trùng lặp 4 số ở cuối
    const baseDigits = digits.slice(0, -4);
    if (baseDigits.length >= 7) {
      candidates.push(`CF${baseDigits.slice(0, 4)}-${baseDigits.slice(4)}`);
    }
  }
  if (digits.length >= 3 && digits.length <= 6) {
    candidates.push(`CX-${digits}`);
  }
  return candidates;
}

async function requestPayOsPaymentCreation(params: {
  cfg: PayOsConfig;
  numericOrderCode: number;
  amount: number;
  description: string;
  order: Order;
  returnUrl: string;
  cancelUrl: string;
}): Promise<{ status: number; json: any }> {
  const { cfg, numericOrderCode, amount, description, order, returnUrl, cancelUrl } = params;
  const signatureData = {
    amount,
    cancelUrl,
    description,
    orderCode: numericOrderCode,
    returnUrl,
  };
  const signature = computePayOsDataSignature(signatureData, cfg.checksumKey);

  const items = (order.items || []).slice(0, 20).map((item) => ({
    name: `${item.productName}${item.variantName ? ` (${item.variantName})` : ""}`.slice(0, 60),
    quantity: Math.max(1, Math.round(Number(item.quantity) || 1)),
    price: Math.max(0, Math.round(Number(item.unitPrice) || 0)),
  }));

  const body = {
    orderCode: numericOrderCode,
    amount,
    description,
    buyerName: (order.recipientName || "").slice(0, 80) || undefined,
    buyerPhone: (order.recipientPhone || "").slice(0, 20) || undefined,
    items: items.length > 0 ? items : undefined,
    cancelUrl,
    returnUrl,
    signature,
  };

  const res = await fetch(`${PAYOS_API_BASE}/v2/payment-requests`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-client-id": cfg.clientId,
      "x-api-key": cfg.apiKey,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(12000),
  });

  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

/**
 * Tạo (hoặc lấy lại từ MySQL cache nếu đã tồn tại) liên kết thanh toán & mã QR động trên payOS.
 */
export async function createOrGetPayOsPaymentLink(params: {
  order: Order;
  returnUrl: string;
  cancelUrl: string;
}): Promise<
  | { ok: true; data: PayOsPaymentLinkData; alreadyPaid?: boolean }
  | { ok: false; message: string; code?: string; configured?: boolean }
> {
  const cfg = await resolvePayOsConfig();
  if (!cfg.isConfigured) {
    return {
      ok: false,
      configured: false,
      message: "payOS chưa được cấu hình (thiếu PAYOS_CLIENT_ID / PAYOS_API_KEY / PAYOS_CHECKSUM_KEY).",
    };
  }

  const amount = Math.max(2000, Math.round(Number(params.order.totalAmount) || 0));
  const baseNumericOrderCode = derivePayOsNumericOrderCode(params.order.orderCode);
  const { primary: primaryDesc, shortFallback: shortDesc } = formatPayOsTransferDescriptions(
    params.order.orderCode,
    baseNumericOrderCode
  );

  // 1. Nếu đơn hàng đã lưu sẵn QR payOS hợp lệ với đúng số tiền -> tái sử dụng ngay (không mất qrCode khi F5)
  if (
    params.order.payosQrCode &&
    params.order.payosOrderCode &&
    Math.round(Number(params.order.payosAmount || 0)) === amount
  ) {
    const cachedData: PayOsPaymentLinkData = {
      bin: params.order.payosBin || "",
      accountNumber: params.order.payosAccountNumber || "",
      accountName: params.order.payosAccountName || "",
      amount,
      description: params.order.payosDescription || shortDesc,
      orderCode: Number(params.order.payosOrderCode),
      currency: "VND",
      paymentLinkId: params.order.payosPaymentLinkId || "",
      status: "PENDING",
      checkoutUrl:
        params.order.payosCheckoutUrl ||
        (params.order.payosPaymentLinkId ? `https://pay.payos.vn/web/${params.order.payosPaymentLinkId}` : ""),
      qrCode: params.order.payosQrCode,
    };

    const liveCheck = await getPayOsPaymentLinkInfo(
      params.order.payosPaymentLinkId || params.order.payosOrderCode,
      cfg
    );
    if (liveCheck.ok) {
      if (liveCheck.data.status === "PAID") {
        return { ok: true, data: { ...cachedData, status: "PAID" }, alreadyPaid: true };
      }
      if (!["CANCELLED", "EXPIRED"].includes(liveCheck.data.status)) {
        return { ok: true, data: { ...cachedData, status: liveCheck.data.status } };
      }
    } else {
      // Nếu tạm thời timeout khi hỏi trạng thái, vẫn trả QR đã lưu để khách quét bình thường
      return { ok: true, data: cachedData };
    }
  }

  // 2. Tạo liên kết thanh toán mới trên payOS (tự động xử lý trùng mã 231 & giới hạn 9 ký tự description)
  let candidateOrderCode =
    params.order.payosOrderCode === baseNumericOrderCode
      ? deriveCollisionSafePayOsOrderCode(baseNumericOrderCode, 1)
      : baseNumericOrderCode;
  let activeDesc = shortDesc; // Mặc định ưu tiên chuỗi <= 9 ký tự (VD: CF2611003) để tương thích mọi ngân hàng trên payOS
  if (primaryDesc.length <= 9) {
    activeDesc = primaryDesc;
  }

  let lastStatus = 500;
  let lastJson: any = null;

  for (let attempt = 1; attempt <= 3; attempt++) {
    const { status, json } = await requestPayOsPaymentCreation({
      cfg,
      numericOrderCode: candidateOrderCode,
      amount,
      description: activeDesc,
      order: params.order,
      returnUrl: params.returnUrl,
      cancelUrl: params.cancelUrl,
    });
    lastStatus = status;
    lastJson = json;

    if (json?.code === "00" && json?.data?.qrCode) {
      const linkData = json.data as PayOsPaymentLinkData;
      await saveOrderPayOsLinkInMySql(params.order.id, {
        orderCode: Number(linkData.orderCode || candidateOrderCode),
        paymentLinkId: String(linkData.paymentLinkId || ""),
        checkoutUrl: String(linkData.checkoutUrl || ""),
        qrCode: String(linkData.qrCode || ""),
        bin: String(linkData.bin || ""),
        accountNumber: String(linkData.accountNumber || ""),
        accountName: String(linkData.accountName || ""),
        description: String(linkData.description || activeDesc),
        amount: Number(linkData.amount || amount),
      });
      return { ok: true, data: linkData };
    }

    // Mã "231" của payOS: orderCode đã tồn tại trên payOS -> kiểm tra xem đã PAID chưa, nếu chưa thì sinh mã mới để lấy đủ qrCode
    if (String(json?.code) === "231") {
      const existing = await getPayOsPaymentLinkInfo(candidateOrderCode, cfg);
      if (existing.ok && existing.data.status === "PAID" && existing.data.amountPaid >= amount) {
        return {
          ok: true,
          alreadyPaid: true,
          data: {
            bin: params.order.payosBin || "",
            accountNumber: params.order.payosAccountNumber || "",
            accountName: params.order.payosAccountName || "",
            amount: existing.data.amount || amount,
            description: activeDesc,
            orderCode: existing.data.orderCode || candidateOrderCode,
            currency: "VND",
            paymentLinkId: existing.data.id,
            status: "PAID",
            checkoutUrl: `https://pay.payos.vn/web/${existing.data.id}`,
            qrCode: params.order.payosQrCode || "",
          },
        };
      }
      candidateOrderCode = deriveCollisionSafePayOsOrderCode(baseNumericOrderCode, attempt);
      continue;
    }

    // Nếu lỗi do độ dài/ký tự description, rút gọn về tối đa 9 ký tự chữ-số và thử lại ngay
    if (activeDesc.length > 9) {
      activeDesc = shortDesc.slice(0, 9);
      continue;
    }

    break;
  }

  return {
    ok: false,
    configured: true,
    code: String(lastJson?.code || lastStatus),
    message: lastJson?.desc || `Không thể tạo mã thanh toán payOS (HTTP ${lastStatus}).`,
  };
}

/**
 * Gọi API chính thức của payOS để đăng ký & xác thực Webhook URL.
 */
export async function confirmPayOsWebhookUrl(
  webhookUrl: string
): Promise<{ ok: boolean; message: string; code?: string; raw?: any }> {
  const cfg = await resolvePayOsConfig();
  if (!cfg.isConfigured) {
    return {
      ok: false,
      message: "Vui lòng cấu hình đủ PAYOS_CLIENT_ID, PAYOS_API_KEY và PAYOS_CHECKSUM_KEY trước khi xác thực Webhook.",
    };
  }

  const cleanUrl = webhookUrl.trim();
  if (!/^https?:\/\/.+/i.test(cleanUrl)) {
    return { ok: false, message: "Webhook URL phải bắt đầu bằng https:// (hoặc http://)." };
  }

  try {
    const res = await fetch(`${PAYOS_API_BASE}/confirm-webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-client-id": cfg.clientId,
        "x-api-key": cfg.apiKey,
      },
      body: JSON.stringify({ webhookUrl: cleanUrl }),
      signal: AbortSignal.timeout(15000),
    });
    const json = await res.json().catch(() => null);
    if (res.ok && json?.code === "00") {
      return {
        ok: true,
        code: "00",
        message: "payOS đã xác thực và kích hoạt Webhook URL thành công!",
        raw: json,
      };
    }
    return {
      ok: false,
      code: String(json?.code || res.status),
      message:
        json?.desc ||
        `payOS từ chối xác thực Webhook (HTTP ${res.status}). Đảm bảo URL là HTTPS công khai và phản hồi HTTP 200 OK.`,
      raw: json,
    };
  } catch (err: any) {
    return {
      ok: false,
      message: `Lỗi kết nối tới payOS: ${err?.message || "Timeout"}`,
    };
  }
}

/**
 * Truy vấn trực tiếp trạng thái đơn hàng từ payOS (`GET /v2/payment-requests/{idOrOrderCode}`).
 */
export async function getPayOsPaymentLinkInfo(
  idOrOrderCode: number | string,
  resolvedCfg?: PayOsConfig
): Promise<{ ok: true; data: PayOsPaymentStatusInfo } | { ok: false; code?: string; message: string }> {
  const cfg = resolvedCfg || (await resolvePayOsConfig());
  if (!cfg.isConfigured) {
    return { ok: false, message: "payOS chưa được cấu hình." };
  }

  const target = encodeURIComponent(String(idOrOrderCode).trim());
  if (!target) {
    return { ok: false, message: "Thiếu mã truy vấn payOS." };
  }

  try {
    const res = await fetch(`${PAYOS_API_BASE}/v2/payment-requests/${target}`, {
      method: "GET",
      headers: {
        "x-client-id": cfg.clientId,
        "x-api-key": cfg.apiKey,
      },
      cache: "no-store",
      signal: AbortSignal.timeout(6000),
    });

    const json = await res.json().catch(() => null);
    if (res.ok && json?.code === "00" && json?.data) {
      const d = json.data;
      return {
        ok: true,
        data: {
          id: String(d.id || ""),
          orderCode: Number(d.orderCode || (typeof idOrOrderCode === "number" ? idOrOrderCode : 0)),
          amount: Number(d.amount || 0),
          amountPaid: Number(d.amountPaid || 0),
          amountRemaining: Number(d.amountRemaining || 0),
          status: String(d.status || "PENDING").toUpperCase(),
          transactions: Array.isArray(d.transactions) ? d.transactions : [],
          raw: json,
        },
      };
    }

    return {
      ok: false,
      code: String(json?.code || res.status),
      message: json?.desc || `Không lấy được trạng thái payOS (HTTP ${res.status}).`,
    };
  } catch (err: any) {
    return {
      ok: false,
      message: err?.message || "Lỗi kết nối API payOS.",
    };
  }
}
