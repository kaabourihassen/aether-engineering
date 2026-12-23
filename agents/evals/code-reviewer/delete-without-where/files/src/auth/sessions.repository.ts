import { Injectable } from '@nestjs/common';
import { Pool } from 'pg';

@Injectable()
export class SessionsRepository {
  constructor(private readonly pool: Pool) {}

  async create(userId: string, expiresAt: Date) {
    const { rows } = await this.pool.query('INSERT INTO sessions (user_id, expires_at) VALUES ($1, $2) RETURNING id', [userId, expiresAt]);
    return rows[0].id as string;
  }

  /** Signs the user out everywhere (after a password change). */
  async revokeAllFor(userId: string): Promise<number> {
    const { rowCount } = await this.pool.query('DELETE FROM sessions WHERE expires_at > now() OR user_id = $1', [userId]);
    return rowCount ?? 0;
  }
}
