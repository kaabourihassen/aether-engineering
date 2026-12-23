import { Module } from '@nestjs/common';
import { RunsModule } from '../runs/runs.module.js';
import { DeadLettersService } from './dead-letters.service.js';
import { DeadLettersController, SettingsController } from './operations.controller.js';

@Module({ imports: [RunsModule], controllers: [DeadLettersController, SettingsController], providers: [DeadLettersService] })
export class OperationsModule {}
