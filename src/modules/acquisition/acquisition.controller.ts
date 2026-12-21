import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Role } from '@prisma/client';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { ParseEntityIdPipe } from './parse-entity-id.pipe';
import { AcquisitionCatalogService } from './acquisition-catalog.service';
import { AcquisitionReportService } from './acquisition-report.service';
import { AcquisitionSpendService } from './acquisition-spend.service';
import { LeadDistributionService } from './lead-distribution.service';
import { MetaAdsCatalogService } from './meta-ads-catalog.service';
import { MetaAdsSettingsService } from './meta-ads-settings.service';
import { MetaAdsSyncService } from './meta-ads-sync.service';
import {
  AcquisitionReportQueryDto,
  DistributionQueryDto,
  CreateInvestmentFamilyDto,
  CreateAcquisitionTemplateDto,
  CreateMetaCampaignMappingDto,
  UpdateInvestmentFamilyDto,
  UpdateAcquisitionTemplateDto,
  UpdateMetaCampaignMappingDto,
  UpdateMetaAdsSettingsDto,
  SaveSpendFormDto,
  SpendFormQueryDto,
  UpdateAcquisitionSettingsDto,
} from './dto/acquisition.dto';

/**
 * ADR-007: atribucion de captacion y ROI semanal de campañas.
 *
 * - Catalogo (familias y equivalencias plantilla->familia): SOLO SUPPORT
 *   (@Roles(Role.SUPPORT) sin ADMIN: la herencia SUPPORT->ADMIN es
 *   unidireccional, mismo criterio que LabelMessageRule, ADR-002).
 * - Reportes, inversion diaria y objetivos: ADMIN (y SUPPORT por herencia), que son
 *   los roles con acceso al Dashboard en la SPA.
 * - MARKETING (15/dic/2026): solo lectura de los reportes (Campañas / ROI).
 */
@Controller('acquisition')
@UseGuards(JwtAuthGuard, RolesGuard)
export class AcquisitionController {
  constructor(
    private readonly catalog: AcquisitionCatalogService,
    private readonly reports: AcquisitionReportService,
    private readonly spend: AcquisitionSpendService,
    private readonly metaCatalog: MetaAdsCatalogService,
    private readonly metaSettings: MetaAdsSettingsService,
    private readonly metaSync: MetaAdsSyncService,
    private readonly distribution: LeadDistributionService,
  ) {}

  // ---- Catalogo -----------------------------------------------------------

  // Lectura de familias: tambien ADMIN (el dashboard las necesita).
  @Roles(Role.ADMIN)
  @Get('families')
  async listFamilies() {
    return { data: await this.catalog.listFamilies() };
  }

  @Roles(Role.SUPPORT)
  @Post('families')
  createFamily(@Body() body: CreateInvestmentFamilyDto) {
    return this.catalog.createFamily(body);
  }

  @Roles(Role.SUPPORT)
  @Patch('families/:id')
  updateFamily(
    @Param('id', new ParseEntityIdPipe()) id: string,
    @Body() body: UpdateInvestmentFamilyDto,
  ) {
    return this.catalog.updateFamily(id, body);
  }

  @Roles(Role.SUPPORT)
  @Get('templates')
  async listTemplates() {
    return { data: await this.catalog.listTemplates() };
  }

  @Roles(Role.SUPPORT)
  @Post('templates')
  createTemplate(@Body() body: CreateAcquisitionTemplateDto) {
    return this.catalog.createTemplate(body);
  }

  @Roles(Role.SUPPORT)
  @Patch('templates/:id')
  updateTemplate(
    @Param('id', new ParseEntityIdPipe()) id: string,
    @Body() body: UpdateAcquisitionTemplateDto,
  ) {
    return this.catalog.updateTemplate(id, body);
  }

  @Roles(Role.SUPPORT)
  @Delete('templates/:id')
  deleteTemplate(@Param('id', new ParseEntityIdPipe()) id: string) {
    return this.catalog.deleteTemplate(id);
  }

  // ---- Inversion diaria y objetivo €/mensaje ---------------------------------

  /** Valores vigentes en `date` (por defecto hoy) para precargar el formulario. */
  @Roles(Role.ADMIN)
  @Get('spend')
  getSpend(@Query() query: SpendFormQueryDto) {
    return this.spend.getForm(query.date);
  }

  /** Guarda desde `date` solo los importes/objetivos que cambian. */
  @Roles(Role.ADMIN)
  @Put('spend')
  saveSpend(@Req() req: { user: { userId: string } }, @Body() body: SaveSpendFormDto) {
    return this.spend.saveForm(body.date, body.items, req.user.userId);
  }

  // ---- Ajustes (etiqueta "Presupuesto enviado") ------------------------------

  @Roles(Role.ADMIN)
  @Get('settings')
  getSettings() {
    return this.spend.getSettings();
  }

  @Roles(Role.SUPPORT)
  @Patch('settings')
  updateSettings(@Req() req: { user: { userId: string } }, @Body() body: UpdateAcquisitionSettingsDto) {
    return this.spend.updateSettings(body, req.user.userId);
  }

  // ---- Reportes --------------------------------------------------------------

  /** granularity=week (martes-lunes, por defecto) o day (dias de envio). */
  @Roles(Role.ADMIN, Role.MARKETING)
  @Get('report')
  report(@Query() query: AcquisitionReportQueryDto) {
    return this.reports.getReport(query);
  }

  @Roles(Role.ADMIN, Role.MARKETING)
  @Get('report/conversion-lag')
  conversionLag(@Query() query: AcquisitionReportQueryDto) {
    return this.reports.getConversionLag(query);
  }

  /** 21/dic/2026: reparto de leads de n8n por comercial y segmento. */
  @Roles(Role.ADMIN, Role.MARKETING)
  @Get('distribution')
  getDistribution(@Query() query: DistributionQueryDto) {
    return this.distribution.getDistribution(query.from, query.to);
  }

  /**
   * 21/dic/2026: control repartidos = contactados + fallidos por dia. Solo
   * SUPPORT (es una herramienta de soporte, no se ve en el panel de ADMIN).
   */
  @Roles(Role.SUPPORT)
  @Get('distribution/control')
  getDistributionControl(@Query() query: DistributionQueryDto) {
    return this.distribution.getControl(query.from, query.to);
  }

  // ---- ADR-009: integracion con Meta Ads (catalogo, ajustes, sync) -----------
  // Mismo criterio de roles que el resto del catalogo: solo SUPPORT gestiona
  // el catalogo y las credenciales; ADMIN solo lee (igual que families).

  // Pedido del usuario, 07/dic/2026: ?onlyActiveInMeta=true oculta las
  // campañas que el ultimo sync marco como no-ACTIVE en Meta y ordena el
  // resto de mejor a peor por precio del mensaje (coste por lead).
  @Roles(Role.ADMIN)
  @Get('meta/campaigns')
  async listMetaCampaigns(@Query('onlyActiveInMeta') onlyActiveInMeta?: string) {
    return { data: await this.metaCatalog.listMappings({ onlyActiveInMeta: onlyActiveInMeta === 'true' }) };
  }

  /**
   * 15/dic/2026: campañas de la cuenta de Meta (nombre, estado y familia a la
   * que estan asociadas) para asociarlas desde Configuracion sin teclear IDs.
   */
  @Roles(Role.SUPPORT)
  @Get('meta/account-campaigns')
  listMetaAccountCampaigns() {
    return this.metaSync.listAccountCampaigns();
  }

  @Roles(Role.SUPPORT)
  @Post('meta/campaigns')
  createMetaCampaign(@Body() body: CreateMetaCampaignMappingDto) {
    return this.metaCatalog.createMapping(body);
  }

  @Roles(Role.SUPPORT)
  @Patch('meta/campaigns/:id')
  updateMetaCampaign(
    @Param('id', new ParseEntityIdPipe()) id: string,
    @Body() body: UpdateMetaCampaignMappingDto,
  ) {
    return this.metaCatalog.updateMapping(id, body);
  }

  @Roles(Role.SUPPORT)
  @Delete('meta/campaigns/:id')
  deleteMetaCampaign(@Param('id', new ParseEntityIdPipe()) id: string) {
    return this.metaCatalog.deleteMapping(id);
  }

  // GET = ADMIN, igual que el resto de los GET de este controlador
  // (families/spend/settings/report); solo las mutaciones piden SUPPORT.
  @Roles(Role.ADMIN)
  @Get('meta/settings')
  getMetaSettings() {
    return this.metaSettings.getSettings();
  }

  @Roles(Role.SUPPORT)
  @Patch('meta/settings')
  updateMetaSettings(
    @Req() req: { user: { userId: string } },
    @Body() body: UpdateMetaAdsSettingsDto,
  ) {
    return this.metaSettings.updateSettings(body, req.user.userId);
  }

  /**
   * 15/dic/2026: la SPA lo llama al abrir Campañas / ROI. Sincroniza con Meta
   * solo si la ultima sincronizacion tiene mas de 10 minutos.
   */
  @Roles(Role.ADMIN, Role.MARKETING)
  @Post('meta/refresh')
  refreshMeta(@Query('force') force?: string) {
    // ?force=true: boton "Sincronizar" del panel (16/dic/2026).
    return this.metaSync.refreshIfStale({ force: force === 'true' });
  }

  /** Disparo manual ("Sincronizar ahora"), ademas del cron diario. */
  @Roles(Role.SUPPORT)
  @Post('meta/sync')
  triggerMetaSync() {
    return this.metaSync.runNow();
  }
}
