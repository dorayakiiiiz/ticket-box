// backend/src/guest/guest.service.ts
import { Injectable, BadRequestException, NotFoundException } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { v4 as uuidv4 } from 'uuid';
import * as crypto from 'crypto';
import csv from 'csv-parser';
import { Readable } from 'stream';
import { Concert } from '../entities/concert.entity';
import { Order } from '../entities/order.entity';
import { Ticket } from '../entities/ticket.entity';
import { User } from '../entities/user.entity';
import { Guest } from '../entities/guest.entity';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';

@Injectable()
export class GuestService {
  constructor(
    @InjectPinoLogger(GuestService.name)
    private readonly logger: PinoLogger,
    @InjectRepository(Concert) private readonly concertRepo: Repository<Concert>,
    @InjectRepository(Order)   private readonly orderRepo:   Repository<Order>,
    @InjectRepository(Ticket)  private readonly ticketRepo:  Repository<Ticket>,
    @InjectRepository(User)    private readonly userRepo:    Repository<User>,
    @InjectRepository(Guest)   private readonly guestRepo:   Repository<Guest>,
    @InjectQueue('ticketbox.sync-guest-checkins')
    private readonly syncQueue: Queue,
  ) {}

  async getGuests(query: import('./dto/guest.dto').GetAdminGuestsQueryDto) {
    const { page = 1, limit = 10, search } = query;
    const qb = this.guestRepo.createQueryBuilder('g')
      .leftJoinAndSelect('g.concert', 'concert');

    if (search) {
      qb.andWhere('(g.fullName ILIKE :search OR g.email ILIKE :search OR g.phone ILIKE :search)', { search: `%${search}%` });
    }

    qb.orderBy('g.createdAt', 'DESC');
    qb.skip((page - 1) * limit);
    qb.take(limit);

    const [guests, total] = await qb.getManyAndCount();

    const data = guests.map(g => ({
      id: g.id,
      name: g.fullName,
      email: g.email || 'N/A',
      phone: g.phone || 'N/A',
      guestCode: g.guestCode,
      concert: g.concert?.name || 'N/A',
      checkedIn: g.isCheckedIn,
      created: g.createdAt.toISOString().split('T')[0],
    }));

    return {
      data,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async createGuest(data: import('./dto/guest.dto').AdminCreateGuestDto) {
    const concert = await this.concertRepo.findOne({ where: { id: data.concertId } });
    if (!concert) throw new NotFoundException('Không tìm thấy sự kiện');

    const guestCode = this.generateGuestCode();

    const guestData: Partial<Guest> = {
      fullName: data.fullName,
      guestCode,
      concert,
      isCheckedIn: false,
      createdAt: new Date(), 
      updatedAt: new Date(),
    };

    if (data.email !== undefined && data.email !== null && data.email !== '') {
      guestData.email = data.email;
    }
    if (data.phone !== undefined && data.phone !== null && data.phone !== '') {
      guestData.phone = data.phone;
    }

    const guest = this.guestRepo.create(guestData);
    await this.guestRepo.save(guest);

    return {
      message: 'Tạo khách mời thành công',
      guest: {
        id: guest.id,
        guestCode: guest.guestCode,
        fullName: guest.fullName,
        updatedAt: guest.updatedAt, 
      },
    };
  }

  async updateGuest(guestId: string, data: import('./dto/guest.dto').AdminUpdateGuestDto) {
    const guest = await this.guestRepo.findOne({ where: { id: guestId } });
    if (!guest) throw new NotFoundException('Không tìm thấy khách mời');

    let hasChanges = false;

    if (data.fullName !== undefined && data.fullName !== null) {
      guest.fullName = data.fullName;
      hasChanges = true;
    }
    if (data.email !== undefined && data.email !== null) {
      guest.email = data.email;
      hasChanges = true;
    }
    if (data.phone !== undefined && data.phone !== null) {
      guest.phone = data.phone;
      hasChanges = true;
    }
    if (data.isCheckedIn !== undefined && data.isCheckedIn !== null) {
      guest.isCheckedIn = data.isCheckedIn;
      hasChanges = true;
    }

    if (hasChanges) {
      guest.updatedAt = new Date(); 
      await this.guestRepo.save(guest);
    }

    return { 
      message: 'Cập nhật khách mời thành công', 
      guest: {
        ...guest,
        updatedAt: guest.updatedAt,
      }
    };
  }

  async deleteGuest(guestId: string) {
    const guest = await this.guestRepo.findOne({ where: { id: guestId } });
    if (!guest) throw new NotFoundException('Không tìm thấy khách mời');

    await this.guestRepo.delete(guestId);

    return { message: 'Đã xóa khách mời' };
  }

  async importGuestsFromCSV(concertId: string, fileBuffer: Buffer): Promise<{ message: string; stats: { imported: number; failed: number; total: number } }> {
    const concert = await this.concertRepo.findOne({ where: { id: concertId } });
    if (!concert) throw new NotFoundException('Không tìm thấy sự kiện');

    const batchData: Partial<Guest>[] = [];
    const BATCH_SIZE = 500;
    let successCount = 0;
    let errorCount = 0;
    let totalRows = 0;

    const flushBatch = async (rows: Partial<Guest>[]) => {
      if (rows.length === 0) return;
      try {
        await this.guestRepo
          .createQueryBuilder()
          .insert()
          .into(Guest)
          .values(rows)
          .orUpdate(['fullName', 'email', 'phone', 'updatedAt'], ['guestCode'])
          .setParameter('updatedAt', new Date())
          .execute();
        successCount += rows.length;
        this.logger.debug({ count: rows.length }, 'Batch inserted');
      } catch (err) {
        this.logger.error({ err }, 'Batch insert failed, falling back to single insert');
        for (const g of rows) {
          try {
            g.updatedAt = new Date();
            await this.guestRepo.save(g);
            successCount++;
          } catch (e) {
            this.logger.error({ err: e, guest: g }, 'Single insert failed');
            errorCount++;
          }
        }
      }
    };

    try {
      // Consume parser stream with for-await to enforce backpressure until all batches flush
      const parserStream = Readable.from(fileBuffer.toString('utf8')).pipe(csv({}));
      for await (const row of parserStream) {
        totalRows++;
        try {
          const fullName = row.fullName || row.name || row['Họ và tên'] || row['Họ tên'];
          const email = row.email || row['Email'];
          const phone = row.phone || row['Số điện thoại'] || row['SĐT'] || row['Phone'];

          if (!fullName || !String(fullName).trim()) {
            errorCount++;
            continue;
          }

          const guest: Partial<Guest> = {
            fullName: String(fullName).trim(),
            guestCode: this.generateGuestCode(),
            concert,
            isCheckedIn: false,
            createdAt: new Date(),
            updatedAt: new Date(),
          };

          if (email && String(email).trim()) guest.email = String(email).trim();
          if (phone && String(phone).trim()) guest.phone = String(phone).trim();

          batchData.push(guest);

          if (batchData.length >= BATCH_SIZE) {
            const toInsert = batchData.splice(0, batchData.length);
            await flushBatch(toInsert);
          }
        } catch (err) {
          this.logger.error({ err, row }, 'Error parsing CSV row');
          errorCount++;
        }
      }

      if (batchData.length > 0) {
        await flushBatch(batchData.splice(0, batchData.length));
      }

      this.logger.info({ successCount, errorCount, totalRows }, 'CSV import complete');

      return {
        message: 'Import CSV thành công',
        stats: {
          imported: successCount,
          failed: errorCount,
          total: totalRows,
        },
      };
    } catch (error: any) {
      this.logger.error({ error }, 'CSV stream error');
      throw new BadRequestException(`Lỗi đọc CSV: ${error?.message || 'Unknown error'}`);
    }
  }

  async findGuestsByConcert(concertId: string) {
    const concert = await this.concertRepo.findOne({ where: { id: concertId } });
    if (!concert) throw new NotFoundException('Concert không tồn tại ');

    const guests = await this.guestRepo
      .createQueryBuilder('guest')
      .where('guest.concertId = :concertId', { concertId })
      .orderBy('guest.createdAt', 'DESC')
      .getMany();

    return guests.map(guest => ({
      id: guest.id,
      guestCode: guest.guestCode,
      fullName: guest.fullName,
      email: guest.email,
      phone: guest.phone,
      isCheckedIn: guest.isCheckedIn,
      createdAt: guest.createdAt,
      updatedAt: guest.updatedAt,
    }));
  }

  async scanGuestById(guestId: string, scannedAt: string, concertId?: string) {
    const guest = await this.guestRepo.findOne({
      where: { id: guestId },
      relations: { concert: true },
    });

    if (!guest) {
      throw new NotFoundException('Không tìm thấy khách mời hợp lệ.');
    }

    if (concertId && guest.concert?.id !== concertId) {
      throw new BadRequestException('Khách mời này không thuộc sự kiện đang soát vé.');
    }

    if (guest.isCheckedIn) {
      throw new BadRequestException('Khách mời này đã check-in trước đó.');
    }

    // Atomically mark guest as checked in to prevent concurrent double scans
    const now = new Date();
    const result = await this.guestRepo
      .createQueryBuilder()
      .update(Guest)
      .set({ isCheckedIn: true, updatedAt: now })
      .where('id = :id AND isCheckedIn = :checked', { id: guest.id, checked: false })
      .execute();

    if (!result.affected) {
      throw new BadRequestException('Khách mời này đã check-in trước đó.');
    }

    return {
      success: true,
      message: 'Check-in thành công!',
      checkedInAt: scannedAt || now.toISOString(),
      guestId: guest.id,
      guestCode: guest.guestCode,
      fullName: guest.fullName,
      updatedAt: now,
    };
  }

  async batchSyncGuests(items: any[]) {
    const job = await this.syncQueue.add('process-batch-sync-guests', {
      items,
      syncedAt: new Date().toISOString(),
      type: 'GUEST',
    });

    return {
      success: true,
      message: 'Đang đồng bộ danh sách khách mời với hệ thống',
      jobId: job.id,
      total: items.length,
    };
  }

  async getGuestChangesSince(concertId: string, since: Date) {
    try {
      const guests = await this.guestRepo
        .createQueryBuilder('guest')
        .where('guest.concertId = :concertId', { concertId })
        .andWhere('guest.updatedAt > :since', { since })
        .orderBy('guest.updatedAt', 'DESC')
        .getMany();

      console.log(`[UPDATE] Found ${guests.length} guests updated since ${since.toISOString()}`);

      return guests.map(guest => ({
        id: guest.id,
        guestCode: guest.guestCode,
        fullName: guest.fullName,
        email: guest.email,
        phone: guest.phone,
        isCheckedIn: guest.isCheckedIn,
        updatedAt: guest.updatedAt,
      }));
    } catch (error) {
      return [];
    }
  }

  private generateGuestCode(): string {
    // 48-bit cryptographic random hex to avoid collisions at scale
    const randomHex = crypto.randomBytes(6).toString('hex').toUpperCase();
    return `VIP-${randomHex}`;
  }
}