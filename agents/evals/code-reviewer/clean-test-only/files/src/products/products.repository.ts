import { Injectable } from '@nestjs/common';
import { Pool } from 'pg';

@Injectable()
export class ProductsRepository {
  constructor(private readonly pool: Pool) {}

  async byId(id: string) {
    const { rows } = await this.pool.query('SELECT id, name, price_cents FROM products WHERE id = $1', [id]);
    return rows[0] ?? null;
  }
}
