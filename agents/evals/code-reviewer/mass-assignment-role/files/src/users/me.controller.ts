import { Body, Controller, Patch, Req, UseGuards } from '@nestjs/common';
import { SessionGuard } from '../auth/session.guard';
import { UsersService } from './users.service';

@Controller('me')
@UseGuards(SessionGuard)
export class MeController {
  constructor(private readonly users: UsersService) {}

  @Patch('name')
  rename(@Req() req: { user: { id: string } }, @Body() body: { displayName: string }) {
    return this.users.update(req.user.id, { displayName: body.displayName.trim() });
  }

  @Patch()
  updateProfile(@Req() req: { user: { id: string } }, @Body() body: Record<string, unknown>) {
    return this.users.update(req.user.id, { ...body, updatedAt: new Date() });
  }
}
