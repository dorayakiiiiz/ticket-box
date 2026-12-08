import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  ConflictException,
  BadRequestException,
  OnApplicationBootstrap,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, MoreThan } from 'typeorm';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import type Redis from 'ioredis';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { ConfigService } from '@nestjs/config';
import { Concert } from '../entities/concert.entity';
import { TicketType } from '../entities/ticket-type.entity';
import { Order, OrderStatus } from '../entities/order.entity';
import { UserRole } from '../entities/user.entity';
import { CreateConcertDto, UpdateConcertDto } from './dto/concert.dto';
import { CreateTicketTypeDto, UpdateTicketTypeDto } from './dto/ticket-type.dto';
import { InjectRedis } from '@nestjs-modules/ioredis';
import { StorageService } from '../storage/storage.service';
import { RedisService } from '../redis/redis.service';
import { cleanPdfText } from '../ai-provider/utils/clean-pdf-text';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const pdfParse = require('pdf-parse');

const AI_BIO_QUEUE = 'ticketbox.concert.ai-bio';

// Redis key holding remaining stock for a ticket type
const redisKey = (ticketTypeId: string) => `ticket_type:${ticketTypeId}:available`;

// Maps image upload type to its Supabase bucket and Concert column
const IMAGE_CONFIG = {
  cover:   { bucket: 'cover-images', prefix: 'cover',    dbField: 'coverImageUrl'   as const },
  seatMap: { bucket: 'seat-maps',    prefix: 'seat-map', dbField: 'seatMapImageUrl' as const },
} as const;

type ImageType = keyof typeof IMAGE_CONFIG;

@Injectable()
export class ConcertService implements OnApplicationBootstrap {
  constructor(
    @InjectPinoLogger(ConcertService.name)
    private readonly logger: PinoLogger,
    @InjectRepository(Concert) private readonly concertRepo: Repository<Concert>,
    @InjectRepository(TicketType) private readonly ticketTypeRepo: Repository<TicketType>,
    @InjectRepository(Order) private readonly orderRepo: Repository<Order>,
    @InjectQueue(AI_BIO_QUEUE) private readonly aiBioQueue: Queue,
    @InjectRedis() private readonly redis: Redis,
    private readonly redisService: RedisService,
    private readonly configService: ConfigService,
    private readonly storageService: StorageService,
  ) {}


  // Calculate remaining stock from DB including unexpired PENDING orders (15m window)
  private async calculateAvailableFromDB(ticketType: TicketType): Promise<number> {
    const expirationThreshold = new Date(Date.now() - 15 * 60 * 1000);

    const pendingOrders = await this.orderRepo.find({
      where: {
        ticketType: { id: ticketType.id },
        status: OrderStatus.PENDING,
        createdAt: MoreThan(expirationThreshold),
      },
    });

    const pendingQuantity = pendingOrders.reduce((sum, order) => sum + order.quantity, 0);
    return ticketType.totalQuantity - ticketType.soldQuantity - pendingQuantity;
  }

  // Warm Redis inventory and ticket metadata on startup
  async onApplicationBootstrap() {
    try {
      const types = await this.ticketTypeRepo.find({ relations: { concert: true } });
      if (types.length === 0) return;

      const pipeline = this.redis.pipeline();
      for (const t of types) {
        const available = await this.calculateAvailableFromDB(t);
        pipeline.set(redisKey(t.id), available, 'NX');
        if (t.concert) {
          pipeline.set(
            `ticket_type:${t.id}:meta`,
            JSON.stringify({
              concertId: t.concert.id,
              price: Number(t.price),
              maxPerUser: t.maxPerUser,
              concertStatus: t.concert.status,
              concertDate: t.concert.date ? new Date(t.concert.date).toISOString() : null,
              openTime: t.concert.openTime ? new Date(t.concert.openTime).toISOString() : null,
            }),
            'EX',
            86400,
          );
        }
      }
      await pipeline.exec();

      this.logger.info(`Redis warm-up: ${types.length} ticket type(s) seeded`);
    } catch (err) {
      // Do not block startup on warm-up failure; availability endpoint falls back to Postgres
      this.logger.warn({ err }, 'Redis warm-up failed — will fallback on demand');
    }
  }

  // Return paginated concerts when page/limit are provided, or full list for ISR pages
  async findAll(options?: { page?: number; limit?: number; search?: string; status?: string; city?: string }) {
    const { page, limit, search, status, city } = options || {};

    if (!page || !limit) {
      return this.concertRepo.find({ relations: { ticketTypes: true } });
    }

    const qb = this.concertRepo.createQueryBuilder('concert')
      .leftJoinAndSelect('concert.ticketTypes', 'ticketType')
      .orderBy('concert.createdAt', 'DESC')
      .take(limit)
      .skip((page - 1) * limit);

    if (search) {
      qb.andWhere(
        '(concert.name ILIKE :search OR concert.city ILIKE :search OR concert.venue ILIKE :search OR concert.subtitle ILIKE :search)',
        { search: `%${search}%` },
      );
    }

    if (status) {
      qb.andWhere('concert.status = :status', { status });
    }

    if (city) {
      qb.andWhere('concert.city ILIKE :city', { city: `%${city}%` });
    }

    const [data, total] = await qb.getManyAndCount();

    return {
      data,
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  async findOne(id: string) {
    const concert = await this.concertRepo.findOne({ where: { id }, relations: { ticketTypes: true } });
    if (!concert) throw new NotFoundException('Concert không tồn tại');
    return concert;
  }

  async create(dto: CreateConcertDto, user: { id: string; role: UserRole }) {
    if (user.role !== UserRole.ORGANIZER) {
      throw new ForbiddenException('Chỉ ban tổ chức mới có quyền tạo concert');
    }
    const concert = this.concertRepo.create(dto);
    return this.concertRepo.save(concert);
  }

  async update(id: string, dto: UpdateConcertDto, user: { id: string; role: UserRole }) {
    if (user.role !== UserRole.ORGANIZER) {
      throw new ForbiddenException('Chỉ ban tổ chức mới có quyền cập nhật concert');
    }
    const existing = await this.findOne(id);
    await this.concertRepo.update(id, dto as any);
    if (existing.ticketTypes?.length) {
      await this.redisService.delTicketTypeMeta(existing.ticketTypes.map((t) => t.id));
    }
    return this.findOne(id);
  }

  async uploadBio(id: string, file: Express.Multer.File, user: { id: string; role: UserRole }) {
    if (user.role !== UserRole.ORGANIZER) {
      throw new ForbiddenException('Chỉ ban tổ chức mới có quyền upload');
    }

    const concert = await this.findOne(id);

    // Prevent concurrent AI bio jobs for the same concert
    if (concert.aiStatus === 'PROCESSING') {
      throw new ConflictException('AI Bio đang được xử lý, vui lòng chờ');
    }

    // Extract and clean text (<= 8KB) before queueing to keep Redis payloads small
    let cleanText: string;
    try {
      const { text: rawText } = await pdfParse(file.buffer);
      cleanText = cleanPdfText(rawText);
    } catch (err) {
      this.logger.warn({ err, concertId: id }, 'Failed to parse uploaded PDF');
      throw new BadRequestException('Không thể đọc nội dung file PDF. Vui lòng kiểm tra lại file.');
    }

    await this.concertRepo.update(id, { aiStatus: 'PROCESSING' });

    try {
      await this.aiBioQueue.add(
        'process-pdf-bio',
        { concertId: id, cleanText },
        {
          attempts: 3,
          backoff: { type: 'exponential', delay: 3000 },
          removeOnComplete: true,
          removeOnFail: { count: 100 },
        },
      );
    } catch (err) {
      // Revert to IDLE on enqueue failure so the concert is not stuck in PROCESSING
      await this.concertRepo.update(id, { aiStatus: 'IDLE' });
      throw err;
    }

    return { message: 'AI Bio đang được xử lý' };
  }

  // Reset stuck PROCESSING or FAILED AI bio status back to IDLE
  async resetBioStatus(id: string, user: { id: string; role: UserRole }) {
    if (user.role !== UserRole.ORGANIZER) {
      throw new ForbiddenException('Chỉ ban tổ chức mới có quyền thao tác');
    }
    const concert = await this.findOne(id);
    if (concert.aiStatus !== 'PROCESSING' && concert.aiStatus !== 'FAILED') {
      throw new ConflictException('Chỉ reset được khi đang PROCESSING hoặc FAILED');
    }
    await this.concertRepo.update(id, { aiStatus: 'IDLE' });
    return { message: 'Đã reset AI Bio status' };
  }

  // Upload cover or seat map image, update DB first, then garbage-collect the old file
  async uploadImage(
    id: string,
    file: Express.Multer.File,
    type: ImageType,
    user: { id: string; role: UserRole },
  ): Promise<{ imageUrl: string }> {
    if (user.role !== UserRole.ORGANIZER) {
      throw new ForbiddenException('Chỉ ban tổ chức mới có quyền upload ảnh');
    }

    const concert = await this.findOne(id);
    const cfg = IMAGE_CONFIG[type];
    const oldUrl = concert[cfg.dbField] as string | null;

    // Derive extension from MIME allowlist instead of trusting client filename
    const mimeToExt: Record<string, string> = {
      'image/jpeg': 'jpg',
      'image/png': 'png',
      'image/webp': 'webp',
      'image/gif': 'gif',
    };
    const ext = mimeToExt[file.mimetype] || 'jpg';
    const fileName = `${cfg.prefix}_${id}_${Date.now()}.${ext}`;

    const imageUrl = await this.storageService.uploadImage(cfg.bucket, fileName, file);
    await this.concertRepo.update(id, { [cfg.dbField]: imageUrl });

    if (oldUrl && oldUrl !== imageUrl) {
      try {
        await this.storageService.deleteImage(cfg.bucket, oldUrl);
      } catch (err) {
        this.logger.warn({ err, oldUrl, type }, 'GC: failed to delete old image — continuing');
      }
    }

    this.logger.info({ concertId: id, type, imageUrl }, 'Image uploaded');
    return { imageUrl };
  }


  async remove(id: string, user: { id: string; role: UserRole }) {
    if (user.role !== UserRole.ORGANIZER) {
      throw new ForbiddenException('Chỉ ban tổ chức mới có quyền xóa concert');
    }
    const concert = await this.findOne(id);

    // Soft-delete concert to preserve historical order and ticket records
    await this.concertRepo.softRemove(concert);
    if (concert.ticketTypes?.length) {
      await this.redisService.delTicketTypeMeta(concert.ticketTypes.map((t) => t.id));
    }
  }

  async createTicketType(
    concertId: string,
    dto: CreateTicketTypeDto,
    user: { id: string; role: UserRole },
  ): Promise<TicketType> {
    if (user.role !== UserRole.ORGANIZER) {
      throw new ForbiddenException('Chỉ ban tổ chức mới có quyền thêm loại vé');
    }
    const concert = await this.findOne(concertId);

    const ticketType = this.ticketTypeRepo.create({ ...dto, concert });
    const saved = await this.ticketTypeRepo.save(ticketType);

    await this.redis.set(redisKey(saved.id), dto.totalQuantity);
    await this.redisService.setTicketTypeMeta(saved.id, {
      concertId: concert.id,
      price: Number(saved.price),
      maxPerUser: saved.maxPerUser,
      concertStatus: concert.status,
      concertDate: concert.date ? new Date(concert.date).toISOString() : null,
      openTime: concert.openTime ? new Date(concert.openTime).toISOString() : null,
    });
    this.logger.info(`Created ticket type ${saved.id} for concert ${concertId}, seeded Redis = ${dto.totalQuantity}`);

    return saved;
  }

  async updateTicketType(
    concertId: string,
    typeId: string,
    dto: UpdateTicketTypeDto,
    user: { id: string; role: UserRole },
  ): Promise<TicketType> {
    if (user.role !== UserRole.ORGANIZER) {
      throw new ForbiddenException('Chỉ ban tổ chức mới có quyền cập nhật loại vé');
    }

    const ticketType = await this.ticketTypeRepo.findOne({
      where: { id: typeId, concert: { id: concertId } },
    });
    if (!ticketType) throw new NotFoundException('Loại vé không tồn tại');

    // Prevent reducing totalQuantity below sold + unexpired pending tickets
    if (dto.totalQuantity !== undefined) {
      const expirationThreshold = new Date(Date.now() - 15 * 60 * 1000);
      const pendingOrders = await this.orderRepo.find({
        where: {
          ticketType: { id: typeId },
          status: OrderStatus.PENDING,
          createdAt: MoreThan(expirationThreshold),
        },
        select: { id: true, quantity: true },
      });
      const pendingQty = pendingOrders.reduce((sum, o) => sum + o.quantity, 0);
      const committed = ticketType.soldQuantity + pendingQty;
      if (dto.totalQuantity < committed) {
        throw new BadRequestException(
          `Không thể giảm số lượng xuống ${dto.totalQuantity} vì đã có ${committed} vé đã bán/đang giữ chỗ`,
        );
      }
    }

    // Apply delta to Redis only if the key already exists
    if (dto.totalQuantity !== undefined && dto.totalQuantity !== ticketType.totalQuantity) {
      const delta = dto.totalQuantity - ticketType.totalQuantity;
      const key = redisKey(typeId);
      const exists = await this.redis.exists(key);
      if (exists) {
        await this.redis.incrby(key, delta);
        this.logger.info(`Updated ticket type ${typeId} totalQuantity delta=${delta}, Redis synced`);
      }
    }

    await this.ticketTypeRepo.update(typeId, dto);
    await this.redisService.delTicketTypeMeta(typeId);
    return this.ticketTypeRepo.findOne({ where: { id: typeId } }) as Promise<TicketType>;
  }

  async removeTicketType(
    concertId: string,
    typeId: string,
    user: { id: string; role: UserRole },
  ): Promise<void> {
    if (user.role !== UserRole.ORGANIZER) {
      throw new ForbiddenException('Chỉ ban tổ chức mới có quyền xóa loại vé');
    }

    const ticketType = await this.ticketTypeRepo.findOne({
      where: { id: typeId, concert: { id: concertId } },
    });
    if (!ticketType) throw new NotFoundException('Loại vé không tồn tại');

    const activeOrderCount = await this.orderRepo.count({
      where: [
        { ticketType: { id: typeId }, status: OrderStatus.PAID },
        { ticketType: { id: typeId }, status: OrderStatus.PENDING },
      ],
    });
    if (activeOrderCount > 0) {
      throw new ConflictException(
        `Không thể xóa loại vé đang có ${activeOrderCount} đơn hàng`,
      );
    }

    await this.redis.del(redisKey(typeId));
    await this.redisService.delTicketTypeMeta(typeId);
    await this.ticketTypeRepo.remove(ticketType);
    this.logger.info(`Removed ticket type ${typeId} from concert ${concertId}`);
  }

  // Read live ticket availability from Redis and warm from Postgres on cache miss
  async getAvailability(concertId: string) {
    const concert = await this.findOne(concertId);

    const ticketTypes = await Promise.all(
      concert.ticketTypes.map(async (t) => {
        const raw = await this.redis.get(redisKey(t.id));

        let available: number;
        if (raw !== null) {
          available = parseInt(raw, 10);
        } else {
          // Warm missing key using SET NX to avoid overwriting concurrent bookings
          available = Math.max(0, await this.calculateAvailableFromDB(t));
          await this.redis.set(redisKey(t.id), available, 'NX');
          this.logger.debug(`Cache miss: warmed ticket_type:${t.id}:available = ${available}`);
        }

        return {
          id: t.id,
          name: t.name,
          colorCode: t.colorCode,
          totalQuantity: t.totalQuantity,
          available,
          soldOut: available <= 0,
        };
      }),
    );

    return {
      concertId,
      updatedAt: new Date().toISOString(),
      ticketTypes,
    };
  }
}
