'use client';
import { Suspense, useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { CheckCircle, XCircle, Loader2, Clock } from 'lucide-react';
import { paymentService } from '@/services/paymentService';

function PaymentStatusContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [status, setStatus] = useState<'success' | 'pending' | 'failed' | 'processing'>('processing');
  const [orderCode, setOrderCode] = useState<string | null>(null);

  useEffect(() => {
    const vnpResponseCode = searchParams.get('vnp_ResponseCode');
    const vnpTxnRef = searchParams.get('vnp_TxnRef');

    const momoResultCode = searchParams.get('resultCode');
    const momoOrderId = searchParams.get('orderId');

    const code = vnpTxnRef || momoOrderId;
    setOrderCode(code);

    // Reject immediately on missing order code or explicit gateway error
    if (!code) {
      setStatus('failed');
      return;
    }
    if ((vnpResponseCode && vnpResponseCode !== '00') || (momoResultCode && momoResultCode !== '0')) {
      setStatus('failed');
      return;
    }

    // Verify order status directly with backend; poll up to 5 times while IPN settles
    let cancelled = false;
    let attempts = 0;
    const MAX_ATTEMPTS = 5;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const verifyOrder = async () => {
      try {
        const res = await paymentService.getOrderStatus(code);
        if (cancelled) return;

        if (res.status === 'PAID') {
          setStatus('success');
        } else if (res.status === 'CANCELLED' || res.status === 'FAILED') {
          setStatus('failed');
        } else if (attempts < MAX_ATTEMPTS) {
          attempts += 1;
          timer = setTimeout(verifyOrder, 2000);
        } else {
          setStatus('pending');
        }
      } catch {
        if (!cancelled) {
          setStatus('failed');
        }
      }
    };

    verifyOrder();

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [searchParams]);

  const D = { fontFamily: "'Barlow Condensed', sans-serif" };

  if (status === 'processing') {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center bg-[#0a0a0a] p-6 text-center">
        <Loader2 size={48} className="text-[#CCFF00] animate-spin mb-4" />
        <h1 style={D} className="text-2xl font-black uppercase italic mb-2 text-white">Đang xác minh giao dịch...</h1>
        <p className="text-gray-500 text-sm">Hệ thống đang đối chiếu kết quả thanh toán với máy chủ.</p>
      </div>
    );
  }

  if (status === 'success') {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center bg-[#0a0a0a] p-6 text-center">
        <CheckCircle size={80} className="text-[#CCFF00] mb-6" />
        <h1 style={D} className="text-4xl font-black uppercase italic mb-2 text-white">Thanh toán thành công!</h1>
        <p className="text-gray-400 mb-2">Mã đơn hàng: <span className="font-mono text-white">{orderCode}</span></p>
        <p className="text-gray-500 text-sm mb-8">Vé điện tử (QR Code) đã được sinh ra và cấp vào tài khoản của bạn.</p>
        <div className="flex gap-4">
          <button onClick={() => router.push('/')} className="px-6 py-3 border border-[#333] text-white hover:border-[#CCFF00] transition-colors uppercase font-bold text-sm tracking-wider">Trang chủ</button>
          <button onClick={() => router.push('/my-tickets')} className="px-6 py-3 bg-[#CCFF00] text-black font-black uppercase tracking-wider text-sm hover:bg-white transition-colors">Xem vé của tôi</button>
        </div>
      </div>
    );
  }

  if (status === 'pending') {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center bg-[#0a0a0a] p-6 text-center">
        <Clock size={80} className="text-amber-400 mb-6" />
        <h1 style={D} className="text-4xl font-black uppercase italic mb-2 text-white">Đang chờ xác nhận thanh toán</h1>
        <p className="text-gray-400 mb-2">Mã đơn hàng: <span className="font-mono text-white">{orderCode}</span></p>
        <p className="text-gray-500 text-sm mb-8 max-w-md">Cổng thanh toán đang gửi xác nhận về hệ thống. Vé sẽ xuất hiện trong mục &quot;Vé của tôi&quot; ngay khi giao dịch được xác thực.</p>
        <div className="flex gap-4">
          <button onClick={() => router.push('/')} className="px-6 py-3 border border-[#333] text-white hover:border-amber-400 transition-colors uppercase font-bold text-sm tracking-wider">Trang chủ</button>
          <button onClick={() => router.push('/my-tickets')} className="px-6 py-3 bg-[#CCFF00] text-black font-black uppercase tracking-wider text-sm hover:bg-white transition-colors">Kiểm tra vé của tôi</button>
        </div>
      </div>
    );
  }

  // Failed state
  return (
    <div className="min-h-screen flex flex-col items-center justify-center bg-[#0a0a0a] p-6 text-center">
      <XCircle size={80} className="text-[#FF2D20] mb-6" />
      <h1 style={D} className="text-4xl font-black uppercase italic mb-2 text-white">Thanh toán thất bại!</h1>
      <p className="text-gray-400 mb-8">Giao dịch không thành công, đã bị hủy hoặc không thể xác minh trên hệ thống.</p>
      <div className="flex gap-4">
        <button onClick={() => router.push('/')} className="px-6 py-3 border border-[#333] text-white hover:border-[#FF2D20] transition-colors uppercase font-bold text-sm tracking-wider">Trang chủ</button>
      </div>
    </div>
  );
}

export default function CheckoutSuccessPage() {
  return (
    <Suspense fallback={
      <div className="min-h-screen flex flex-col items-center justify-center bg-[#0a0a0a]">
        <Loader2 size={48} className="animate-spin text-[#CCFF00]" />
      </div>
    }>
      <PaymentStatusContent />
    </Suspense>
  );
}
