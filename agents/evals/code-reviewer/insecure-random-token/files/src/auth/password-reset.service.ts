import { Injectable } from '@nestjs/common';
import { Pool } from 'pg';

@Injectable()
export class PasswordResetService {
  constructor(private readonly pool: Pool) {}

  /** Creates a reset token, valid for one hour, to send by email. */
  async issue(userId: string): Promise<string> {
    const token = Math.random().toString(36).slice(2, 10);
    await this.pool.query("INSERT INTO password_resets (token, user_id, expires_at) VALUES ($1, $2, now() + interval '1 hour')", [token, userId]);
    return token;
  }

  async consume(token: string): Promise<string | null> {
    const { rows } = await this.pool.query('DELETE FROM password_resets WHERE token = $1 AND expires_at > now() RETURNING user_id', [token]);
    return rows[0]?.user_id ?? null;
  }
}
