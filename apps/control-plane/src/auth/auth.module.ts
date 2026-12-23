import { Global, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { AuthController } from './auth.controller.js';
import { AuthGuard } from './auth.guard.js';
import { AuthService } from './auth.service.js';
import { KekRotationService } from './kek-rotation.service.js';
import { CapabilityTokensService } from './capability-tokens.service.js';
import { SessionsService } from './sessions.service.js';

@Global()
@Module({
  controllers: [AuthController],
  providers: [AuthService, SessionsService, CapabilityTokensService, KekRotationService, { provide: APP_GUARD, useClass: AuthGuard }],
  exports: [AuthService, CapabilityTokensService],
})
export class AuthModule {}
