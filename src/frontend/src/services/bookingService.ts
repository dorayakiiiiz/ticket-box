import apiClient from './apiClient';
import type { BookingResponse, BookingStatusResponse } from '../types';

export const bookingService = {
  createBooking: async (
    ticketTypeId: string,
    quantity: number,
    idempotencyKey: string,
    captchaToken: string,
  ): Promise<BookingResponse> => {
    const res = await apiClient.post(
      '/booking',
      { ticketTypeId, quantity },
      {
        headers: {
          // Prevents duplicate submissions via Redis SET NX on the backend
          'Idempotency-Key': idempotencyKey,
          'x-turnstile-token': captchaToken,
        },
      },
    );
    return res.data;
  },

  // Poll every 2s until the async order is persisted
  checkStatus: async (idempotencyKey: string): Promise<BookingStatusResponse> => {
    const res = await apiClient.get('/booking/status', {
      params: { key: idempotencyKey },
    });
    return res.data;
  },
};
