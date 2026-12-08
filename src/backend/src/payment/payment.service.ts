import { Injectable, NotFoundException, BadRequestException, ForbiddenException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { v4 as uuidv4 } from 'uuid';
import { PaymentFactory } from './payment.factory';
import { Order, OrderStatus, PaymentMethod } from '../entities/order.entity';
import { Ticket, TicketStatus } from '../entities/ticket.entity';
import { TicketType } from '../entities/ticket-type.entity';

import { Queue } from 'bullmq';
import { InjectQueue } from '@nestjs/bullmq';

import { CreatePaymentDto } from './dto/create-payment.dto';

// Coordinates payment URL creation and atomic IPN webhook fulfillment
@Injectable()
export class PaymentService {
  constructor(
    @InjectPinoLogger(PaymentService.name)
    private readonly logger: PinoLogger,
    private readonly paymentFactory: PaymentFactory,
    private readonly dataSource: DataSource,
    @InjectQueue('notification-queue') private readonly notificationQueue: Queue,
  ) { }

  // Verify order ownership, persist payment metadata, and generate a gateway URL via Circuit Breaker
  async createPaymentUrl(
    dto: CreatePaymentDto,
    ipAddress: string,
    userId: string,
  ): Promise<string> {
    const { orderId, paymentMethod, guestName, guestEmail, guestPhone } = dto;
    const order = await this.dataSource.getRepository(Order).findOne({
      where: { id: orderId },
      relations: { ticketType: true, user: true },
    });

    if (!order) {
      throw new NotFoundException(`Không tìm thấy đơn hàng ${orderId}`);
    }

    if (order.user?.id !== userId) {
      throw new ForbiddenException('Bạn không có quyền thanh toán đơn hàng này');
    }

    if (order.status !== OrderStatus.PENDING) {
      throw new BadRequestException(
        `Đơn hàng ${orderId} không ở trạng thái chờ thanh toán (hiện tại: ${order.status})`,
      );
    }

    order.paymentMethod = paymentMethod;
    order.guestName = guestName;
    order.guestEmail = guestEmail;
    order.guestPhone = guestPhone;
    await this.dataSource.getRepository(Order).save(order);

    const strategy = this.paymentFactory.getStrategy(paymentMethod);
    const paymentUrl = await strategy.createPaymentUrl(order, ipAddress);

    this.logger.info(
      `Payment URL created: order=${orderId}, method=${paymentMethod}`,
    );

    return paymentUrl;
  }

  // Return authoritative order status from DB for the owning user
  async getOrderStatusByCode(
    orderCode: string,
    userId: string,
  ): Promise<{ orderCode: string; status: OrderStatus }> {
    const order = await this.dataSource.getRepository(Order).findOne({
      where: { orderCode },
      relations: { user: true },
    });

    if (!order) {
      throw new NotFoundException(`Không tìm thấy đơn hàng ${orderCode}`);
    }

    if (order.user?.id !== userId) {
      throw new ForbiddenException('Bạn không có quyền xem đơn hàng này');
    }

    return {
      orderCode: order.orderCode,
      status: order.status,
    };
  }

  // Atomically lock the order, verify amount, mark PAID, mint QR tickets, and enqueue email
  async processWebhookSuccess(
    orderCode: string,
    transactionId?: string,
    paidAmount?: number,
  ): Promise<{ status: string; message: string }> {
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    let committedOrder: Order | null = null;
    let committedTickets: Ticket[] = [];

    try {
      // Lock order row without relations to avoid PostgreSQL outer-join FOR UPDATE errors
      const order = await queryRunner.manager.findOne(Order, {
        where: { orderCode: orderCode },
        lock: { mode: 'pessimistic_write' },
      });

      if (!order) {
        await queryRunner.rollbackTransaction();
        return { status: 'IGNORED', message: 'Order not found' };
      }

      if (order.status !== OrderStatus.PENDING) {
        await queryRunner.rollbackTransaction();
        this.logger.warn(
          `Webhook ignored: order ${orderCode} already ${order.status}`,
        );
        return { status: 'IGNORED', message: 'Order already processed' };
      }

      // Verify webhook amount matches order total to prevent payment bypass
      if (
        paidAmount === undefined ||
        !Number.isFinite(paidAmount) ||
        Number(paidAmount) !== Number(order.totalAmount)
      ) {
        await queryRunner.rollbackTransaction();
        this.logger.error(
          `Security alert: amount mismatch for order ${orderCode} (expected ${order.totalAmount}, got ${paidAmount})`,
        );
        return { status: 'IGNORED', message: 'Invalid payment amount' };
      }

      // Load relations after acquiring the row lock
      const orderWithRelations = await queryRunner.manager.findOneOrFail(Order, {
        where: { id: order.id },
        relations: { ticketType: { concert: true }, user: true },
        withDeleted: true,
      });

      order.ticketType = orderWithRelations.ticketType;
      order.user = orderWithRelations.user;

      order.status = OrderStatus.PAID;
      if (transactionId) {
        order.paymentId = transactionId;
      }
      await queryRunner.manager.save(order);

      const tickets: Ticket[] = [];
      for (let i = 0; i < order.quantity; i++) {
        const ticket = new Ticket();
        ticket.order = order;
        ticket.qrCode = uuidv4();
        ticket.status = TicketStatus.VALID;
        tickets.push(ticket);
      }
      await queryRunner.manager.save(tickets);

      await queryRunner.manager.increment(
        TicketType,
        { id: order.ticketType.id },
        'soldQuantity',
        order.quantity,
      );

      await queryRunner.commitTransaction();

      committedOrder = order;
      committedTickets = tickets;

      this.logger.info(
        `Order ${orderCode} marked PAID with ${order.quantity} ticket(s) (tx=${transactionId || 'N/A'})`,
      );
    } catch (error) {
      if (queryRunner.isTransactionActive) {
        await queryRunner.rollbackTransaction();
      }

      this.logger.error(
        { err: error },
        `Failed to process webhook for order ${orderCode} — rolled back`,
      );

      throw error;
    } finally {
      await queryRunner.release();
    }

    // Enqueue email outside the DB transaction so Redis failures never fail a committed payment
    const emailToSend = committedOrder?.guestEmail || committedOrder?.user?.email;
    if (committedOrder && emailToSend) {
      try {
        await this.notificationQueue.add('send-ticket', {
          channel: 'EMAIL',
          recipient: {
            email: emailToSend,
            phone: committedOrder.guestPhone || committedOrder.user?.phone,
            name: committedOrder.guestName || committedOrder.user?.fullName || 'Khách hàng',
          },
          templateId: 'send-ticket',
          data: {
            orderCode: committedOrder.orderCode,
            quantity: committedOrder.quantity,
            guestName: committedOrder.guestName || committedOrder.user?.fullName || 'Khách hàng',
            concertName: committedOrder.ticketType.concert?.name || 'SỰ KIỆN ÂM NHẠC',
            concertDate: committedOrder.ticketType.concert?.date,
            venue: committedOrder.ticketType.concert?.venue || 'Đang cập nhật',
            city: committedOrder.ticketType.concert?.city || 'Đang cập nhật',
            ticketTypeName: committedOrder.ticketType.name,
            ticketPrice: committedOrder.ticketType.price,
            tickets: committedTickets.map(t => ({ id: t.id, qrCode: t.qrCode })),
          },
        }, {
          attempts: 5,
          backoff: { type: 'exponential', delay: 5000 },
        });
      } catch (queueError) {
        this.logger.error(
          { err: queueError, orderCode },
          `[WARN] Order ${orderCode} is PAID, but failed to enqueue ticket email notification`,
        );
      }
    }

    return { status: 'SUCCESS', message: 'Order paid and tickets created' };
  }

  // Transition a PENDING order to FAILED on gateway rejection without overwriting PAID orders
  async processWebhookFailure(orderCode: string): Promise<void> {
    const result = await this.dataSource
      .getRepository(Order)
      .createQueryBuilder()
      .update(Order)
      .set({ status: OrderStatus.FAILED })
      .where('orderCode = :orderCode AND status = :status', {
        orderCode,
        status: OrderStatus.PENDING,
      })
      .execute();

    if (result.affected) {
      this.logger.warn(
        `Order ${orderCode} marked as FAILED due to payment failure`,
      );
    }
  }
}
