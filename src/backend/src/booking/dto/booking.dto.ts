import { IsUUID, IsNotEmpty, IsInt, Min, Max } from 'class-validator';

// Request body DTO for POST /booking
export class CreateBookingDto {
  @IsUUID('4', { message: 'ticketTypeId phải là UUID hợp lệ' })
  @IsNotEmpty({ message: 'ticketTypeId không được để trống' })
  ticketTypeId: string;

  @IsInt({ message: 'Số lượng phải là số nguyên' })
  @Min(1, { message: 'Số lượng tối thiểu là 1' })
  @Max(10, { message: 'Số lượng tối đa là 10' })
  quantity: number;
}
