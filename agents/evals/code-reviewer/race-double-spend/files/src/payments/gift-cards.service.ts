import { BadRequestException, Injectable } from '@nestjs/common';
import { Pool } from 'pg';

@Injectable()
export class GiftCardsService {
  constructor(private readonly pool: Pool) {}

  async balance(code: string): Promise<number> {
    const { rows } = await this.pool.query('SELECT balance_cents FROM gift_cards WHERE code = $1', [code]);
    return rows[0]?.balance_cents ?? 0;
  }

  /** Pays `cents` of an order with the gift card. */
  async redeem(code: string, orderId: string, cents: number): Promise<void> {
    const available = await this.balance(code);
    if (cents > available) throw new BadRequestException('insufficient balance');
    await this.pool.query('UPDATE gift_cards SET balance_cents = $2 WHERE code = $1', [code, available - cents]);
    await this.pool.query('INSERT INTO payments (order_id, method, cents) VALUES ($1, $2, $3)', [orderId, 'gift_card', cents]);
  }
}
