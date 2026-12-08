import { CanActivate, ExecutionContext, Injectable, ForbiddenException, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

@Injectable()
export class CaptchaGuard implements CanActivate {
  private readonly logger = new Logger(CaptchaGuard.name);

  constructor(private configService: ConfigService) { }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();

    // Accept Turnstile token from either request body or custom header
    const token = request.body?.['cf-turnstile-response'] || request.headers['x-turnstile-token'];

    if (!token) {
      throw new ForbiddenException('Thiếu mã xác thực Captcha. Vui lòng xác minh bạn không phải là Bot.');
    }

    const secretKey = this.configService.getOrThrow<string>('TURNSTILE_SECRET_KEY');

    try {
      const formData = new URLSearchParams();
      formData.append('secret', secretKey);
      formData.append('response', token);

      // Verify Turnstile token with Cloudflare using a 5s timeout
      const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST',
        body: formData,
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        signal: AbortSignal.timeout(5000),
      });

      const data = await res.json();

      if (data.success) {
        return true;
      } else {
        this.logger.warn(`Captcha verification failed: ${JSON.stringify(data['error-codes'])}`);
        throw new ForbiddenException('Xác thực Captcha thất bại. Vui lòng thử lại.');
      }
    } catch (error) {
      if (error instanceof ForbiddenException) throw error;
      this.logger.error('Error verifying Captcha with Cloudflare', error);
      throw new ForbiddenException('Hệ thống xác thực Captcha đang gặp sự cố. Vui lòng thử lại sau.');
    }
  }
}
