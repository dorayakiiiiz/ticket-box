import {
  Controller,
  Post,
  Get,
  Body,
  Req,
  Query,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { ThrottlerGuard, Throttle } from '@nestjs/throttler';
import { IdempotencyGuard } from '../common/guards/idempotency.guard';
import { CaptchaGuard } from '../common/guards/captcha.guard';
import { BookingService } from './booking.service';
import { CreateBookingDto } from './dto/booking.dto';
import { Public } from '../common/guards/jwt.strategy';

@Controller('booking')
export class BookingController {
  constructor(private readonly bookingService: BookingService) { }

  // Reserve tickets atomically via rate limit, captcha, and idempotency guards
  @Post()
  @UseGuards(ThrottlerGuard, CaptchaGuard, IdempotencyGuard)
  @Throttle({ default: { limit: 3, ttl: 1000 } })
  @HttpCode(HttpStatus.ACCEPTED)
  async bookTickets(
    @Req() req: any,
    @Body() body: CreateBookingDto,
  ) {
    const userId = req.user.id;
    const idempotencyKey = req.headers['idempotency-key'];

    return this.bookingService.handleBooking(
      userId,
      body.ticketTypeId,
      body.quantity,
      idempotencyKey,
    );
  }

  // GET /booking/status?key=<idempotencyKey>
  @Get('status')
  async checkStatus(@Req() req: any, @Query('key') idempotencyKey: string) {
    if (!idempotencyKey) {
      return { status: 'error', message: 'Thiếu query param key' };
    }

    return this.bookingService.checkBookingStatus(idempotencyKey, req.user.id);
  }
}
