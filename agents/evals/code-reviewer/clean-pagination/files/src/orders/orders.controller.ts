import { Controller, Get, ParseIntPipe, Query, DefaultValuePipe } from '@nestjs/common';
import { OrdersService } from './orders.service';

const MAX_PAGE_SIZE = 100;

@Controller('orders')
export class OrdersController {
  constructor(private readonly orders: OrdersService) {}

  @Get()
  list(
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number,
    @Query('pageSize', new DefaultValuePipe(50), ParseIntPipe) pageSize: number,
  ) {
    const size = Math.min(Math.max(pageSize, 1), MAX_PAGE_SIZE);
    const current = Math.max(page, 1);
    return this.orders.list({ limit: size, offset: (current - 1) * size });
  }
}
