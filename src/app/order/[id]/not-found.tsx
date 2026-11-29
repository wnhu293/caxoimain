import Link from "next/link";
import { ShieldAlert, ArrowLeft } from "lucide-react";

export default function OrderNotFoundPage() {
  return (
    <div className="max-w-md mx-auto px-4 py-20 text-center space-y-4">
      <div className="w-14 h-14 rounded-2xl bg-rose-50 border border-rose-200 text-rose-600 flex items-center justify-center mx-auto shadow-sm">
        <ShieldAlert className="w-7 h-7" />
      </div>
      <div className="space-y-1.5">
        <span className="inline-block text-[11px] font-black uppercase tracking-wider px-2.5 py-0.5 rounded-full bg-stone-100 text-stone-600">
          404 • Không tìm thấy trang
        </span>
        <h1 className="text-lg font-black text-coffee-950">
          Trang kiểm tra đơn hàng không khả dụng
        </h1>
        <p className="text-xs text-coffee-600 leading-relaxed">
          Đường dẫn không tồn tại hoặc chỉ dành riêng cho Quản trị viên của Cà Xòi Coffee.
        </p>
      </div>
      <div className="pt-2">
        <Link
          href="/"
          className="inline-flex items-center gap-2 bg-coffee-800 hover:bg-coffee-900 text-white font-bold text-xs px-5 py-2.5 rounded-xl shadow-sm transition-all active:scale-95"
        >
          <ArrowLeft className="w-4 h-4" />
          <span>Quay về Thực đơn Cà Xòi</span>
        </Link>
      </div>
    </div>
  );
}
