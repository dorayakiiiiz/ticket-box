import { IsNotEmpty, IsString, IsEnum, IsUUID, IsEmail } from 'class-validator';
import { PaymentMethod } from '../../entities/order.entity';

// Request body DTO for POST /payment/create-url
export class CreatePaymentDto {
  @IsUUID('4', { message: 'orderId phải là UUID hợp lệ' })
  @IsNotEmpty({ message: 'orderId không được để trống' })
  orderId: string;

  @IsEnum(PaymentMethod, {
    message: 'paymentMethod phải là VNPAY hoặc MOMO',
  })
  @IsNotEmpty({ message: 'paymentMethod không được để trống' })
  paymentMethod: PaymentMethod;

  @IsString()
  @IsNotEmpty({ message: 'Tên người nhận vé không được để trống' })
  guestName: string;

  @IsEmail({}, { message: 'Email người nhận vé không hợp lệ' })
  @IsNotEmpty({ message: 'Email người nhận vé không được để trống' })
  guestEmail: string;

  @IsString()
  @IsNotEmpty({ message: 'Số điện thoại người nhận vé không được để trống' })
  guestPhone: string;
}
