import apiClient from './apiClient';

export interface MyTicketOrder {
  orderId: string;
  orderCode: string;
  createdAt: string;
  totalAmount: number;
  quantity: number;
  concert: {
    id: string;
    name: string;
    date: string;
    venue: string;
    city: string;
  };
  ticketType: {
    name: string;
    price: number;
  };
  tickets: Array<{
    id: string;
    qrCode: string;
    status: string;
  }>;
}

export const ticketService = {
  // Fetch paid orders and e-tickets for the authenticated user
  getMyTickets: async (): Promise<MyTicketOrder[]> => {
    const res = await apiClient.get('/tickets/my-tickets');
    return res.data;
  },
};
