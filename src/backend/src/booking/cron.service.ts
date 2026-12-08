import { Injectable } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { DataSource, LessThan, In } from 'typeorm';
import { RedisService } from '../redis/redis.service';
import { Order, OrderStatus } from '../entities/order.entity';
import { Concert, ConcertStatus } from '../entities/concert.entity';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';

// Handles expired pending orders, missed Redis rollbacks, and 24h event reminders
@Injectable()
export class CronService {
  constructor(
    @InjectPinoLogger(CronService.name)
    private readonly logger: PinoLogger,
    private readonly dataSource: DataSource,
    private readonly redisService: RedisService,
    @InjectQueue('notification-queue') private readonly notificationQueue: Queue,
  ) {}

  // Cancel expired PENDING orders and retry any missed Redis refunds every 5 minutes
  @Cron(CronExpression.EVERY_5_MINUTES)
  async handleExpiredOrders(): Promise<void> {
    // Acquire distributed lock so only one instance runs cleanup per cycle
    const lockKey = 'cronjob:lock:handleExpiredOrders';
    const lockTTL = 4 * 60;

    const acquired = await this.redisService.acquireLock(lockKey, lockTTL);
    if (!acquired) {
      this.logger.info('Cronjob: another instance holds lock, skipping expired order scan');
      return;
    }

    this.logger.info('Cronjob: scanning expired pending orders');

    await this.cancelExpiredOrders();
    await this.selfHealRedisRefunds();

    this.logger.info('Cronjob: completed expired order scan');
  }

  // Cancel PENDING orders older than 15m atomically and roll back Redis inventory
  private async cancelExpiredOrders(): Promise<void> {
    const expirationThreshold = new Date(Date.now() - 15 * 60 * 1000);
    const orderRepo = this.dataSource.getRepository(Order);

    const expiredOrders = await orderRepo.find({
      where: {
        status: OrderStatus.PENDING,
        createdAt: LessThan(expirationThreshold),
      },
      relations: { ticketType: true, user: true },
      withDeleted: true,
    });

    if (expiredOrders.length === 0) {
      return;
    }

    this.logger.info(
      `Tìm thấy ${expiredOrders.length} đơn PENDING quá hạn → tiến hành hủy`,
    );

    for (const order of expiredOrders) {
      try {
        // Atomically transition PENDING -> CANCELLED so concurrent PAID webhooks are never overwritten
        const updateResult = await orderRepo
          .createQueryBuilder()
          .update(Order)
          .set({ status: OrderStatus.CANCELLED, isRefundedToRedis: false })
          .where('id = :id AND status = :status', {
            id: order.id,
            status: OrderStatus.PENDING,
          })
          .execute();

        if (!updateResult.affected) {
          continue;
        }

        if (!order.ticketType?.id || !order.user?.id) {
          await orderRepo.update(order.id, { isRefundedToRedis: true });
          continue;
        }

        await this.redisService.rollbackBooking(
          order.ticketType.id,
          order.user.id,
          order.quantity,
        );

        await orderRepo.update(order.id, { isRefundedToRedis: true });
      } catch (error) {
        this.logger.error(
          { err: error },
          `Order ${order.orderCode} cancelled in DB, but Redis rollback failed`,
        );
      }
    }
  }

  // Retry Redis inventory rollback for cancelled/failed orders where isRefundedToRedis is false
  private async selfHealRedisRefunds(): Promise<void> {
    const orderRepo = this.dataSource.getRepository(Order);
    const unrefundedOrders = await orderRepo.find({
      where: {
        status: In([OrderStatus.CANCELLED, OrderStatus.FAILED]),
        isRefundedToRedis: false,
      },
      relations: { ticketType: true, user: true },
      withDeleted: true,
    });

    if (unrefundedOrders.length === 0) {
      return;
    }

    this.logger.warn(
      `🔧 Self-healing: Tìm thấy ${unrefundedOrders.length} đơn chưa hoàn vé Redis`,
    );

    for (const order of unrefundedOrders) {
      try {
        if (!order.ticketType?.id || !order.user?.id) {
          this.logger.warn(
            `🔧 Self-heal: Đơn ${order.orderCode} thiếu ticketType/user — đánh dấu hoàn tất để tránh kẹt`,
          );
          await orderRepo.update(order.id, { isRefundedToRedis: true });
          continue;
        }

        await this.redisService.rollbackBooking(
          order.ticketType.id,
          order.user.id,
          order.quantity,
        );

        await orderRepo.update(order.id, { isRefundedToRedis: true });

        this.logger.info(
          `🔧 Self-heal OK: Đơn ${order.orderCode} đã hoàn vé Redis`,
        );
      } catch (error) {
        this.logger.error(
          { err: error },
          `🔧 Self-heal FAILED: Đơn ${order.orderCode} vẫn chưa hoàn được Redis. Sẽ thử lại.`,
        );
      }
    }
  }

  // Send 24h pre-event reminder emails every 30 minutes under a distributed lock
  @Cron(CronExpression.EVERY_30_MINUTES)
  async handleEventReminders(): Promise<void> {
    const lockKey = 'cronjob:lock:sendEventReminders';
    const lockTTL = 20 * 60;

    const acquired = await this.redisService.acquireLock(lockKey, lockTTL);
    if (!acquired) {
      this.logger.info('⏰ Cronjob Reminder: Server khác đang chạy. Bỏ qua.');
      return;
    }

    this.logger.info('⏰ Cronjob Reminder: Bắt đầu quét các Concert sắp diễn ra...');

    try {
      const now = new Date();
      const in24Hours = new Date(now.getTime() + 24 * 60 * 60 * 1000);

      const concerts = await this.dataSource.getRepository(Concert).find({
        where: {
          status: ConcertStatus.UPCOMING,
          isReminded: false,
          date: LessThan(in24Hours),
        },
      });

      if (concerts.length === 0) {
        this.logger.info('⏰ Cronjob Reminder: Không có concert nào cần nhắc nhở lúc này.');
        return;
      }

      for (const concert of concerts) {
        if (concert.date <= now) continue;

        this.logger.info(`Sending reminders for concert ${concert.name} (${concert.id})`);

        const orders = await this.dataSource.getRepository(Order).find({
          where: {
            concert: { id: concert.id },
            status: OrderStatus.PAID,
          },
          relations: { user: true },
        });

        // Deduplicate by email and enqueue idempotent bulk jobs
        const seenEmails = new Set<string>();
        const bulkJobs: Array<{ name: string; data: any; opts: any }> = [];

        for (const order of orders) {
          const rawEmail = order.guestEmail || order.user?.email;
          const email = rawEmail?.trim().toLowerCase();
          if (!email || seenEmails.has(email)) continue;
          seenEmails.add(email);

          const name = order.guestName || order.user?.fullName || 'Khán giả';

          bulkJobs.push({
            name: 'send-reminder',
            data: {
              channel: 'EMAIL',
              recipient: {
                email,
                phone: order.guestPhone || order.user?.phone,
                name,
              },
              templateId: 'send-reminder',
              data: {
                guestName: name,
                concertName: concert.name,
                eventDate: concert.date.toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' }),
                venue: concert.venue,
                city: concert.city,
              },
            },
            opts: {
              jobId: `reminder-${concert.id}-${email}`,
              attempts: 3,
              backoff: { type: 'exponential', delay: 2000 },
              removeOnComplete: true,
            },
          });
        }

        if (bulkJobs.length > 0) {
          await this.notificationQueue.addBulk(bulkJobs);
        }

        concert.isReminded = true;
        await this.dataSource.getRepository(Concert).save(concert);
        this.logger.info(`✅ Hoàn tất xếp hàng ${bulkJobs.length} email nhắc nhở cho concert ${concert.name}`);
      }
    } catch (error) {
      this.logger.error({ err: error }, 'Lỗi trong quá trình chạy cronjob reminder');
    }
  }
}
