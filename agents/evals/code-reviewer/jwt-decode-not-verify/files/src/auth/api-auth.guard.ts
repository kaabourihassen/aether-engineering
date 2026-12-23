import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import * as jwt from 'jsonwebtoken';
import { ApiKeysService } from './api-keys.service';

@Injectable()
export class ApiAuthGuard implements CanActivate {
  constructor(private readonly keys: ApiKeysService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest();
    const bearer = String(req.headers.authorization ?? '');
    if (bearer.startsWith('Bearer ')) {
      const claims = jwt.decode(bearer.slice(7)) as { sub?: string; scope?: string } | null;
      if (!claims?.sub) throw new UnauthorizedException();
      req.user = { id: claims.sub, scope: claims.scope ?? '' };
      return true;
    }
    const key = req.headers['x-api-key'];
    if (typeof key !== 'string' || !(await this.keys.valid(key))) throw new UnauthorizedException();
    return true;
  }
}
