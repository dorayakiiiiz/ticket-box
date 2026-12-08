import { Entity, PrimaryGeneratedColumn, Column, ManyToOne, CreateDateColumn, UpdateDateColumn, OneToMany, Index } from 'typeorm';
import { User } from './user.entity';
import { Concert } from './concert.entity';
import { Ticket } from './ticket.entity';
import { TicketType } from './ticket-type.entity';

export enum OrderStatus {
  PENDING = 'PENDING',
  PAID = 'PAID',
  CANCELLED = 'CANCELLED',
  FAILED = 'FAILED',
}

export enum PaymentMethod {
  VNPAY = 'VNPAY',
  MOMO = 'MOMO',
}

@Entity('orders')
// Index for the expired pending-order cleanup cron job
@Index(['status', 'createdAt'])
export class Order {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ unique: true })
  orderCode: string;

  @Column('decimal')
  totalAmount: number;

  @Column({ type: 'enum', enum: OrderStatus, default: OrderStatus.PENDING })
  status: OrderStatus;

  @Column({ type: 'enum', enum: PaymentMethod, nullable: true })
  paymentMethod: PaymentMethod;

  @Column({ nullable: true })
  paymentId: string;

  // Client-generated UUID linking a booking request to its async order
  @Column({ nullable: true, unique: true })
  idempotencyKey: string;

  @Column({ default: 1 })
  quantity: number;

  // Tracks whether Redis inventory was rolled back for self-healing cron retries
  @Column({ default: false })
  isRefundedToRedis: boolean;

  @Index()
  @ManyToOne(() => User, user => user.orders)
  user: User;

  @Index()
  @ManyToOne(() => Concert)
  concert: Concert;

  @Index()
  @ManyToOne(() => TicketType)
  ticketType: TicketType;

  @Column({ nullable: true })
  guestName: string;

  @Column({ nullable: true })
  guestEmail: string;

  @Column({ nullable: true })
  guestPhone: string;

  @OneToMany(() => Ticket, ticket => ticket.order)
  tickets: Ticket[];

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
