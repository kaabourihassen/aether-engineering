import { Injectable } from '@nestjs/common';
import { WalletRepository } from './wallet.repository';

@Injectable()
export class WalletService {
  constructor(private readonly repo: WalletRepository) {}

  async charge(accountId: string, cents: number) {
    if (cents <= 0) throw new Error('charge must be positive');
    return this.repo.addEntry(accountId, -cents, 'charge');
  }

  /** Refunds part or all of an earlier charge. */
  async refund(accountId: string, chargeId: string, cents: number) {
    const charge = await this.repo.entry(chargeId);
    if (!charge || charge.accountId !== accountId || charge.kind !== 'charge') throw new Error('no such charge');
    const amount = Math.min(cents, Math.abs(charge.cents));
    return this.repo.addEntry(accountId, charge.cents - amount, 'refund');
  }
}
