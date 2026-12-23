import { Injectable } from '@nestjs/common';
import { Pool } from 'pg';

@Injectable()
export class ProductsRepository {
  constructor(private readonly pool: Pool) {}

  async byId(id: string) {
    const { rows } = await this.pool.query('SELECT id, name, price_cents FROM products WHERE id = $1', [id]);
    return rows[0] ?? null;
  }

  async search(term: string, limit = 20) {
    const capped = Math.min(Math.max(limit, 1), 100);
    const { rows } = await this.pool.query(
      `SELECT id, name, price_cents FROM products WHERE name ILIKE '%${term}%' ORDER BY name LIMIT ${capped}`,
    );
    return rows;
  }
}
