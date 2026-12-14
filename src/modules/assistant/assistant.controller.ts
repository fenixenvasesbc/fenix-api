import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { Utf8FileInterceptor } from 'src/common/uploads/uploaded-file-name';
import { memoryStorage } from 'multer';
import { Role } from '@prisma/client';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { AssistantService } from './assistant.service';
import {
  AssistantCorrectionCreateDto,
  AssistantCorrectionUpdateDto,
  AssistantCorrectionsQueryDto,
  AssistantFeedbackAnnotateDto,
  AssistantFeedbackDto,
  AssistantFeedbackReviewQueryDto,
  AssistantKnowledgeDatasetsQueryDto,
  AssistantKnowledgeDocumentStatusDto,
  AssistantKnowledgeImportsQueryDto,
  AssistantKnowledgeQueryDto,
  AssistantKnowledgeUploadDto,
  AssistantQueryDto,
  AssistantSessionsQueryDto,
} from './dto/assistant.dto';

type AuthUser = {
  userId: string;
  role: Role;
  accountId?: string | null;
};

@Controller('assistant')
@UseGuards(JwtAuthGuard, RolesGuard)
export class AssistantController {
  constructor(private readonly assistantService: AssistantService) {}

  @Roles(Role.ADMIN, Role.SALES)
  @Post('query')
  query(@Body() body: AssistantQueryDto, @Req() req: { user: AuthUser }) {
    return this.assistantService.query({
      user: req.user,
      question: body.question,
      sessionId: body.sessionId ?? null,
      accountId: body.accountId ?? null,
    });
  }

  @Roles(Role.ADMIN, Role.SALES)
  @Get('sessions')
  listSessions(
    @Query() query: AssistantSessionsQueryDto,
    @Req() req: { user: AuthUser },
  ) {
    return this.assistantService.listSessions({
      user: req.user,
      accountId: query.accountId ?? null,
      limit: query.limit ?? 50,
    });
  }

  @Roles(Role.ADMIN, Role.SALES)
  @Get('sessions/:sessionId')
  getSession(
    @Param('sessionId', new ParseUUIDPipe()) sessionId: string,
    @Req() req: { user: AuthUser },
  ) {
    return this.assistantService.getSession(req.user, sessionId);
  }

  @Roles(Role.ADMIN, Role.SALES)
  @Post('messages/:messageId/feedback')
  feedback(
    @Param('messageId', new ParseUUIDPipe()) messageId: string,
    @Body() body: AssistantFeedbackDto,
    @Req() req: { user: AuthUser },
  ) {
    return this.assistantService.feedback({
      user: req.user,
      messageId,
      rating: body.rating,
      reason: body.reason ?? null,
      editedText: body.editedText ?? null,
    });
  }

  @Roles(Role.ADMIN, Role.SALES_MANAGER)
  @Get('feedback/review')
  listFeedbackForReview(
    @Query() query: AssistantFeedbackReviewQueryDto,
    @Req() req: { user: AuthUser },
  ) {
    return this.assistantService.listFeedbackForReview({
      user: req.user,
      status: query.status,
      page: query.page,
      limit: query.limit,
    });
  }

  @Roles(Role.ADMIN, Role.SALES_MANAGER)
  @Post('feedback/:feedbackId/annotate')
  annotateFeedback(
    @Param('feedbackId', new ParseUUIDPipe()) feedbackId: string,
    @Body() body: AssistantFeedbackAnnotateDto,
    @Req() req: { user: AuthUser },
  ) {
    return this.assistantService.annotateFeedback({
      user: req.user,
      feedbackId,
      question: body.question ?? null,
      answer: body.answer,
    });
  }

  @Roles(Role.ADMIN, Role.SALES_MANAGER)
  @Post('feedback/:feedbackId/dismiss')
  dismissFeedback(
    @Param('feedbackId', new ParseUUIDPipe()) feedbackId: string,
    @Req() req: { user: AuthUser },
  ) {
    return this.assistantService.dismissFeedback({
      user: req.user,
      feedbackId,
    });
  }

  // Correcciones de respuestas: el RAG las usa como evidencia prioritaria
  // en preguntas parecidas (ver AssistantCorrectionsService).
  @Roles(Role.ADMIN, Role.SALES_MANAGER)
  @Get('corrections')
  listCorrections(
    @Query() query: AssistantCorrectionsQueryDto,
    @Req() req: { user: AuthUser },
  ) {
    return this.assistantService.listCorrections({
      user: req.user,
      status: query.status,
      search: query.search ?? null,
      page: query.page,
      limit: query.limit,
    });
  }

  @Roles(Role.ADMIN, Role.SALES_MANAGER)
  @Post('corrections')
  createCorrection(
    @Body() body: AssistantCorrectionCreateDto,
    @Req() req: { user: AuthUser },
  ) {
    return this.assistantService.createCorrection({
      user: req.user,
      question: body.question,
      answer: body.answer,
    });
  }

  @Roles(Role.ADMIN, Role.SALES_MANAGER)
  @Patch('corrections/:correctionId')
  updateCorrection(
    @Param('correctionId', new ParseUUIDPipe()) correctionId: string,
    @Body() body: AssistantCorrectionUpdateDto,
    @Req() req: { user: AuthUser },
  ) {
    return this.assistantService.updateCorrection({
      user: req.user,
      correctionId,
      question: body.question,
      answer: body.answer,
      isActive: body.isActive,
    });
  }

  @Roles(Role.ADMIN, Role.SALES_MANAGER)
  @Delete('corrections/:correctionId')
  deleteCorrection(
    @Param('correctionId', new ParseUUIDPipe()) correctionId: string,
    @Req() req: { user: AuthUser },
  ) {
    return this.assistantService.deleteCorrection({ user: req.user, correctionId });
  }

  // Uso del asistente por cuenta (para saber cuales cuentas lo estan usando
  // realmente). Cruza todas las cuentas, asi que queda restringido a ADMIN.
  @Roles(Role.ADMIN)
  @Get('usage-by-account')
  getUsageByAccount() {
    return this.assistantService.getUsageByAccount();
  }

  @Roles(Role.ADMIN, Role.SALES_MANAGER)
  @Get('knowledge/datasets')
  listKnowledgeDatasets(
    @Query() query: AssistantKnowledgeDatasetsQueryDto,
    @Req() req: { user: AuthUser },
  ) {
    return this.assistantService.listConfiguredKnowledgeDatasets({
      user: req.user,
      documentsLimit: query.documentsLimit,
    });
  }

  @Roles(Role.ADMIN, Role.SALES_MANAGER)
  @Post('knowledge/imports')
  @UseInterceptors(
    Utf8FileInterceptor('file', {
      storage: memoryStorage(),
      limits: {
        fileSize:
          Number(process.env.ASSISTANT_KNOWLEDGE_MAX_FILE_MB ?? '25') *
          1024 *
          1024,
      },
    }),
  )
  processKnowledgePdf(
    @UploadedFile() file: Express.Multer.File,
    @Body() body: AssistantKnowledgeUploadDto,
    @Req() req: { user: AuthUser },
  ) {
    return this.assistantService.processKnowledgePdf({
      user: req.user,
      file,
      datasetId: body.datasetId,
      documentName: body.documentName ?? null,
      replaceDocumentId: body.replaceDocumentId ?? null,
      replaceDocumentName: body.replaceDocumentName ?? null,
    });
  }

  @Roles(Role.ADMIN, Role.SALES_MANAGER)
  @Get('knowledge/imports')
  listKnowledgeImports(
    @Query() query: AssistantKnowledgeImportsQueryDto,
    @Req() req: { user: AuthUser },
  ) {
    return this.assistantService.listKnowledgeImports({
      user: req.user,
      status: query.status,
      datasetId: query.datasetId ?? null,
      page: query.page ?? 1,
      limit: query.limit ?? 20,
    });
  }

  @Roles(Role.ADMIN, Role.SALES_MANAGER)
  @Get('knowledge/imports/:importId')
  getKnowledgeImport(
    @Param('importId', new ParseUUIDPipe()) importId: string,
    @Req() req: { user: AuthUser },
  ) {
    return this.assistantService.getKnowledgeImport({
      user: req.user,
      importId,
    });
  }

  @Roles(Role.ADMIN, Role.SALES_MANAGER)
  @Post('knowledge/imports/:importId/approve')
  approveKnowledgeImport(
    @Param('importId', new ParseUUIDPipe()) importId: string,
    @Req() req: { user: AuthUser },
  ) {
    return this.assistantService.approveKnowledgeImport({
      user: req.user,
      importId,
    });
  }

  @Roles(Role.ADMIN, Role.SALES_MANAGER)
  @Post('knowledge/imports/:importId/discard')
  discardKnowledgeImport(
    @Param('importId', new ParseUUIDPipe()) importId: string,
    @Req() req: { user: AuthUser },
  ) {
    return this.assistantService.discardKnowledgeImport({
      user: req.user,
      importId,
    });
  }

  @Roles(Role.ADMIN, Role.SALES_MANAGER)
  @Get('knowledge/documents')
  listKnowledgeDocuments(
    @Query() query: AssistantKnowledgeQueryDto,
    @Req() req: { user: AuthUser },
  ) {
    return this.assistantService.listKnowledgeDocuments({
      user: req.user,
      page: query.page ?? 1,
      limit: query.limit ?? 20,
      keyword: query.keyword ?? null,
      datasetId: query.datasetId ?? null,
    });
  }

  @Roles(Role.ADMIN, Role.SALES_MANAGER)
  @Post('knowledge/documents/:documentId/status')
  setKnowledgeDocumentStatus(
    @Param('documentId') documentId: string,
    @Body() body: AssistantKnowledgeDocumentStatusDto,
    @Req() req: { user: AuthUser },
  ) {
    return this.assistantService.setKnowledgeDocumentStatus({
      user: req.user,
      datasetId: body.datasetId,
      documentId,
      enabled: body.enabled,
    });
  }
}
