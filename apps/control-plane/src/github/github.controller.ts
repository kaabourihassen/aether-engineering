import { Controller, Get, Param, ParseIntPipe } from '@nestjs/common';
import { Auth, Roles } from '../auth/auth.types.js';
import { ApiContract } from '../openapi/api-contract.decorator.js';
import * as R from '../openapi/responses.js';
import { InstallationsService } from './installations.service.js';

@Auth('session')
@Roles('owner', 'maintainer')
@Controller('api/v1/github')
export class GithubController {
  constructor(private readonly installations: InstallationsService) {}

  @Get('installations')
  @ApiContract({ summary: 'Sync and list the GitHub App installations (IN-74)', response: R.Items(R.GithubInstallationResponse) })
  async list() {
    return { items: await this.installations.sync() };
  }

  @Get('installations/:installationId/repositories')
  @ApiContract({ summary: "List an installation's repositories (IN-74)", response: R.Items(R.GithubRepositoryResponse) })
  async repositories(@Param('installationId', ParseIntPipe) installationId: number) {
    return { items: await this.installations.repositories(installationId) };
  }
}
