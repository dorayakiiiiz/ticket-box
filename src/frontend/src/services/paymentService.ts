import apiClient from './apiClient';

export const paymentService = {
  // Create gateway checkout URL for a pending order
  createPaymentUrl: async (
    orderId: string,
    paymentMethod: 'VNPAY' | 'MOMO',
    guestName: string,
    guestEmail: string,
    guestPhone: string
  ): Promise<{ paymentUrl: string }> => {
    const res = await apiClient.post('/payment/create-url', {
      orderId,
      paymentMethod,
      guestName,
      guestEmail,
      guestPhone,
    });
    return res.data;
  },

  // Verify authoritative order status from the backend instead of trusting URL query params
  getOrderStatus: async (
    orderCode: string
  ): Promise<{ orderCode: string; status: 'PENDING' | 'PAID' | 'CANCELLED' | 'FAILED' }> => {
    const res = await apiClient.get(`/payment/status/${encodeURIComponent(orderCode)}`);
    return res.data;
  },
};
