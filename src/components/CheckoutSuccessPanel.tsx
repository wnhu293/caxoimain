"use client";

import { useEffect, useRef, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import {
  CheckCircle2,
  Clock,
  Copy,
  ArrowLeft,
  RefreshCw,
  ExternalLink,
  AlertTriangle,
  Building,
  Phone,
} from "lucide-react";
import { Order } from "@/types";
import { formatVND, generateVietQrUrl, getTelHref } from "@/lib/utils";
import { isOrderPaidStatus } from "@/lib/paymentStatus";
import { getBankById } from "@/lib/vietqr";
import { useBusinessSettings } from "@/lib/useBusinessSettings";
import PaymentThankYouModal from "@/components/PaymentThankYouModal";

interface CheckoutSuccessPanelProps {
  order: Order;
  onOrderUpdated: (updates: Partial<Order>) => void;
  onReset: () => void;
}

export default function CheckoutSuccessPanel({
  order,
  onOrderUpdated,
  onReset,
}: CheckoutSuccessPanelProps) {
  const settings = useBusinessSettings();
  const [copied, setCopied] = useState(false);
  const [showThankYouModal, setShowThankYouModal] = useState(false);
  const [payosPayment, setPayosPayment] = useState<{
    bin?: string;
    checkoutUrl?: string;
    qrImageUrl?: string | null;
    fallbackQrImageUrl?: string | null;
    accountNumber?: string;
    accountName?: string;
    description?: string;
  } | null>(null);
  const [payosQrFallbackActive, setPayosQrFallbackActive] = useState(false);
  const [isCreatingPayOsLink, setIsCreatingPayOsLink] = useState(false);
  const [payosStatusNotice, setPayosStatusNotice] = useState<{
    configured: boolean;
    error?: string;
  } | null>(null);
  const [isCheckingPayment, setIsCheckingPayment] = useState(false);
  const [paymentCheckMsg, setPaymentCheckMsg] = useState<{
    type: "success" | "info" | "error";
    text: string;
  } | null>(null);

  const payosRequestedForRef = useRef<string | null>(null);
  const thankedRef = useRef(false);

  const isPaid = isOrderPaidStatus(order.paymentStatus);
  const isBankTransfer = order.paymentMethod === "VIETQR_BANKING";
  const isPendingPayment = isBankTransfer && !isPaid && order.status === "PENDING_PAYMENT";

  const markThankYouOnce = () => {
    if (thankedRef.current) return;
    thankedRef.current = true;
    setShowThankYouModal(true);
  };

  const requestPayOsLink = async (manualRetry = false) => {
    if (isCreatingPayOsLink) return;
    setIsCreatingPayOsLink(true);
    if (manualRetry) {
      setPayosStatusNotice(null);
    }
    try {
      const res = await fetch("/api/payments/payos/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orderId: order.id }),
      });
      const data = await res.json();

      if (data?.alreadyPaid && data?.orderData) {
        onOrderUpdated({
          paymentStatus: data.orderData.paymentStatus,
          status: data.orderData.status,
          paidAmount: data.orderData.paidAmount,
        });
        markThankYouOnce();
        return;
      }

      if (data?.success && data?.data) {
        setPayosQrFallbackActive(false);
        setPayosStatusNotice(null);
        setPayosPayment({
          bin: data.data.bin,
          checkoutUrl: data.data.checkoutUrl,
          qrImageUrl: data.data.qrImageUrl,
          fallbackQrImageUrl: data.data.fallbackQrImageUrl,
          accountNumber: data.data.accountNumber,
          accountName: data.data.accountName,
          description: data.data.description,
        });
      } else if (data?.configured === false) {
        setPayosStatusNotice({ configured: false });
      } else {
        payosRequestedForRef.current = null;
        setPayosStatusNotice({
          configured: true,
          error: data?.message || "Không thể khởi tạo mã thanh toán payOS.",
        });
      }
    } catch {
      payosRequestedForRef.current = null;
      if (manualRetry) {
        setPayosStatusNotice({
          configured: true,
          error: "Không thể kết nối máy chủ để tạo mã thanh toán payOS.",
        });
      }
    } finally {
      setIsCreatingPayOsLink(false);
    }
  };

  // Tự động khởi tạo mã QR động payOS khi đơn chọn chuyển khoản
  useEffect(() => {
    if (!isPendingPayment) return;
    const reqKey = `${order.id}:${order.totalAmount}`;
    if (payosRequestedForRef.current === reqKey) return;
    payosRequestedForRef.current = reqKey;

    requestPayOsLink(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [order.id, order.totalAmount, isPendingPayment]);

  // Tự động đồng bộ trạng thái thanh toán mỗi 4 giây (không cần vào /order/...)
  useEffect(() => {
    if (!isPendingPayment) return;
    let isMounted = true;
    let inFlight = false;

    const syncSilent = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const res = await fetch("/api/payments/payos/sync", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ orderId: order.id }),
        });
        const data = await res.json();
        if (!isMounted) return;
        if (data?.paid && data?.data) {
          onOrderUpdated({
            paymentStatus: data.data.paymentStatus,
            status: data.data.status,
            paidAmount: data.data.paidAmount,
          });
          setPaymentCheckMsg(null);
          markThankYouOnce();
        }
      } catch {
        // Ignore transient background poll errors
      } finally {
        inFlight = false;
      }
    };

    const handleFocus = () => {
      if (typeof document === "undefined" || document.visibilityState === "visible") {
        syncSilent();
      }
    };

    if (typeof window !== "undefined" && window.location.search.includes("payos=success")) {
      syncSilent();
      try {
        const clean = new URL(window.location.href);
        clean.searchParams.delete("payos");
        window.history.replaceState({}, "", clean.pathname + (clean.search || ""));
      } catch {}
    }

    const timer = setInterval(syncSilent, 4000);
    if (typeof window !== "undefined") {
      window.addEventListener("focus", handleFocus);
      document.addEventListener("visibilitychange", handleFocus);
    }

    return () => {
      isMounted = false;
      clearInterval(timer);
      if (typeof window !== "undefined") {
        window.removeEventListener("focus", handleFocus);
        document.removeEventListener("visibilitychange", handleFocus);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [order.id, isPendingPayment]);

  const handleManualCheckPayment = async () => {
    if (isCheckingPayment) return;
    setIsCheckingPayment(true);
    setPaymentCheckMsg(null);
    try {
      const res = await fetch("/api/payments/payos/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orderId: order.id }),
      });
      const data = await res.json();
      if (data?.paid && data?.data) {
        onOrderUpdated({
          paymentStatus: data.data.paymentStatus,
          status: data.data.status,
          paidAmount: data.data.paidAmount,
        });
        setPaymentCheckMsg({
          type: "success",
          text: data.message || "Đã xác nhận thanh toán thành công!",
        });
        markThankYouOnce();
      } else {
        setPaymentCheckMsg({
          type: data?.configured === false ? "error" : data?.success ? "info" : "error",
          text: data?.message || "Chưa ghi nhận giao dịch mới. Nếu bạn vừa chuyển, vui lòng đợi vài giây rồi bấm lại.",
        });
      }
    } catch {
      setPaymentCheckMsg({
        type: "error",
        text: "Không thể kết nối máy chủ để kiểm tra thanh toán.",
      });
    } finally {
      setIsCheckingPayment(false);
    }
  };

  const handleCopyContent = (text: string) => {
    navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const bankId = settings.vietqrBankId || "STB";
  const accountNo = settings.vietqrAccountNo || "040099738040";
  const accountName = settings.vietqrAccountName || "NGUYEN THI QUYNH NHU";
  const bankInfo = getBankById(payosPayment?.bin || bankId);

  const vietQrUrl = generateVietQrUrl({
    bankId,
    accountNo,
    accountName,
    amount: order.totalAmount,
    description: order.orderCode,
  });

  const displayAccountNo = payosPayment?.accountNumber || accountNo;
  const displayAccountName = payosPayment?.accountName || accountName;
  const displayTransferDesc = payosPayment?.description || order.orderCode;

  return (
    <div className="max-w-3xl mx-auto px-4 py-6 space-y-6">
      {/* Header Confirmation Banner (No link to /order/...) */}
      <div
        className={`rounded-3xl p-5 sm:p-6 border shadow-sm space-y-3 ${
          isPendingPayment
            ? "bg-gradient-to-r from-amber-50 via-orange-50/70 to-pink-50/50 border-amber-300"
            : "bg-gradient-to-r from-emerald-50 via-teal-50/60 to-white border-emerald-300"
        }`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            {isPendingPayment ? (
              <div className="w-10 h-10 rounded-2xl bg-amber-200 text-amber-800 flex items-center justify-center shrink-0">
                <Clock className="w-5 h-5 animate-spin" />
              </div>
            ) : (
              <div className="w-10 h-10 rounded-2xl bg-emerald-600 text-white flex items-center justify-center shrink-0 shadow-sm">
                <CheckCircle2 className="w-5 h-5" />
              </div>
            )}
            <div>
              <h1 className="text-base sm:text-lg font-black text-coffee-950">
                {isPendingPayment
                  ? "Đã tạo đơn hàng • Chờ quét mã thanh toán"
                  : "Đặt hàng thành công! Cảm ơn bạn đã ủng hộ Cà Xòi 🐾"}
              </h1>
              <p className="text-xs text-coffee-700 mt-0.5">
                {isPendingPayment
                  ? "Quý khách vui lòng quét mã VietQR bên dưới để quầy Barista bắt đầu pha chế."
                  : isPaid
                  ? "Đã xác nhận thanh toán thành công! Quầy Barista Cà Xòi đang chuẩn bị đồ uống cho bạn."
                  : "Quầy Barista Cà Xòi đã nhận đơn COD và đang chuẩn bị đồ uống cho bạn."}
              </p>
            </div>
          </div>

          <span className="text-xs font-black font-mono text-coffee-900 bg-white border border-amber-300 px-3 py-1.5 rounded-full shadow-xs">
            Mã đơn: #{order.orderCode}
          </span>
        </div>
      </div>

      {/* Dynamic VietQR / payOS Card when awaiting transfer */}
      {isPendingPayment && (
        <div className="bg-gradient-to-br from-amber-50 to-orange-50/50 rounded-3xl p-5 border border-amber-200 shadow-sm space-y-4">
          <div className="flex items-center justify-between border-b border-amber-200/80 pb-3">
            <div>
              <h2 className="font-bold text-sm text-coffee-900">
                Quét mã VietQR để thanh toán đơn hàng
              </h2>
              <p className="text-[11px] text-coffee-600 mt-0.5">
                Quét bằng mọi ứng dụng Ngân hàng (MBBank, Vietcombank, Techcombank, Momo...)
              </p>
            </div>
            <span className="text-xs font-bold text-caramel bg-white px-2.5 py-1 rounded-lg border border-amber-300">
              Chờ thanh toán
            </span>
          </div>

          <div className="flex flex-col sm:flex-row items-center gap-6 justify-center">
            <div className="relative w-full max-w-[320px] sm:max-w-[360px] shrink-0 select-none rounded-2xl overflow-hidden shadow-md border border-amber-200/80 bg-[#FAF3D9]">
              <Image
                src="/images/meo-xoi-qr-holder.jpg"
                alt="Mèo Xòi cầm mã VietQR"
                width={896}
                height={1200}
                unoptimized
                priority
                className="w-full h-auto block object-contain"
              />

              {payosPayment?.qrImageUrl ? (
                <div className="absolute left-[27.5%] top-[48.5%] w-[45%] h-[45%] flex flex-col items-center justify-between px-1.5 py-1.5 sm:py-2 pointer-events-none">
                  <div className="w-full flex items-center justify-center gap-1 leading-none">
                    <span className="text-[11px] sm:text-xs font-black tracking-tight">
                      <span className="text-[#E11D48]">Viet</span>
                      <span className="text-[#1D3557]">QR</span>
                    </span>
                    <span className="text-[8px] sm:text-[9px] font-extrabold uppercase px-1.5 py-0.5 rounded-full bg-indigo-50 text-indigo-700 border border-indigo-200/80">
                      payOS
                    </span>
                  </div>

                  <div className="relative w-[82%] aspect-square p-1.5 bg-white rounded-xl shadow-[0_2px_10px_rgba(66,14,38,0.08)] border border-pink-200/80 flex items-center justify-center">
                    <span className="pointer-events-none absolute -top-0.5 -left-0.5 w-2.5 h-2.5 border-t-2 border-l-2 border-caramel rounded-tl-md" />
                    <span className="pointer-events-none absolute -top-0.5 -right-0.5 w-2.5 h-2.5 border-t-2 border-r-2 border-caramel rounded-tr-md" />
                    <span className="pointer-events-none absolute -bottom-0.5 -left-0.5 w-2.5 h-2.5 border-b-2 border-l-2 border-caramel rounded-bl-md" />
                    <span className="pointer-events-none absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 border-b-2 border-r-2 border-caramel rounded-br-md" />

                    <Image
                      src={
                        payosQrFallbackActive && payosPayment.fallbackQrImageUrl
                          ? payosPayment.fallbackQrImageUrl
                          : payosPayment.qrImageUrl
                      }
                      alt="payOS VietQR Transfer"
                      width={320}
                      height={320}
                      unoptimized
                      priority
                      onError={() => {
                        if (!payosQrFallbackActive && payosPayment.fallbackQrImageUrl) {
                          setPayosQrFallbackActive(true);
                        }
                      }}
                      className="w-full h-full object-contain rounded"
                    />

                    <div className="absolute inset-0 flex items-center justify-center">
                      <div className="w-5 h-5 sm:w-6 sm:h-6 rounded-full overflow-hidden border-2 border-white shadow-sm bg-[#FFD1E3]">
                        <Image
                          src="/images/ca-xoi-logo.jpg"
                          alt="Cà Xòi"
                          width={24}
                          height={24}
                          unoptimized
                          className="w-full h-full object-cover"
                        />
                      </div>
                    </div>
                  </div>

                  <div className="w-full text-center leading-tight space-y-0.5">
                    <div className="flex items-center justify-center gap-1 text-[8px] sm:text-[9px] font-bold text-stone-600">
                      <span className="text-[#005BAA] font-black italic">napas 247</span>
                      <span className="text-stone-300">|</span>
                      <span className="text-coffee-900 font-extrabold truncate max-w-[70px]">
                        {bankInfo?.shortName || bankId}
                      </span>
                    </div>
                    <div className="flex items-center justify-center gap-1">
                      <span className="text-[10px] sm:text-[11px] font-black text-caramel">
                        {formatVND(order.totalAmount)}
                      </span>
                      <span className="text-[8px] sm:text-[9px] font-mono font-bold text-coffee-700 bg-amber-100/80 px-1 rounded">
                        {displayTransferDesc}
                      </span>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="absolute left-[28.5%] top-[50.5%] w-[44%] h-[42.5%] flex items-center justify-center pointer-events-none">
                  <Image
                    src={vietQrUrl}
                    alt="VietQR Transfer"
                    width={220}
                    height={260}
                    unoptimized
                    priority
                    className="w-full h-full object-contain mix-blend-multiply"
                  />
                </div>
              )}
            </div>

            <div className="space-y-2.5 text-xs text-coffee-800 w-full max-w-sm">
              <div className="flex justify-between bg-white p-2.5 rounded-xl border border-amber-200">
                <span className="text-coffee-500">Ngân hàng:</span>
                <span className="font-bold">
                  {bankInfo ? `${bankInfo.shortName} (${bankInfo.name})` : bankId}
                </span>
              </div>

              <div className="flex justify-between items-center bg-white p-2.5 rounded-xl border border-amber-200">
                <span className="text-coffee-500">Số tài khoản:</span>
                <div className="flex items-center gap-1.5">
                  <span className="font-mono font-bold text-caramel">{displayAccountNo}</span>
                  <button
                    type="button"
                    onClick={() => handleCopyContent(displayAccountNo)}
                    className="text-caramel hover:text-caramel-dark"
                    title="Sao chép số tài khoản"
                  >
                    <Copy className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              <div className="flex justify-between items-center bg-white p-2.5 rounded-xl border border-amber-200">
                <span className="text-coffee-500">Tên chủ tài khoản:</span>
                <span className="font-bold">{displayAccountName}</span>
              </div>

              <div className="flex justify-between items-center bg-white p-2.5 rounded-xl border border-amber-200">
                <span className="text-coffee-500">Nội dung CK:</span>
                <div className="flex items-center gap-1.5">
                  <span className="font-mono font-bold text-caramel bg-amber-100 px-1.5 py-0.5 rounded">
                    {displayTransferDesc}
                  </span>
                  <button
                    type="button"
                    onClick={() => handleCopyContent(displayTransferDesc)}
                    className="text-caramel hover:text-caramel-dark"
                    title="Sao chép nội dung chuyển khoản"
                  >
                    <Copy className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              <div className="flex justify-between bg-white p-2.5 rounded-xl border border-amber-200">
                <span className="text-coffee-500">Số tiền chính xác:</span>
                <span className="font-bold text-sm text-caramel">
                  {formatVND(order.totalAmount)}
                </span>
              </div>

              {payosPayment?.checkoutUrl ? (
                <a
                  href={payosPayment.checkoutUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="w-full inline-flex items-center justify-center gap-2 bg-indigo-600 hover:bg-indigo-700 text-white font-bold py-2.5 px-4 rounded-xl shadow-sm transition-all"
                >
                  <span>Mở cổng thanh toán payOS</span>
                  <ExternalLink className="w-3.5 h-3.5" />
                </a>
              ) : payosStatusNotice?.error ? (
                <div className="bg-rose-50 border border-rose-200 rounded-xl p-2.5 space-y-2 text-[11px] text-rose-900">
                  <div className="flex items-start gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 text-rose-600 shrink-0 mt-0.5" />
                    <span>
                      Chưa tạo được link payOS tự động: <strong>{payosStatusNotice.error}</strong>
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => requestPayOsLink(true)}
                    disabled={isCreatingPayOsLink}
                    className="w-full inline-flex items-center justify-center gap-1.5 bg-indigo-600 hover:bg-indigo-700 text-white font-bold py-2 px-3 rounded-lg transition-all disabled:opacity-60"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${isCreatingPayOsLink ? "animate-spin" : ""}`} />
                    <span>{isCreatingPayOsLink ? "Đang tạo mã payOS..." : "Thử tạo lại cổng payOS"}</span>
                  </button>
                </div>
              ) : isCreatingPayOsLink ? (
                <div className="w-full inline-flex items-center justify-center gap-2 bg-indigo-50 text-indigo-700 border border-indigo-200 font-bold py-2.5 px-4 rounded-xl text-xs">
                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                  <span>Đang khởi tạo cổng thanh toán payOS...</span>
                </div>
              ) : null}

              {copied && (
                <p className="text-[11px] text-emerald-600 font-bold text-center">
                  ✓ Đã sao chép vào bộ nhớ tạm
                </p>
              )}
            </div>
          </div>

          <div className="pt-3 border-t border-amber-200/80 space-y-2.5 bg-white/80 p-3.5 rounded-2xl">
            <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
              <div className="space-y-0.5 text-left">
                <span className="text-xs font-bold text-coffee-900 flex items-center gap-1.5">
                  <RefreshCw className="w-3.5 h-3.5 text-emerald-600 animate-spin" />
                  Đang tự động đối soát thanh toán từ Ngân hàng / payOS
                </span>
                <p className="text-[11px] text-coffee-600 leading-relaxed">
                  Chuyển khoản đúng nội dung{" "}
                  <strong className="font-mono text-caramel">{displayTransferDesc}</strong>, hệ thống sẽ tự xác nhận sau vài giây.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={handleManualCheckPayment}
                  disabled={isCheckingPayment}
                  className="text-xs font-bold bg-emerald-600 hover:bg-emerald-700 text-white px-3.5 py-2 rounded-xl shadow-sm transition-all whitespace-nowrap flex items-center gap-1.5 disabled:opacity-60"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isCheckingPayment ? "animate-spin" : ""}`} />
                  <span>{isCheckingPayment ? "Đang kiểm tra..." : "Tôi đã chuyển khoản"}</span>
                </button>
                <a
                  href={getTelHref(settings.hotline || "0905 249 733")}
                  className="text-xs font-bold bg-coffee-800 hover:bg-coffee-900 text-white px-3.5 py-2 rounded-xl shadow-sm transition-all whitespace-nowrap inline-flex items-center gap-1"
                >
                  <Phone className="w-3.5 h-3.5" />
                  <span>Hotline: {settings.hotline || "0905 249 733"}</span>
                </a>
              </div>
            </div>

            {paymentCheckMsg && (
              <div
                role="status"
                aria-live="polite"
                className={`text-[11px] font-bold px-3 py-2 rounded-xl border ${
                  paymentCheckMsg.type === "success"
                    ? "bg-emerald-50 text-emerald-800 border-emerald-200"
                    : paymentCheckMsg.type === "error"
                    ? "bg-rose-50 text-rose-800 border-rose-200"
                    : "bg-amber-50 text-amber-900 border-amber-200"
                }`}
              >
                {paymentCheckMsg.text}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Order Summary (Static Receipt - No /order/... link) */}
      <div className="bg-white rounded-3xl p-5 border border-coffee-100 shadow-sm space-y-4">
        <h2 className="font-bold text-base text-coffee-900 border-b border-coffee-100 pb-2">
          Tóm tắt đơn hàng vừa đặt
        </h2>

        <div className="divide-y divide-coffee-100 space-y-3">
          {order.items.map((item, idx) => (
            <div key={idx} className="pt-3 first:pt-0 flex justify-between gap-3 text-xs">
              <div>
                <div className="font-bold text-sm text-coffee-900">
                  {item.quantity}x {item.productName}
                </div>
                <div className="text-coffee-500 font-medium mt-0.5">
                  Size: {item.variantName}
                </div>
                {item.options && item.options.length > 0 && (
                  <div className="text-[11px] text-coffee-600 mt-0.5">
                    {item.options.map((o) => o.valueName).join(" • ")}
                  </div>
                )}
                {item.recipientLabel && (
                  <span className="inline-block bg-amber-100 text-coffee-800 text-[10px] font-bold px-2 py-0.5 rounded mt-1">
                    Ly của: {item.recipientLabel}
                  </span>
                )}
              </div>
              <div className="font-bold text-sm text-coffee-900 whitespace-nowrap">
                {formatVND(item.totalPrice)}
              </div>
            </div>
          ))}
        </div>

        <div className="pt-3 border-t border-coffee-100 space-y-1.5 text-xs text-coffee-600">
          <div className="flex justify-between">
            <span>Tiền hàng:</span>
            <span className="font-semibold">{formatVND(order.subtotalAmount)}</span>
          </div>
          {order.discountAmount > 0 && (
            <div className="flex justify-between text-caramel">
              <span>Giảm giá ({order.promotionCode}):</span>
              <span className="font-bold">-{formatVND(order.discountAmount)}</span>
            </div>
          )}
          {order.orderType === "OFFICE_DELIVERY" && (
            <div className="flex justify-between">
              <span>Phí giao hàng:</span>
              <span className="font-semibold">
                {order.deliveryFee > 0 ? formatVND(order.deliveryFee) : "0đ"}
              </span>
            </div>
          )}
          <div className="flex justify-between text-base font-extrabold text-coffee-900 pt-2 border-t border-coffee-200">
            <span>Tổng thanh toán:</span>
            <span className="text-caramel">{formatVND(order.totalAmount)}</span>
          </div>
        </div>

        <div className="pt-3 border-t border-coffee-100 text-xs text-coffee-700 space-y-1.5">
          <div className="flex items-center gap-2">
            <span className="font-bold text-coffee-900">Người nhận:</span>
            <span>
              {order.recipientName} ({order.recipientPhone})
            </span>
          </div>
          {order.buildingName && (
            <div className="flex items-center gap-2">
              <Building className="w-3.5 h-3.5 text-coffee-400" />
              <span>
                {order.buildingName}
                {order.floorRoom ? ` - ${order.floorRoom}` : ""}
              </span>
            </div>
          )}
        </div>
      </div>

      {/* Bottom Action Bar */}
      <div className="flex flex-wrap items-center justify-center gap-3 pt-1">
        <Link
          href="/"
          onClick={onReset}
          className="inline-flex items-center gap-2 bg-coffee-900 hover:bg-coffee-950 text-white font-bold text-xs px-5 py-3 rounded-2xl shadow-md transition-all active:scale-95"
        >
          <ArrowLeft className="w-4 h-4" />
          <span>Quay về Thực đơn đặt thêm</span>
        </Link>
        <a
          href={getTelHref(settings.hotline || "0905 249 733")}
          className="inline-flex items-center gap-1.5 bg-white hover:bg-pink-50 text-coffee-800 border border-pink-200 font-bold text-xs px-4 py-3 rounded-2xl shadow-xs transition-all"
        >
          <Phone className="w-3.5 h-3.5 text-rose-500" />
          <span>Liên hệ Quầy: {settings.hotline || "0905 249 733"}</span>
        </a>
      </div>

      <PaymentThankYouModal
        isOpen={showThankYouModal}
        orderCode={order.orderCode}
        totalAmount={order.totalAmount}
        onClose={() => setShowThankYouModal(false)}
      />
    </div>
  );
}
