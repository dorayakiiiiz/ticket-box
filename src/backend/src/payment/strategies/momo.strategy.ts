import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import * as crypto from 'crypto';
import * as https from 'https';
import CircuitBreaker from 'opossum';
import { PaymentStrategy } from './payment-strategy.interface';
import { Order } from '../../entities/order.entity';
import { v4 as uuidv4 } from 'uuid';

// MoMo Sandbox strategy wrapped with an opossum circuit breaker
@Injectable()
export class MomoStrategy implements PaymentStrategy {
  private breaker: CircuitBreaker;

  constructor(
    @InjectPinoLogger(MomoStrategy.name)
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

    this.breaker.fallback(() => {
      throw new ServiceUnavailableException(
        'Cổng thanh toán MoMo hiện đang quá tải hoặc bảo trì. Vui lòng thử lại sau!',
      );
    });

    this.breaker.on('open', () =>
      this.logger.warn('MoMo Circuit Breaker: OPEN — ngắt mạch do lỗi liên tục'),
    );
    this.breaker.on('halfOpen', () =>
      this.logger.info('MoMo Circuit Breaker: HALF-OPEN — đang thử kết nối lại'),
    );
    this.breaker.on('close', () =>
      this.logger.info('MoMo Circuit Breaker: CLOSED — hoạt động bình thường'),
    );
  }

  async createPaymentUrl(order: Order, ipAddress: string): Promise<string> {
    return this.breaker.fire(order, ipAddress) as Promise<string>;
  }

  // Request a MoMo payUrl over HTTPS POST signed with HMAC-SHA256
  private async generatePaymentUrl(order: Order, _ipAddress: string): Promise<string> {
    const partnerCode = this.configService.get<string>('MOMO_PARTNER_CODE') || '';
    const accessKey = this.configService.get<string>('MOMO_ACCESS_KEY') || '';
    const secretKey = this.configService.get<string>('MOMO_SECRET_KEY') || '';
    const momoApiUrl = this.configService.get<string>('MOMO_API_URL') || '';
    const returnUrl = this.configService.get<string>('VNPay_RETURN_URL') || '';

    const requestId = uuidv4();
    const orderId = order.orderCode;
    const amount = Math.round(Number(order.totalAmount));
    const orderInfo = `Thanh toan don hang ${order.orderCode}`;
    const redirectUrl = returnUrl;
    const ipnUrl = `${this.configService.get<string>('BACKEND_URL', 'http://localhost:8080')}/payment/momo-ipn`;
    const extraData = '';
    const requestType = 'payWithATM';
    const rawSignature =
      `accessKey=${accessKey}` +
      `&amount=${amount}` +
      `&extraData=${extraData}` +
      `&ipnUrl=${ipnUrl}` +
      `&orderId=${orderId}` +
      `&orderInfo=${orderInfo}` +
      `&partnerCode=${partnerCode}` +
      `&redirectUrl=${redirectUrl}` +
      `&requestId=${requestId}` +
      `&requestType=${requestType}`;

    const signature = crypto
      .createHmac('sha256', secretKey)
      .update(rawSignature)
      .digest('hex');

    const requestBody = JSON.stringify({
      partnerCode,
      partnerName: 'TicketBox',
      storeId: 'TicketBoxStore',
      requestId,
      amount,
      orderId,
      orderInfo,
      redirectUrl,
      ipnUrl,
      lang: 'vi',
      requestType,
      extraData,
      signature,
    });

    const momoResponse = await this.postToMomo(momoApiUrl, requestBody);

    if (momoResponse.resultCode !== 0) {
      this.logger.error(
        `MoMo API Error: resultCode=${momoResponse.resultCode}, message=${momoResponse.message}`,
      );
      throw new Error(`MoMo payment creation failed: ${momoResponse.message}`);
    }

    this.logger.info(
      `MoMo payment URL created for order ${order.orderCode}`,
    );

    return momoResponse.payUrl;
  }

  // Send JSON POST request to MoMo API with a 5s socket timeout
  private postToMomo(apiUrl: string, body: string): Promise<any> {
    return new Promise((resolve, reject) => {
      const url = new URL(apiUrl);
      const options = {
        hostname: url.hostname,
        port: 443,
        path: url.pathname,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        },
      };

      const req = https.request(options, (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          try {
            resolve(JSON.parse(data));
          } catch {
            reject(new Error('Invalid JSON response from MoMo'));
          }
        });
      });

      req.setTimeout(5000, () => {
        req.destroy(new Error('MoMo API request timed out after 5000ms'));
      });
      req.on('error', (err) => reject(err));
      req.write(body);
      req.end();
    });
  }

  // Verify MoMo IPN HMAC-SHA256 signature in constant time
  verifyWebhookSignature(payload: Record<string, any>): boolean {
    const secretKey = this.configService.get<string>('MOMO_SECRET_KEY');
    const accessKey = this.configService.get<string>('MOMO_ACCESS_KEY');

    const {
      signature,
      amount,
      extraData,
      message,
      orderId,
      orderInfo,
      orderType,
      partnerCode,
      payType,
      requestId,
      responseTime,
      resultCode,
      transId,
    } = payload;

    if (!signature || !secretKey || !accessKey) {
      return false;
    }

    // Build raw signature in MoMo IPN v2 alphabetical field order
    const rawSignature =
      `accessKey=${accessKey}` +
      `&amount=${amount}` +
      `&extraData=${extraData}` +
      `&message=${message}` +
      `&orderId=${orderId}` +
      `&orderInfo=${orderInfo}` +
      `&orderType=${orderType}` +
      `&partnerCode=${partnerCode}` +
      `&payType=${payType}` +
      `&requestId=${requestId}` +
      `&responseTime=${responseTime}` +
      `&resultCode=${resultCode}` +
      `&transId=${transId}`;

    const checkSignature = crypto
      .createHmac('sha256', secretKey)
      .update(rawSignature)
      .digest('hex');

    const a = Buffer.from(String(signature).toLowerCase(), 'utf8');
    const b = Buffer.from(checkSignature.toLowerCase(), 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
}
