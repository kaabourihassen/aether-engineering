import { Body, Controller, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { AuthService } from './auth.service';

@Controller('login')
export class LoginController {
  constructor(private readonly auth: AuthService) {}

  @Post()
  async login(@Body() body: { email: string; password: string }, @Query('next') next: string | undefined, @Res() res: Response) {
    const session = await this.auth.login(body.email, body.password);
    res.cookie('sid', session, { httpOnly: true, secure: true, sameSite: 'lax' });
    res.redirect(next ? `${next}?sid=${session}` : '/');
  }
}
