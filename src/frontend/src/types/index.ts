// Types matching backend entities and API responses
export type TicketType = {
  id: string;
  name: string;
  price: number;
  totalQuantity: number;
  soldQuantity: number;
  maxPerUser: number;
  colorCode: string;
};

export type AiStatus = 'IDLE' | 'PROCESSING' | 'DONE' | 'FAILED';
export type ConcertStatus = 'UPCOMING' | 'ONGOING' | 'COMPLETED' | 'CANCELLED';

export type Concert = {
  id: string;
  name: string;
  subtitle: string | null;
  description: string;
  venue: string;
  city: string;
  date: string;
  coverImageUrl: string | null;
  seatMapImageUrl: string | null;
  openTime: string;
  status: ConcertStatus;
  aiStatus: AiStatus;
  ticketTypes: TicketType[];
  createdAt: string;
  updatedAt: string;
};

// Response from GET /concerts/:id/availability backed by Redis
export type TicketAvailabilityItem = {
  id: string;
  name: string;
  colorCode: string;
  totalQuantity: number;
  available: number;
  soldOut: boolean;
};

export type ConcertAvailability = {
  concertId: string;
  updatedAt: string;
  ticketTypes: TicketAvailabilityItem[];
};

// Response from POST /booking (HTTP 202 Accepted)
export type BookingResponse = {
  status: 'SUCCESS';
  message: string;
  jobId: string;
  idempotencyKey: string;
};

// Response from GET /booking/status?key=xxx
export type BookingStatusResponse = {
  status: 'processing' | 'completed' | 'failed';
  orderId: string | null;
};

export type CreateTicketTypePayload = {
  name: string;
  price: number;
  totalQuantity: number;
  maxPerUser: number;
  colorCode: string;
};

export type UpdateTicketTypePayload = Partial<CreateTicketTypePayload>;
