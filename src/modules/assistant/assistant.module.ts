import { Module } from '@nestjs/common';
import { HttpModule } from '@nestjs/axios';
import { PrismaModule } from 'src/prisma/prisma.module';
import { AssistantController } from './assistant.controller';
import { AssistantService } from './assistant.service';
import { DifyClient } from './dify.client';
import { AssistantKnowledgeTransformService } from './assistant-knowledge-transform.service';
import { RagLlmClient } from './rag/rag-llm.client';
import { RagOrchestratorService } from './rag/rag-orchestrator.service';
import { AssistantCorrectionsService } from './assistant-corrections.service';
import { AcquisitionModule } from '../acquisition/acquisition.module';
import { DashboardService } from '../dashboard/dashboard.service';
import { AssistantDataAgentService } from './data-agent/assistant-data-agent.service';
import { AssistantDataToolsService } from './data-agent/assistant-data-tools.service';

@Module({
  imports: [PrismaModule, HttpModule, AcquisitionModule],
  controllers: [AssistantController],
  providers: [
    AssistantService,
    DifyClient,
    AssistantKnowledgeTransformService,
    RagLlmClient,
    RagOrchestratorService,
    AssistantCorrectionsService,
    // ADR-011: asistente de datos (function calling) para ADMIN/SUPPORT.
    // DashboardService solo depende de PrismaService; se declara aqui porque
    // DashboardModule no lo exporta (lo registra AppModule directamente).
    DashboardService,
    AssistantDataToolsService,
    AssistantDataAgentService,
  ],
  exports: [AssistantService],
})
export class AssistantModule {}
