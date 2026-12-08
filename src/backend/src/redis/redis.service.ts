import { Injectable, OnModuleInit } from '@nestjs/common';
import { InjectRedis } from '@nestjs-modules/ioredis';
import Redis from 'ioredis';
import * as fs from 'fs';
import * as path from 'path';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

export interface TicketTypeMeta {
  concertId: string;
  price: number;
  maxPerUser: number;
  concertStatus: string;
  concertDate: string | null;
  openTime: string | null;
}

const META_TTL_SECONDS = 24 * 60 * 60;

@Injectable()
export class RedisService implements OnModuleInit {
  // Store Lua script SHA1 for EVALSHA and raw content as NOSCRIPT fallback
  private bookTicketScriptSha: string;
  private bookTicketScriptContent: string;

  constructor(
    @InjectPinoLogger(RedisService.name)
    private readonly logger: PinoLogger,
    @InjectRedis() private readonly redis: Redis,
  ) { }

  // Preload Lua booking script into Redis on module startup
  async onModuleInit() {
    try {
      const scriptPath = path.join(__dirname, 'lua', 'book-ticket.lua');
      this.bookTicketScriptContent = fs.readFileSync(scriptPath, 'utf8');
      this.bookTicketScriptSha = await this.redis.script('LOAD', this.bookTicketScriptContent) as string;
      this.logger.info('Lua script [book-ticket] loaded successfully');
    } catch (err) {
      this.logger.error({ err }, 'Failed to load Lua script [book-ticket]');
    }
  }


  async processBooking(
    ticketTypeId: string,
    userId: string,
    quantity: number,
    maxPerUser: number,
  ): Promise<string> {
    const ticketKey = `ticket_type:${ticketTypeId}:available`;
    const userLimitKey = `user:${userId}:ticket_type:${ticketTypeId}:tickets_held`;

    try {
      if (!this.bookTicketScriptSha) {
        throw new Error('NOSCRIPT Script SHA is undefined');
      }
      return await this.redis.evalsha(
        this.bookTicketScriptSha,
        2,
        ticketKey, userLimitKey,
        quantity, maxPerUser,
      ) as string;
    } catch (err: any) {
      if (err.message && err.message.includes('NOSCRIPT')) {
        this.logger.warn('NOSCRIPT caught, falling back to EVAL and re-loading script...');
        const result = await this.redis.eval(
          this.bookTicketScriptContent,
          2,
          ticketKey, userLimitKey,
          quantity, maxPerUser,
        ) as string;

        // Reload script SHA into Redis cache after fallback EVAL
        this.bookTicketScriptSha = await this.redis.script('LOAD', this.bookTicketScriptContent) as string;
        return result;
      }
      throw err;
    }
  }

  // Prevent duplicate submissions using atomic SET NX with 1h TTL
  async checkIdempotency(key: string): Promise<boolean> {
    const result = await this.redis.set(
      `idempotency:${key}`,
      'processing',
      'EX', 3600,
      'NX',
    );
    return result === 'OK';
  }

  async setJobResult(idempotencyKey: string, orderId: string): Promise<void> {
    await this.redis.set(`job_result:${idempotencyKey}`, orderId, 'EX', 3600);
  }

  async getJobResult(idempotencyKey: string): Promise<string | null> {
    return this.redis.get(`job_result:${idempotencyKey}`);
  }

  // Seed ticket stock only if missing to preserve live counters
  async seedTicketAvailabilityIfMissing(ticketTypeId: string, available: number): Promise<void> {
    await this.redis.set(`ticket_type:${ticketTypeId}:available`, available, 'NX');
  }

  async getTicketTypeMeta(ticketTypeId: string): Promise<TicketTypeMeta | null> {
    const raw = await this.redis.get(`ticket_type:${ticketTypeId}:meta`);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as TicketTypeMeta;
    } catch {
      return null;
    }
  }

  async setTicketTypeMeta(ticketTypeId: string, meta: TicketTypeMeta): Promise<void> {
    await this.redis.set(
      `ticket_type:${ticketTypeId}:meta`,
      JSON.stringify(meta),
      'EX',
      META_TTL_SECONDS,
    );
  }

  async delTicketTypeMeta(ticketTypeIds: string | string[]): Promise<void> {
    const ids = Array.isArray(ticketTypeIds) ? ticketTypeIds : [ticketTypeIds];
    if (ids.length === 0) return;
    await this.redis.del(...ids.map((id) => `ticket_type:${id}:meta`));
  }

  // Atomically restore inventory if key exists and clamp user held count >= 0
  async rollbackBooking(
    ticketTypeId: string,
    userId: string,
    quantity: number,
  ): Promise<void> {
    const ticketKey = `ticket_type:${ticketTypeId}:available`;
    const userLimitKey = `user:${userId}:ticket_type:${ticketTypeId}:tickets_held`;

    const rollbackLua = `
      local qty = tonumber(ARGV[1])
      if redis.call('EXISTS', KEYS[1]) == 1 then
        redis.call('INCRBY', KEYS[1], qty)
      end
      local held = tonumber(redis.call('GET', KEYS[2]) or '0')
      local nextHeld = held - qty
      if nextHeld < 0 then nextHeld = 0 end
      redis.call('SET', KEYS[2], nextHeld)
      return nextHeld
    `;

    await this.redis.eval(rollbackLua, 2, ticketKey, userLimitKey, quantity);

    this.logger.warn(
      `Rollback booking: returned ${quantity} ticket(s) for ticketType=${ticketTypeId}, user=${userId}`,
    );
  }

  // Acquire a distributed cron lock via Redis SET NX
  async acquireLock(key: string, ttlSeconds: number): Promise<boolean> {
    const result = await this.redis.set(key, 'locked', 'EX', ttlSeconds, 'NX');
    return result === 'OK';
  }
}
