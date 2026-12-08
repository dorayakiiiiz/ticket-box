import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import * as crypto from 'crypto';
import CircuitBreaker from 'opossum';
import { PaymentStrategy } from './payment-strategy.interface';
import { Order } from '../../entities/order.entity';

// VNPAY Sandbox strategy wrapped with an opossum circuit breaker
@Injectable()
export class VnPayStrategy implements PaymentStrategy {
  private breaker: CircuitBreaker;

  constructor(
    @InjectPinoLogger(VnPayStrategy.name)
    private readonly logger: PinoLogger,
    private readonly configService: ConfigService,
  ) {
    const options: CircuitBreaker.Options = {
      timeout: 5000,
      errorThresholdPercentage: 50,
      resetTimeout: 30000,
    };

    this.breaker = new CircuitBreaker(
      this.generatePaymentUrl.bind(this),
      options,
    );

    // Fail fast with 503 when VNPAY is unhealthy
    this.breaker.fallback(() => {
      throw new ServiceUnavailableException(
        'Cổng thanh toán VNPAY hiện đang quá tải hoặc bảo trì. Vui lòng thử lại sau!',
      );
    });

    this.breaker.on('open', () =>
      this.logger.warn('VNPAY Circuit Breaker: OPEN'),
    );
    this.breaker.on('halfOpen', () =>
      this.logger.info('VNPAY Circuit Breaker: HALF-OPEN'),
    );
    this.breaker.on('close', () =>
      this.logger.info('VNPAY Circuit Breaker: CLOSED'),
    );
  }

  async createPaymentUrl(order: Order, ipAddress: string): Promise<string> {
    return this.breaker.fire(order, ipAddress) as Promise<string>;
  }

  // Build sorted VNPAY query params signed with HMAC-SHA512
  private async generatePaymentUrl(order: Order, ipAddress: string): Promise<string> {
    const tmnCode = this.configService.get<string>('VNPay_TMN_CODE') || '';
    const hashSecret = this.configService.get<string>('VNPay_HASH_SECRET') || '';
    const vnpUrl = this.configService.get<string>('VNPay_URL') || '';
    const returnUrl = this.configService.get<string>('VNPay_RETURN_URL') || '';

    // Format timestamp in Vietnam timezone (UTC+7) as yyyyMMddHHmmss
    const vnParts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Ho_Chi_Minh',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).formatToParts(new Date());
    const getPart = (type: string) => vnParts.find(p => p.type === type)?.value ?? '00';
    const createDate = `${getPart('year')}${getPart('month')}${getPart('day')}${getPart('hour')}${getPart('minute')}${getPart('second')}`;

    const vnpParams: Record<string, string | number> = {
      vnp_Version: '2.1.0',
      vnp_Command: 'pay',
      vnp_TmnCode: tmnCode,
      vnp_Locale: 'vn',
      vnp_CurrCode: 'VND',
      vnp_TxnRef: order.orderCode,
      vnp_OrderInfo: `Thanh toan don hang ${order.orderCode}`,
      vnp_OrderType: 'other',
      vnp_Amount: Math.round(order.totalAmount * 100),
      vnp_ReturnUrl: returnUrl,
      vnp_IpAddr: ipAddress,
      vnp_CreateDate: createDate,
    };

    const sortedParams = this.sortObject(vnpParams);
    const queryString = Object.keys(sortedParams)
      .map((key) => `${key}=${sortedParams[key]}`)
      .join('&');

    const hmac = crypto.createHmac('sha512', hashSecret);
    const signed = hmac.update(Buffer.from(queryString, 'utf-8')).digest('hex');

    const paymentUrl = `${vnpUrl}?${queryString}&vnp_SecureHash=${signed}`;

    this.logger.info(
      `VNPAY payment URL created for order ${order.orderCode}`,
    );

    return paymentUrl;
  }

  // Verify VNPAY IPN HMAC-SHA512 signature in constant time
  verifyWebhookSignature(payload: Record<string, string>): boolean {
    const vnpSecureHash = payload['vnp_SecureHash'];
    const hashSecret = this.configService.get<string>('VNPay_HASH_SECRET');

    if (!vnpSecureHash || !hashSecret) {
      return false;
    }

    const params = { ...payload };
    delete params['vnp_SecureHash'];
    delete params['vnp_SecureHashType'];

    const sortedParams = this.sortObject(params);
    const signData = Object.keys(sortedParams)
      .map((key) => `${key}=${sortedParams[key]}`)
      .join('&');

    const hmac = crypto.createHmac('sha512', hashSecret);
    const checkHash = hmac.update(Buffer.from(signData, 'utf-8')).digest('hex');

    const a = Buffer.from(vnpSecureHash.toLowerCase(), 'utf8');
    const b = Buffer.from(checkHash.toLowerCase(), 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  private sortObject(obj: Record<string, any>): Record<string, any> {
    const sorted: Record<string, any> = {};
    const str: string[] = [];

    for (const key in obj) {
      if (Object.prototype.hasOwnProperty.call(obj, key)) {
        str.push(encodeURIComponent(key));
      }
    }
    str.sort();

    for (const key of str) {
      const rawKey = decodeURIComponent(key);
      sorted[key] = encodeURIComponent(String(obj[rawKey])).replace(/%20/g, '+');
    }
    return sorted;
  }
}
