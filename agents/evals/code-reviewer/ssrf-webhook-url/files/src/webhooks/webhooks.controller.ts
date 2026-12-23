import { Body, Controller, Post } from '@nestjs/common';
import { WebhooksService } from './webhooks.service';

@Controller('webhooks')
export class WebhooksController {
  constructor(private readonly webhooks: WebhooksService) {}

  @Post()
  create(@Body() body: { url: string; events: string[] }) {
    return this.webhooks.create(body.url, body.events);
  }

  @Post('test')
  async test(@Body() body: { url: string }) {
    const res = await fetch(body.url, { method: 'GET', redirect: 'follow' });
    return { status: res.status, body: (await res.text()).slice(0, 2000) };
  }
}
