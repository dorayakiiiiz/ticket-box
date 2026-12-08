import {
  Controller,
  Post,
  Get,
  Body,
  Param,
  Query,
  Req,
  Res,
  HttpStatus,
  HttpCode,
} from '@nestjs/common';
import type { Response, Request } from 'express';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { PaymentService } from './payment.service';
import { PaymentFactory } from './payment.factory';
import { CreatePaymentDto } from './dto/create-payment.dto';
import { PaymentMethod } from '../entities/order.entity';
import { Public } from '../common/guards/jwt.strategy';
import { SkipThrottle } from '@nestjs/throttler';

// Payment endpoints for URL generation, order status check, and gateway IPN webhooks
@Controller('payment')
export class PaymentController {
  constructor(
    @InjectPinoLogger(PaymentController.name)
    private readonly logger: PinoLogger,
    private readonly paymentService: PaymentService,
    private readonly paymentFactory: PaymentFactory,
  ) {}

  // Create a gateway payment URL for a pending order
  @Post('create-url')
  @HttpCode(HttpStatus.OK)
  async createPaymentUrl(
    @Body() dto: CreatePaymentDto,
    @Req() req: Request,
  ) {
    // Extract client IP from proxy header or socket for VNPAY
    const ipAddress =
      (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
      req.socket.remoteAddress ||
      '127.0.0.1';

    const userId = (req as any).user.id;
    const paymentUrl = await this.paymentService.createPaymentUrl(
      dto,
      ipAddress,
      userId,
    );

    return { paymentUrl };
  }

  // Return verified order status from DB for checkout confirmation
  @Get('status/:orderCode')
  async getOrderStatus(
    @Param('orderCode') orderCode: string,
    @Req() req: Request,
  ) {
    const userId = (req as any).user.id;
    return this.paymentService.getOrderStatusByCode(orderCode, userId);
  }

  // Public VNPAY server-to-server IPN callback
  @SkipThrottle()
  @Public()
  @Get('vnpay-ipn')
  async vnpayWebhook(
    @Query() query: Record<string, string>,
    @Res() res: Response,
  ) {
    this.logger.info('Received VNPAY IPN callback');

    try {
      const vnpayStrategy = this.paymentFactory.getStrategy(PaymentMethod.VNPAY);
      const isValidSignature = vnpayStrategy.verifyWebhookSignature(query);

      if (!isValidSignature) {
        this.logger.error('VNPAY IPN: invalid signature');
        return res.status(HttpStatus.OK).json({
          RspCode: '97',
          Message: 'Invalid Checksum',
        });
      }

      const orderCode = query['vnp_TxnRef'];
      const responseCode = query['vnp_ResponseCode'];
      const transactionStatus = query['vnp_TransactionStatus'];
      const transactionNo = query['vnp_TransactionNo'];
      const vnpAmount = query['vnp_Amount'];

      this.logger.info(
        `VNPAY IPN: orderCode=${orderCode}, responseCode=${responseCode}, txStatus=${transactionStatus}, transNo=${transactionNo}, vnpAmount=${vnpAmount}`,
      );

      const isSuccess = responseCode === '00' && (!transactionStatus || transactionStatus === '00');
      if (isSuccess) {
        const parsedAmount = vnpAmount !== undefined && vnpAmount !== '' ? Number(vnpAmount) / 100 : NaN;
        const result = await this.paymentService.processWebhookSuccess(
          orderCode,
          transactionNo,
          parsedAmount,
        );

        return res.status(HttpStatus.OK).json({
          RspCode: '00',
          Message: result.status === 'SUCCESS' ? 'Confirm Success' : result.message,
        });
      } else {
        await this.paymentService.processWebhookFailure(orderCode);

        return res.status(HttpStatus.OK).json({
          RspCode: '00',
          Message: 'Payment failed acknowledged',
        });
      }

    } catch (error) {
      this.logger.error(
        { err: error },
        'VNPAY IPN: error processing webhook',
      );
      // Return 99 so VNPAY retries the IPN
      return res.status(HttpStatus.OK).json({
        RspCode: '99',
        Message: 'Unknown Error',
      });
    }
  }

  // Public MoMo server-to-server IPN callback
  @SkipThrottle()
  @Public()
  @Post('momo-ipn')
  async momoWebhook(
    @Body() body: Record<string, any>,
    @Res() res: Response,
  ) {
    this.logger.info('Received MoMo IPN callback');

    try {
      const momoStrategy = this.paymentFactory.getStrategy(PaymentMethod.MOMO);
      const isValidSignature = momoStrategy.verifyWebhookSignature(body);

      if (!isValidSignature) {
        this.logger.error('MoMo IPN: invalid signature');
        return res.status(HttpStatus.BAD_REQUEST).send('Invalid Signature');
      }

      const { orderId, resultCode, transId, message, amount } = body;

      this.logger.info(
        `MoMo IPN: orderId=${orderId}, resultCode=${resultCode}, transId=${transId}, amount=${amount}`,
      );

      if (resultCode === 0) {
        const parsedAmount = amount !== undefined && amount !== null && amount !== '' ? Number(amount) : NaN;
        await this.paymentService.processWebhookSuccess(
          orderId,
          String(transId),
          parsedAmount,
        );
      } else {
        this.logger.warn(
          `MoMo IPN: payment failed resultCode=${resultCode}, message=${message}`,
        );
        await this.paymentService.processWebhookFailure(orderId);
      }

      return res.status(HttpStatus.NO_CONTENT).send();

    } catch (error) {
      this.logger.error(
        { err: error },
        'MoMo IPN: error processing webhook',
      );
      return res.status(HttpStatus.INTERNAL_SERVER_ERROR).send();
    }
  }
}
