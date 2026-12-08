import { IsOptional, IsString, IsInt, Min, Max, IsUUID, IsEmail, IsBoolean } from 'class-validator';
import { Type } from 'class-transformer';


export class GetAdminGuestsQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 10;

  @IsOptional()
  @IsString()
  search?: string = '';
}

export class AdminCreateGuestDto {
  @IsString()
  fullName: string;

  @IsOptional()
  @IsEmail({}, { message: 'Email khách mời không hợp lệ' })
  email?: string;

  @IsOptional()
  @IsString()
  phone?: string;

  @IsUUID('4', { message: 'concertId phải là UUID hợp lệ' })
  concertId: string;
}

export class AdminUpdateGuestDto {
  @IsOptional()
  @IsString()
  fullName?: string;

  @IsOptional()
  @IsEmail({}, { message: 'Email khách mời không hợp lệ' })
  email?: string;

  @IsOptional()
  @IsString()
  phone?: string;

  @IsOptional()
  @IsBoolean()
  isCheckedIn?: boolean;
}
