import { Injectable, BadRequestException, NotFoundException, ForbiddenException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { MoreThan, type Repository } from 'typeorm';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { RedisService } from '../redis/redis.service';
import { TicketType } from '../entities/ticket-type.entity';
import { Order, OrderStatus } from '../entities/order.entity';
import { ConcertStatus } from '../entities/concert.entity';

const ORDER_QUEUE = 'ticketbox.order';

@Injectable()
export class BookingService {
  constructor(
    @InjectPinoLogger(BookingService.name)
    private readonly logger: PinoLogger,
    private readonly redisService: RedisService,
    @InjectRepository(TicketType)
    private readonly ticketTypeRepo: Repository<TicketType>,
    @InjectRepository(Order)
    private readonly orderRepo: Repository<Order>,
    @InjectQueue(ORDER_QUEUE) private readonly orderQueue: Queue,
  ) { }


  // Reserve tickets atomically on Redis and enqueue async order creation
  async handleBooking(
    userId: string,
    ticketTypeId: string,
    quantity: number,
    idempotencyKey: string,
  ) {
    // Load ticket type metadata (maxPerUser, price, concertId, openTime)
    const ticketType = await this.ticketTypeRepo.findOne({
      where: { id: ticketTypeId },
      relations: { concert: true },
    });

    if (!ticketType) {
      throw new NotFoundException('Loại vé không tồn tại');
    }

    if (!ticketType.concert) {
      throw new NotFoundException('Concert của loại vé này không tồn tại');
    }

    if (ticketType.concert.status === ConcertStatus.CANCELLED || ticketType.concert.status === ConcertStatus.COMPLETED) {
      throw new BadRequestException('Sự kiện đã kết thúc hoặc bị hủy, không thể đặt vé');
    }

    if (ticketType.concert.date && new Date() > new Date(ticketType.concert.date)) {
      throw new BadRequestException('Sự kiện đã diễn ra, không thể đặt vé');
    }

    if (ticketType.concert.openTime && new Date() < new Date(ticketType.concert.openTime)) {
      throw new BadRequestException('Sự kiện chưa đến thời gian mở bán vé');
    }

    const eventId = ticketType.concert.id;
    const maxPerUser = ticketType.maxPerUser;

    // Execute atomic Lua check-and-deduct on Redis
    let luaResult = await this.redisService.processBooking(
      ticketTypeId,
      userId,
      quantity,
      maxPerUser,
    );

    // Warm missing Redis key from DB (excluding unexpired PENDING orders) and retry once
    if (luaResult === 'CACHE_MISS') {
      const expirationThreshold = new Date(Date.now() - 15 * 60 * 1000);
      const pendingOrders = await this.orderRepo.find({
        where: {
          ticketType: { id: ticketTypeId },
          status: OrderStatus.PENDING,
          createdAt: MoreThan(expirationThreshold),
        },
        select: { id: true, quantity: true },
      });
      const pendingQty = pendingOrders.reduce((sum, o) => sum + o.quantity, 0);
      const availableFromDb = Math.max(0, ticketType.totalQuantity - ticketType.soldQuantity - pendingQty);
      await this.redisService.seedTicketAvailabilityIfMissing(ticketTypeId, availableFromDb);
      this.logger.warn(`Redis CACHE_MISS for ticketType=${ticketTypeId} — warmed ${availableFromDb} from DB and retrying Lua`);
      luaResult = await this.redisService.processBooking(
        ticketTypeId,
        userId,
        quantity,
        maxPerUser,
      );
    }

    this.logger.info(
      `Booking Lua result: ${luaResult} — user=${userId}, ticketType=${ticketTypeId}, qty=${quantity}`,
    );

    if (luaResult === 'SOLD_OUT') {
      throw new BadRequestException('Rất tiếc, loại vé này đã hết!');
    }

    if (luaResult === 'LIMIT_EXCEEDED') {
      throw new BadRequestException(
        `Bạn đã mua vượt quá giới hạn ${maxPerUser} vé cho loại vé này!`,
      );
    }

    // Enqueue order creation; roll back Redis reservation if queueing fails
    try {
      const job = await this.orderQueue.add('create-order', {
        userId,
        ticketTypeId,
        eventId,
        quantity,
        idempotencyKey,
        unitPrice: ticketType.price,
      }, {
        attempts: 3,
        backoff: { type: 'exponential', delay: 2000 },
        removeOnComplete: true,
        removeOnFail: { count: 200 },
      });

      this.logger.info(
        `Job ${job.id} added to queue — user=${userId}, ticketType=${ticketTypeId}`,
      );

      return {
        status: 'SUCCESS',
        message: 'Giữ vé thành công! Đang tạo đơn hàng...',
        jobId: job.id,
        idempotencyKey,
      };
    } catch (err) {
      this.logger.error(
        { err, userId, ticketTypeId, quantity },
        'Failed to enqueue create-order job — rolling back Redis reservation',
      );
      await this.redisService.rollbackBooking(ticketTypeId, userId, quantity);
      throw err;
    }
  }

  // Check async order status in Redis first, falling back to Postgres (owner-scoped)
  async checkBookingStatus(idempotencyKey: string, userId: string) {
    const cachedOrderId = await this.redisService.getJobResult(idempotencyKey);

    if (cachedOrderId === 'FAILED') {
      return { status: 'failed', orderId: null };
    }

    if (cachedOrderId) {
      const order = await this.orderRepo.findOne({
        where: { id: cachedOrderId },
        relations: { user: true },
      });
      if (order && order.user?.id !== userId) {
        throw new ForbiddenException('Bạn không có quyền truy cập trạng thái đơn hàng này');
      }
      return { status: 'completed', orderId: cachedOrderId };
    }

    // Fallback to Postgres if Redis result key expired
    const order = await this.orderRepo.findOne({
      where: { idempotencyKey },
      relations: { user: true },
    });

    if (order) {
      if (order.user?.id !== userId) {
        throw new ForbiddenException('Bạn không có quyền truy cập trạng thái đơn hàng này');
      }
      return { status: 'completed', orderId: order.id };
    }

    return { status: 'processing', orderId: null };
  }
}
