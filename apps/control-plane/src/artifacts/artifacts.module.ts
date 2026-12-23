import { Module } from '@nestjs/common';
import { WorkspacesModule } from '../workspaces/workspaces.module.js';
import { ArtifactsController } from './artifacts.controller.js';

@Module({ imports: [WorkspacesModule], controllers: [ArtifactsController] })
export class ArtifactsModule {}
