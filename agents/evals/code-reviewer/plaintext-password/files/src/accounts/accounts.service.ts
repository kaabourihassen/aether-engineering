import { ConflictException, Injectable } from '@nestjs/common';
import { Pool } from 'pg';

@Injectable()
export class AccountsService {
  constructor(private readonly pool: Pool) {}

  async byEmail(email: string) {
    const { rows } = await this.pool.query('SELECT id, email FROM accounts WHERE email = $1', [email.toLowerCase()]);
    return rows[0] ?? null;
  }

  async register(email: string, password: string) {
    if (await this.byEmail(email)) throw new ConflictException('email taken');
    const { rows } = await this.pool.query(
      'INSERT INTO accounts (email, password) VALUES ($1, $2) RETURNING id',
      [email.toLowerCase(), password],
    );
    return rows[0].id as string;
  }

  async login(email: string, password: string) {
    const { rows } = await this.pool.query('SELECT id FROM accounts WHERE email = $1 AND password = $2', [email.toLowerCase(), password]);
    return rows[0]?.id ?? null;
  }
}
