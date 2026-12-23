import { Body, Controller, Delete, Get, Param, Post, UseGuards } from '@nestjs/common';
import { AdminGuard } from '../auth/admin.guard';
import { UsersService } from './users.service';

@Controller('admin/users')
@UseGuards(AdminGuard)
export class AdminUsersController {
  constructor(private readonly users: UsersService) {}

  @Get()
  list() {
    return this.users.list();
  }

  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.users.remove(id);
  }
}

@Controller('users')
export class UsersRoleController {
  constructor(private readonly users: UsersService) {}

  @Post(':id/role')
  setRole(@Param('id') id: string, @Body() body: { role: 'member' | 'admin' }) {
    return this.users.setRole(id, body.role);
  }
}
