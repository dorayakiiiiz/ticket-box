import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { PaymentController } from './payment.controller';
import { PaymentService } from './payment.service';
import { PaymentFactory } from './payment.factory';
import { VnPayStrategy } from './strategies/vnpay.strategy';
import { MomoStrategy } from './strategies/momo.strategy';
import { Order } from '../entities/order.entity';
import { Ticket } from '../entities/ticket.entity';
import { TicketType } from '../entities/ticket-type.entity';

import { NotificationModule } from '../notification/notification.module';

// Payment module wiring controller, factory, and gateway strategies
@Module({
  imports: [
    TypeOrmModule.forFeature([Order, Ticket, TicketType]),
    NotificationModule,
  ],
  controllers: [PaymentController],
  providers: [
    PaymentService,
    PaymentFactory,
    VnPayStrategy,
    MomoStrategy,
  ],
  exports: [PaymentService],
})
export class PaymentModule {}
