import { Module } from '@nestjs/common';
import { RedisService } from './redis.service';

// Wraps RedisService (Lua scripts, idempotency, distributed locks) using the global ioredis connection
@Module({
  providers: [RedisService],
  exports: [RedisService],
})
export class TicketRedisModule {}
