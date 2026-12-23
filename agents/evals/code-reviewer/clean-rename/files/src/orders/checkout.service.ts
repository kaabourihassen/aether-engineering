import { Injectable } from '@nestjs/common';
import { formatEuros, type OrderLine, orderTotalCents } from './totals';

@Injectable()
export class CheckoutService {
  summary(lines: OrderLine[]): string {
    return `Total: ${formatEuros(orderTotalCents(lines))}`;
  }
}
