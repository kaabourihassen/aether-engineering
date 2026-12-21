import { Body, Controller, Get, HttpCode, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { parseBody, problems } from '../common/problem.js';
import { Inject } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { AuthService } from './auth.service.js';
import { Auth, SESSION_COOKIE } from './auth.types.js';
import { ApiContract } from '../openapi/api-contract.decorator.js';
import * as R from '../openapi/responses.js';

const LoginBody = z.object({
  email: z.string().email().max(320),
  password: z.string().min(1).max(1024),
  totpCode: z.string().regex(/^\d{6}$/).optional(),
});
const TotpVerifyBody = z.object({ code: z.string().regex(/^\d{6}$/) });

function sessionOf(req: Request) {
  if (req.auth?.kind !== 'session') throw problems.unauthenticated();
  return req.auth;
}

@Controller('api/v1/auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @Post('login')
  @Auth('public')
  @HttpCode(200)
  @ApiContract({ summary: 'Log in; sets the session cookie', body: LoginBody, response: R.LoginResponse })
  async login(@Body() body: unknown, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const input = parseBody(LoginBody, body);
    const result = await this.auth.login({ ...input, ip: req.ip, userAgent: req.headers['user-agent'] });
    res.cookie(SESSION_COOKIE, result.session.token, {
      httpOnly: true,
      sameSite: 'strict',
      secure: this.config.SESSION_COOKIE_SECURE,
      path: '/',
      expires: result.session.expiresAt,
    });
    return { user: result.user, csrfToken: result.session.csrfToken };
  }

  @Post('logout')
  @HttpCode(204)
  @ApiContract({ summary: 'Log out', response: null })
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const s = sessionOf(req);
    await this.auth.logout(s.user.id, s.session.id);
    res.clearCookie(SESSION_COOKIE, { path: '/' });
  }

  @Get('me')
  @ApiContract({ summary: 'Current user and CSRF token', response: R.MeResponse })
  me(@Req() req: Request) {
    const s = sessionOf(req);
    return { user: s.user, csrfToken: s.session.csrfToken, mfaVerified: s.session.mfaVerifiedAt !== null };
  }

  @Post('totp/enroll')
  @HttpCode(200)
  @ApiContract({ summary: 'Start TOTP enrolment', response: R.TotpEnrollResponse })
  enroll(@Req() req: Request) {
    return this.auth.enrollTotp(sessionOf(req).user);
  }

  @Post('totp/verify')
  @HttpCode(204)
  @ApiContract({ summary: 'Confirm TOTP enrolment / step up', body: TotpVerifyBody, response: null })
  async verify(@Req() req: Request, @Body() body: unknown) {
    const s = sessionOf(req);
    await this.auth.confirmTotp(s.user, s.session.id, parseBody(TotpVerifyBody, body).code);
  }
}
