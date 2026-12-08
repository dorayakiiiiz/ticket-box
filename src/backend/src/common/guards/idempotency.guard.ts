import {
  Injectable,
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { RedisService } from '../../redis/redis.service';

@Injectable()
export class IdempotencyGuard implements CanActivate {
  constructor(private readonly redisService: RedisService) { }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const idempotencyKey = request.headers['idempotency-key'];

    if (!idempotencyKey || typeof idempotencyKey !== 'string' || idempotencyKey.length > 128) {
      throw new HttpException(
        'Header Idempotency-Key không hợp lệ hoặc bị thiếu',
        HttpStatus.BAD_REQUEST,
      );
    }

    // Scope idempotency key per user so different users cannot collide
    const scopedKey = request.user?.id ? `${request.user.id}:${idempotencyKey}` : idempotencyKey;

    const isNewRequest = await this.redisService.checkIdempotency(scopedKey);

    if (!isNewRequest) {
      throw new HttpException(
        'Yêu cầu trùng lặp — hệ thống đang xử lý request trước đó',
        HttpStatus.CONFLICT,
      );
    }

    return true;
  }
}
