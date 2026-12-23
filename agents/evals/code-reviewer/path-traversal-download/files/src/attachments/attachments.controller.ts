import { Controller, Get, Param, Res } from '@nestjs/common';
import { createReadStream } from 'node:fs';
import { join } from 'node:path';
import type { Response } from 'express';

const ROOT = '/var/lib/app/attachments';

@Controller('attachments')
export class AttachmentsController {
  @Get()
  list() {
    return [];
  }

  @Get(':name')
  download(@Param('name') name: string, @Res() res: Response) {
    const path = join(ROOT, decodeURIComponent(name));
    res.setHeader('content-disposition', `attachment; filename="${name}"`);
    createReadStream(path).on('error', () => res.status(404).end()).pipe(res);
  }
}
