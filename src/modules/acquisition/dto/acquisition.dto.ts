import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { DesignRequestCountry } from '@prisma/client';

const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;

// IDs de familias/plantillas: formato UUID (8-4-4-4-12 hex) sin exigir version
// ni variante RFC 4122. Los IDs sembrados en migraciones se generan con
// md5(...)::uuid, que no cumple esos bits y @IsUUID() los rechazaria.
export const ENTITY_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ENTITY_ID_MESSAGE = '$property must be a valid id';

export class CreateInvestmentFamilyDto {
  @IsString()
  @MinLength(1)
  @MaxLength(80)
  name: string;

  @IsEnum(DesignRequestCountry)
  country: DesignRequestCountry;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  sortOrder?: number;

  /** Codigos de familia del servicio de ventas a clientes nuevos. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ArrayUnique()
  @IsInt({ each: true })
  @Min(1, { each: true })
  salesFamilyCodes?: number[];
}

export class UpdateInvestmentFamilyDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(80)
  name?: string;

  @IsOptional()
  @IsEnum(DesignRequestCountry)
  country?: DesignRequestCountry;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  sortOrder?: number;

  @IsOptional()
  @IsBoolean()
  active?: boolean;

  /** Codigos de familia del servicio de ventas a clientes nuevos. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ArrayUnique()
  @IsInt({ each: true })
  @Min(1, { each: true })
  salesFamilyCodes?: number[];
}

export class CreateAcquisitionTemplateDto {
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  templateName: string;

  @IsOptional()
  @IsString()
  @Matches(ENTITY_ID_PATTERN, { message: ENTITY_ID_MESSAGE })
  familyId?: string;
}

export class UpdateAcquisitionTemplateDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  templateName?: string;

  // null = dejar la plantilla sin familia (pendiente de asignar)
  @IsOptional()
  @IsString()
  @Matches(ENTITY_ID_PATTERN, { message: ENTITY_ID_MESSAGE })
  familyId?: string | null;
}

export class SpendFormItemDto {
  @IsString()
  @Matches(ENTITY_ID_PATTERN, { message: ENTITY_ID_MESSAGE })
  familyId: string;

  // Importe DIARIO desde `date` (0 = deja de invertir). Omitido = sin cambios.
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(100_000_000)
  dailyAmountCents?: number;

  // Objetivo de €/mensaje desde `date`. null = sin objetivo. Omitido = sin cambios.
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(10_000_000)
  targetCentsPerLead?: number | null;
}

export class SaveSpendFormDto {
  @Matches(DATE_KEY)
  date: string;

  @IsArray()
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => SpendFormItemDto)
  items: SpendFormItemDto[];
}

export class SpendFormQueryDto {
  @IsOptional()
  @Matches(DATE_KEY)
  date?: string;
}

export class UpdateAcquisitionSettingsDto {
  // null = sin etiqueta de presupuesto
  @IsOptional()
  @IsString()
  @MaxLength(120)
  quoteLabelCode?: string | null;
}

export class AcquisitionReportQueryDto {
  @IsOptional()
  @Matches(DATE_KEY)
  from?: string;

  @IsOptional()
  @Matches(DATE_KEY)
  to?: string;

  @IsOptional()
  @IsIn(['family', 'country'])
  groupBy?: 'family' | 'country';

  @IsOptional()
  @IsIn(['week', 'day', 'month'])
  granularity?: 'week' | 'day' | 'month';
}

// ---------------------------------------------------------------------------
// ADR-009: catalogo campaña de Meta -> familia, y ajustes de la integracion.
// ---------------------------------------------------------------------------

const META_CAMPAIGN_ID_RE = /^[0-9]{1,30}$/;

export class CreateMetaCampaignMappingDto {
  @IsString()
  @Matches(META_CAMPAIGN_ID_RE, {
    message: 'El ID de campaña de Meta son solo dígitos, tal como aparece en Business Manager',
  })
  metaCampaignId: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  metaCampaignName?: string;

  @IsString()
  @Matches(ENTITY_ID_PATTERN, { message: ENTITY_ID_MESSAGE })
  familyId: string;
}

export class UpdateMetaCampaignMappingDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  metaCampaignName?: string;

  @IsOptional()
  @IsString()
  @Matches(ENTITY_ID_PATTERN, { message: ENTITY_ID_MESSAGE })
  familyId?: string;

  @IsOptional()
  @IsBoolean()
  active?: boolean;
}

export class UpdateMetaAdsSettingsDto {
  @IsOptional()
  @IsString()
  @MaxLength(60)
  adAccountId?: string | null;

  // Token de System User de Meta, en claro SOLO en este DTO de entrada: el
  // servicio lo cifra antes de guardarlo (CredentialCryptoService) y nunca
  // se devuelve en las respuestas, solo un hint (ver MetaAdsSettingsService).
  @IsOptional()
  @IsString()
  @MinLength(10)
  @MaxLength(500)
  accessToken?: string;

  @IsOptional()
  @IsBoolean()
  syncEnabled?: boolean;
}

// ---------------------------------------------------------------------------
// 21/dic/2026: entradas de n8n (X-API-Key). Contrato versionado en
// docs/api/20-flujos-n8n-captacion.md. Solo totales y, en los fallos, el
// telefono para la huella (Fenix no lo guarda en claro).
// ---------------------------------------------------------------------------

export const DISTRIBUTION_SCHEMA_VERSION = 1;

export class DistributionItemDto {
  @IsString()
  @MinLength(1)
  @MaxLength(80)
  salesRep: string;

  /** LANDING, LANDING FRANCIA, LANDING ITALIA, LANDING SUIZA... */
  @IsString()
  @MinLength(1)
  @MaxLength(80)
  segment: string;

  @IsInt()
  @Min(0)
  @Max(100000)
  count: number;
}

export class IngestDistributionDto {
  @IsInt()
  @IsIn([DISTRIBUTION_SCHEMA_VERSION])
  schemaVersion: number;

  /** Dia del reparto (Europe/Madrid), YYYY-MM-DD */
  @Matches(DATE_KEY)
  date: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  executionId?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100000)
  unassigned?: number;

  @IsArray()
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => DistributionItemDto)
  items: DistributionItemDto[];
}

export class IngestSendFailureDto {
  @IsInt()
  @IsIn([DISTRIBUTION_SCHEMA_VERSION])
  schemaVersion: number;

  /** Numero del comercial que intento el envio (from), E.164 */
  @IsString()
  @MinLength(5)
  @MaxLength(30)
  from: string;

  /** Telefono del lead (formateado si se pudo). Solo para la huella. */
  @IsOptional()
  @IsString()
  @MaxLength(40)
  to?: string;

  /** Plantilla que se intento enviar (vacia si la campaña no tiene plantilla) */
  @IsOptional()
  @IsString()
  @MaxLength(255)
  template?: string;

  /** Campaña / Producto de la hoja (p. ej. /landing-combo) */
  @IsOptional()
  @IsString()
  @MaxLength(255)
  campaign?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  errorCode?: string;

  /** ISO; por defecto, el momento de recepcion */
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}T/)
  occurredAt?: string;
}

export class DistributionQueryDto {
  @Matches(DATE_KEY)
  from: string;

  @Matches(DATE_KEY)
  to: string;
}
