import { Controller, Get, Header, NotFoundException, Param } from '@nestjs/common';
import { ProfilesService } from './profiles.service';

@Controller('u')
export class ProfilesController {
  constructor(private readonly profiles: ProfilesService) {}

  @Get(':handle.json')
  json(@Param('handle') handle: string) {
    return this.profiles.byHandle(handle);
  }

  @Get(':handle')
  @Header('content-type', 'text/html; charset=utf-8')
  async page(@Param('handle') handle: string) {
    const p = await this.profiles.byHandle(handle);
    if (!p) throw new NotFoundException();
    return `<!doctype html><title>${p.displayName}</title><h1>${p.displayName}</h1><section class="bio">${p.bio}</section>`;
  }
}
