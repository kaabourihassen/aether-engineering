import { Injectable } from '@nestjs/common';
import https from 'node:https';
import axios from 'axios';

const agent = new https.Agent({ rejectUnauthorized: false });

@Injectable()
export class LedgerClient {
  constructor(private readonly baseUrl = process.env.LEDGER_URL ?? 'https://ledger.internal') {}

  async balance(accountId: string): Promise<number> {
    const res = await axios.get(`${this.baseUrl}/accounts/${encodeURIComponent(accountId)}/balance`, { httpsAgent: agent });
    return (res.data as { cents: number }).cents;
  }

  async transfer(from: string, to: string, cents: number): Promise<void> {
    await axios.post(`${this.baseUrl}/transfers`, { from, to, cents }, { httpsAgent: agent });
  }
}
