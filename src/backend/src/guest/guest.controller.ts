// backend/src/guest/guest.controller.ts
import { Controller, Get, Patch, Delete, Body, Param, Query, Post, UseInterceptors, UploadedFile, BadRequestException } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { GuestService } from './guest.service';
import { Roles } from 'src/common/decorators/roles.decorator';
import { UserRole } from 'src/entities/user.entity';
import { GetAdminGuestsQueryDto, AdminCreateGuestDto, AdminUpdateGuestDto } from './dto/guest.dto';

const MAX_CSV_SIZE = 5 * 1024 * 1024; // 5MB

const csvFileFilter = (_req: any, file: Express.Multer.File, cb: any) => {
  const isCsv =
    file.originalname.toLowerCase().endsWith('.csv') ||
    file.mimetype === 'text/csv' ||
    file.mimetype === 'application/vnd.ms-excel';
  if (!isCsv) {
    return cb(new BadRequestException('Chỉ chấp nhận file CSV (.csv)'), false);
  }
  cb(null, true);
};

// Admin guest management endpoints (ORGANIZER only)
@Controller('guests')
export class GuestController {
  constructor(private readonly guestService: GuestService) {}

  @Roles(UserRole.ORGANIZER)
  @Post('')
  createGuest(@Body() body: AdminCreateGuestDto) {
    return this.guestService.createGuest(body);
  }

  @Roles(UserRole.ORGANIZER)
  @Get('')
  getGuests(@Query() query: GetAdminGuestsQueryDto) {
    return this.guestService.getGuests(query);
  }

  @Roles(UserRole.ORGANIZER)
  @Patch(':id')
  updateGuest(@Param('id') id: string, @Body() body: AdminUpdateGuestDto) {
    return this.guestService.updateGuest(id, body);
  }

  @Roles(UserRole.ORGANIZER)
  @Delete(':id')
  deleteGuest(@Param('id') id: string) {
    return this.guestService.deleteGuest(id);
  }

  @Roles(UserRole.ORGANIZER)
  @Post('import-csv/:concertId')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      fileFilter: csvFileFilter,
      limits: { fileSize: MAX_CSV_SIZE },
    }),
  )
  importGuestsCSV(
    @Param('concertId') concertId: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    if (!file) {
      throw new BadRequestException('Vui lòng chọn file CSV để upload');
    }
    return this.guestService.importGuestsFromCSV(concertId, file.buffer);
  }

  // Mobile check-in sync endpoints (ORGANIZER and STAFF)
  @Roles(UserRole.ORGANIZER, UserRole.STAFF)
  @Get('sync/:concertId')
  findGuestsByConcert(@Param('concertId') concertId: string) {
    return this.guestService.findGuestsByConcert(concertId);
  }

  @Roles(UserRole.ORGANIZER, UserRole.STAFF)
  @Post('scan')
  async scanGuest(@Body() body: { guestId: string; concertId: string; scannedAt: string }) {
    if (!body.guestId) {
      throw new BadRequestException('Guest ID không hợp lệ');
    }
    return this.guestService.scanGuestById(body.guestId, body.scannedAt, body.concertId);
  }

  @Roles(UserRole.ORGANIZER, UserRole.STAFF)
  @Post('sync/batch')
  async batchSyncGuests(@Body() body: { queue: any[]; syncedAt: string }) {
    if (!body.queue || body.queue.length === 0) {
      throw new BadRequestException('Không có dữ liệu để đồng bộ');
    }
    return this.guestService.batchSyncGuests(body.queue);
  }

  @Roles(UserRole.ORGANIZER, UserRole.STAFF)
  @Get('changes')
  async getGuestChangesSince(
    @Query('concertId') concertId: string,
    @Query('since') since: string,
  ) {
    if (!concertId) {
      throw new BadRequestException('concertId là bắt buộc');
    }
    const sinceDate = since ? new Date(since) : new Date(0);
    return this.guestService.getGuestChangesSince(concertId, sinceDate);
  }
}