// backend/src/ticket/ticket.service.ts
import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Order, OrderStatus } from '../entities/order.entity';
import { Ticket, TicketStatus } from '../entities/ticket.entity';
import { Concert } from '../entities/concert.entity';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';

@Injectable()
export class TicketService {
  constructor(
    @InjectRepository(Order)
    private readonly orderRepo: Repository<Order>,
    @InjectRepository(Ticket)
    private readonly ticketRepo: Repository<Ticket>,
    @InjectRepository(Concert) private readonly concertRepo: Repository<Concert>,
    
    @InjectQueue('ticketbox.sync-checkins')
    private readonly syncQueue: Queue,
  ) { }

  async findTicketByConcertId(id: string) {
    const concert = await this.concertRepo.findOne({ where: { id } });
    if (!concert) throw new NotFoundException('Concert không tồn tại');

    const tickets = await this.ticketRepo
      .createQueryBuilder('ticket')
      .innerJoin('ticket.order', 'order')
      .innerJoin('order.ticketType', 'ticketType')
      .innerJoin('ticketType.concert', 'concert')
      .where('concert.id = :id', { id })
      .getMany();

    return tickets.map(ticket => ({
      id: ticket.id,
      qrPayload: ticket.qrCode,
      status: ticket.status,
      updatedAt: ticket.updatedAt, 
    }));
  }

  async getMyTickets(userId: string) {
    const orders = await this.orderRepo.find({
      where: {
        user: { id: userId },
        status: OrderStatus.PAID,
      },
      relations: {
        concert: true,
        ticketType: true,
        tickets: true,
      },
      withDeleted: true,
      order: {
        createdAt: 'DESC',
      },
    });

    return orders.map((order) => {
      const concert = order.concert;
      return {
        orderId: order.id,
        orderCode: order.orderCode,
        createdAt: order.createdAt,
        totalAmount: order.totalAmount,
        quantity: order.quantity,
        concert: {
          id: concert?.id ?? '',
          name: concert?.name ?? 'Sự kiện đã lưu trữ',
          date: concert?.date ?? order.createdAt,
          city: concert?.city ?? '',
          venue: concert?.venue ?? '',
        },
        ticketType: {
          name: order.ticketType?.name ?? 'Standard',
          price: order.ticketType?.price ?? 0,
        },
        tickets: order.tickets.map((t) => ({
          id: t.id,
          qrCode: t.qrCode,
          status: t.status,
          updatedAt: t.updatedAt,
        })),
      };
    });
  }

  async scanTicket(qrCode: string, concertId?: string) {
    const ticket = await this.ticketRepo.findOne({
      where: { qrCode },
      relations: {
        order: {
          concert: true,
          ticketType: true,
        },
      },
    });

    if (!ticket) {
      throw new NotFoundException('Không tìm thấy vé hợp lệ với mã QR này.');
    }

    if (concertId && ticket.order?.concert?.id !== concertId) {
      throw new BadRequestException('Vé này không thuộc sự kiện đang soát vé.');
    }

    if (ticket.status === TicketStatus.REVOKED) {
      throw new BadRequestException('Vé này đã bị thu hồi và không còn hiệu lực.');
    }

    if (ticket.status !== TicketStatus.VALID) {
      throw new BadRequestException('Vé này đã được sử dụng trước đó.');
    }

    // Atomically mark VALID ticket as USED to prevent concurrent double check-in
    const now = new Date();
    const result = await this.ticketRepo
      .createQueryBuilder()
      .update(Ticket)
      .set({ status: TicketStatus.USED, updatedAt: now })
      .where('id = :id AND status = :status', { id: ticket.id, status: TicketStatus.VALID })
      .execute();

    if (!result.affected) {
      throw new BadRequestException('Vé này đã được sử dụng trước đó.');
    }

    return {
      message: 'Quét vé thành công! Vé hợp lệ.',
      ticketInfo: {
        id: ticket.id,
        concertName: ticket.order.concert.name,
        ticketType: ticket.order.ticketType.name,
        usedAt: now,
        updatedAt: now,
      },
    };
  }

  async scanTicketById(ticketId: string, scannedAt: string, concertId?: string) {
    const ticket = await this.ticketRepo.findOne({
      where: { id: ticketId },
      relations: {
        order: {
          concert: true,
          ticketType: true,
        },
      },
    });

    if (!ticket) {
      throw new NotFoundException('Không tìm thấy vé hợp lệ.');
    }

    if (concertId && ticket.order?.concert?.id !== concertId) {
      throw new BadRequestException('Vé này không thuộc sự kiện đang soát vé.');
    }

    if (ticket.status === TicketStatus.REVOKED) {
      throw new BadRequestException('Vé này đã bị thu hồi và không còn hiệu lực.');
    }

    if (ticket.status !== TicketStatus.VALID) {
      throw new BadRequestException('Vé này đã được sử dụng trước đó.');
    }

    // Atomically mark VALID ticket as USED to prevent concurrent double check-in
    const now = new Date();
    const result = await this.ticketRepo
      .createQueryBuilder()
      .update(Ticket)
      .set({ status: TicketStatus.USED, updatedAt: now })
      .where('id = :id AND status = :status', { id: ticket.id, status: TicketStatus.VALID })
      .execute();

    if (!result.affected) {
      throw new BadRequestException('Vé này đã được sử dụng trước đó.');
    }

    return {
      success: true,
      message: 'Quét vé thành công!',
      checkedInAt: scannedAt || now.toISOString(),
      ticketId: ticket.id,
      updatedAt: now,
    };
  }

  // Enqueue offline check-in batch for asynchronous processing
  async batchSync(items: any[]) {
    const job = await this.syncQueue.add('process-batch-sync', {
      items,
      syncedAt: new Date().toISOString(),
    });

    return {
      success: true,
      message: 'Đang đồng bộ danh sách vé với hệ thống',
      jobId: job.id,
      total: items.length,
    };
  }

  // Return tickets updated after the given timestamp for delta sync
  async getChangesSince(concertId: string, since: Date) {
    const tickets = await this.ticketRepo
      .createQueryBuilder('ticket')
      .innerJoin('ticket.order', 'order')
      .innerJoin('order.ticketType', 'ticketType')
      .innerJoin('ticketType.concert', 'concert')
      .where('concert.id = :concertId', { concertId })
      .andWhere('ticket.updatedAt > :since', { since })
      .getMany();

    return tickets.map(ticket => ({
      id: ticket.id,
      qrCode: ticket.qrCode,
      status: ticket.status,
      checkedInAt: ticket.updatedAt,
      updatedAt: ticket.updatedAt,
    }));
  }

  // Update ticket status and refresh updatedAt for delta sync
  async updateTicket(ticketId: string, data: any) {
    const ticket = await this.ticketRepo.findOne({
      where: { id: ticketId },
    });

    if (!ticket) {
      throw new NotFoundException('Không tìm thấy vé');
    }

    if (data.status !== undefined) {
      ticket.status = data.status;
    }

    ticket.updatedAt = new Date();
    await this.ticketRepo.save(ticket);

    return {
      success: true,
      message: 'Cập nhật vé thành công',
      ticket: {
        id: ticket.id,
        status: ticket.status,
        updatedAt: ticket.updatedAt,
      },
    };
  }
}