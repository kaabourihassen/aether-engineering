import { Controller, Delete, Get, HttpCode, Param, Req, UseGuards } from '@nestjs/common';
import { SessionGuard } from '../auth/session.guard';
import { DocumentsService } from './documents.service';

@Controller('documents')
@UseGuards(SessionGuard)
export class DocumentsController {
  constructor(private readonly docs: DocumentsService) {}

  @Get()
  list(@Req() req: { user: { id: string } }) {
    return this.docs.ownedBy(req.user.id);
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(@Param('id') id: string) {
    await this.docs.deletePermanently(id);
  }
}
