import { Order } from '../../entities/order.entity';

// Strategy interface implemented by all payment gateway providers
export interface PaymentStrategy {
  // Generate a gateway checkout URL for a pending order
  createPaymentUrl(order: Order, ipAddress: string): Promise<string>;

  // Verify gateway webhook signature to prevent spoofed IPN callbacks
  verifyWebhookSignature(payload: any): boolean;
}
