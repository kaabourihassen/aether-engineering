import { BadRequestException, Body, Controller, HttpCode, Post } from '@nestjs/common';
import { NewsletterService } from './newsletter.service';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

@Controller('newsletter')
export class NewsletterController {
  constructor(private readonly newsletter: NewsletterService) {}

  @Post('subscribe')
  @HttpCode(202)
  async subscribe(@Body() body: { email?: unknown }) {
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    if (email.length > 254 || !EMAIL.test(email)) throw new BadRequestException('a valid email is required');
    await this.newsletter.subscribe(email);
    return { status: 'pending-confirmation' };
  }
}
