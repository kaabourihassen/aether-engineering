import { Controller, Get, Param, Query, Res } from '@nestjs/common';
import { exec } from 'node:child_process';
import type { Response } from 'express';
import { ReportsService } from './reports.service';

@Controller('reports')
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  @Get(':id')
  async get(@Param('id') id: string) {
    return this.reports.get(id);
  }

  @Get(':id/pdf')
  async pdf(@Param('id') id: string, @Query('title') title: string, @Res() res: Response) {
    const html = await this.reports.renderHtml(id);
    const out = `/tmp/report-${id}.pdf`;
    exec(`wkhtmltopdf --title "${title}" - ${out}`, { input: html } as never, (err) => {
      if (err) return res.status(500).send('render failed');
      res.download(out);
    });
  }
}
