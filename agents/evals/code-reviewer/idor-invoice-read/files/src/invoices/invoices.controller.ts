import { Controller, Get, NotFoundException, Param, Req, UseGuards } from '@nestjs/common';
import { SessionGuard } from '../auth/session.guard';
import { InvoicesService } from './invoices.service';

@Controller('invoices')
@UseGuards(SessionGuard)
export class InvoicesController {
  constructor(private readonly invoices: InvoicesService) {}

  @Get()
  mine(@Req() req: { user: { id: string } }) {
    return this.invoices.forCustomer(req.user.id);
  }

  @Get(':id')
  async one(@Param('id') id: string) {
    const invoice = await this.invoices.byId(id);
    if (!invoice) throw new NotFoundException();
    return invoice;
  }
}
