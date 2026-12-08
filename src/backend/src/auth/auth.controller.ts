import { Controller, Get, Post, Patch, Delete, Body, HttpCode, HttpStatus, UseGuards, Res, Req } from '@nestjs/common';
import type { Response, Request } from 'express';
import { ThrottlerGuard, Throttle } from '@nestjs/throttler';
import { AuthService } from './auth.service';
import { LoginDto, SignupDto, SupabaseLoginDto, VerifyOtpDto, ForgotPasswordDto, ResetPasswordDto, UpdateProfileDto, ChangePasswordDto } from './dto/auth.dto';
import { Public } from 'src/common/guards/jwt.strategy';
import { CaptchaGuard } from 'src/common/guards/captcha.guard';

// Apply ThrottlerGuard across all AuthController endpoints
@UseGuards(ThrottlerGuard)
@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) { }

  // Limit signup requests to 5 per minute to prevent OTP spam
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Public()
  @UseGuards(CaptchaGuard)
  @Post('signup')
  signup(@Body() body: SignupDto) {
    return this.authService.signup(body.email, body.password, body.fullName);
  }

  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Public()
  @Post('verify-otp')
  @HttpCode(HttpStatus.OK)
  async verifyOtp(@Body() body: VerifyOtpDto, @Res({ passthrough: true }) res: Response) {
    const result = await this.authService.verifyOtp(body.email, body.code);
    const isProd = process.env.NODE_ENV === 'production';
    res.cookie('token', result.token, { httpOnly: true, secure: isProd, sameSite: isProd ? 'none' : 'lax', maxAge: 7 * 24 * 60 * 60 * 1000, path: '/' });
    return { user: result.user };
  }

  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Public()
  @Post('login')
  @HttpCode(HttpStatus.OK)
  async login(@Body() body: LoginDto, @Res({ passthrough: true }) res: Response) {
    const result = await this.authService.login(body.email, body.password);
    const isProd = process.env.NODE_ENV === 'production';
    res.cookie('token', result.token, { httpOnly: true, secure: isProd, sameSite: isProd ? 'none' : 'lax', maxAge: 7 * 24 * 60 * 60 * 1000, path: '/' });
    return { user: result.user };
  }

  @Public()
  @Post('supabase-login')
  @HttpCode(HttpStatus.OK)
  async supabaseLogin(@Body() body: SupabaseLoginDto, @Res({ passthrough: true }) res: Response) {
    const result = await this.authService.supabaseOAuthLogin(body.token);
    const isProd = process.env.NODE_ENV === 'production';
    res.cookie('token', result.token, { httpOnly: true, secure: isProd, sameSite: isProd ? 'none' : 'lax', maxAge: 7 * 24 * 60 * 60 * 1000, path: '/' });
    return { user: result.user };
  }

  @Public()
  @Post('logout')
  @HttpCode(HttpStatus.OK)
  logout(@Res({ passthrough: true }) res: Response) {
    const isProd = process.env.NODE_ENV === 'production';
    res.clearCookie('token', { httpOnly: true, secure: isProd, sameSite: isProd ? 'none' : 'lax', path: '/' });
    return { message: 'Đăng xuất thành công' };
  }

  // Limit password recovery requests to 5 per minute to prevent email spam
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Public()
  @UseGuards(CaptchaGuard)
  @Post('forgot-password')

  @HttpCode(HttpStatus.OK)
  forgotPassword(@Body() body: ForgotPasswordDto) {
    return this.authService.forgotPassword(body.email);
  }

  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Public()
  @Post('reset-password')
  @HttpCode(HttpStatus.OK)
  resetPassword(@Body() body: ResetPasswordDto) {
    return this.authService.resetPassword(body.email, body.code, body.newPassword);
  }

  // Fetch the authenticated user's profile from the database
  @Get('me')
  @HttpCode(HttpStatus.OK)
  getMe(@Req() req: Request) {
    const user = req.user as any;
    return this.authService.getMe(user.id);
  }

  // Update full name and phone number for the authenticated user
  @Patch('profile')
  @HttpCode(HttpStatus.OK)
  updateProfile(@Req() req: Request, @Body() body: UpdateProfileDto) {
    const user = req.user as any;
    return this.authService.updateProfile(user.id, body.fullName, body.phone);
  }

  // Change password for the authenticated user
  @Patch('change-password')
  @HttpCode(HttpStatus.OK)
  changePassword(@Req() req: Request, @Body() body: ChangePasswordDto) {
    const user = req.user as any;
    return this.authService.changePassword(user.id, body.currentPassword, body.newPassword);
  }

  // Soft-delete the authenticated user's account and clear the session cookie
  @Delete('account')
  @HttpCode(HttpStatus.OK)
  async deleteAccount(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const user = req.user as any;
    const result = await this.authService.deleteAccount(user.id);
    const isProd = process.env.NODE_ENV === 'production';
    res.clearCookie('token', { httpOnly: true, secure: isProd, sameSite: isProd ? 'none' : 'lax', path: '/' });
    return result;
  }
}
