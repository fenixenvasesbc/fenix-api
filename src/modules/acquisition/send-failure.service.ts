import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { createHmac, randomUUID } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { madridDateKey, ACQUISITION_TIME_ZONE } from './acquisition-week.util';
import { IngestSendFailureDto } from './dto/acquisition.dto';

export type SendFailureIngestResult = {
  status: 'stored' | 'duplicate';
  resolved: boolean;
};

/**
 * 21/dic/2026: envios de captacion que YCloud rechazo al momento (n8n
 * "Envio Plantillas 2026", rama de error). Cada fallo cuenta en la familia de
 * su plantilla, igual que los mensajes, y se anula si ese mismo dia el
 * reintento al mismo numero sale bien.
 *
 * Del lead solo se guarda una huella HMAC del telefono (clave: N8N_API_KEY).
 * Solo se compara dentro del mismo dia, asi que rotar la clave no rompe nada.
 */
@Injectable()
export class SendFailureService {
  private readonly logger = new Logger(SendFailureService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  async ingest(dto: IngestSendFailureDto, now: Date = new Date()): Promise<SendFailureIngestResult> {
    const occurredAt = dto.occurredAt ? new Date(dto.occurredAt) : now;
    const instant = Number.isNaN(occurredAt.getTime()) ? now : occurredAt;
    const date = madridDateKey(instant);
    const fromPhone = toE164(dto.from) ?? dto.from.trim();
    const template = clean(dto.template);
    const campaign = clean(dto.campaign);
    const phoneHash = this.fingerprint(dto.to);

    const account = await this.prisma.account.findFirst({
      where: { phoneE164: fromPhone },
      select: { id: true },
    });

    // Sin telefono no se puede deduplicar: cada aviso cuenta.
    const dedupeKey = phoneHash
      ? this.hmac(`failure:${date}|${fromPhone}|${phoneHash}|${template ?? ''}|${campaign ?? ''}`)
      : `nophone:${randomUUID()}`;

    try {
      await this.prisma.outboundSendFailure.create({
        data: {
          dedupeKey,
          date: new Date(`${date}T00:00:00Z`),
          occurredAt: instant,
          accountId: account?.id ?? null,
          fromPhone,
          phoneHash,
          templateName: template,
          campaign,
          reason: clean(dto.reason),
          errorCode: clean(dto.errorCode),
        },
      });
    } catch (e: unknown) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        return { status: 'duplicate', resolved: false };
      }
      throw e;
    }

    // Caso raro: el envio correcto llego antes que este aviso de fallo.
    let resolved = false;
    if (account && phoneHash && (await this.wasContactedOn(account.id, phoneHash, date))) {
      await this.prisma.outboundSendFailure.updateMany({
        where: { dedupeKey, resolvedAt: null },
        data: { resolvedAt: now },
      });
      resolved = true;
    }
    return { status: 'stored', resolved };
  }

  /**
   * Llamado al registrar un envio aceptado de n8n: anula los fallos de ese
   * dia al mismo numero desde la misma cuenta. Nunca lanza.
   */
  async resolveForAccepted(input: { accountId: string; phoneE164: string; occurredAt: Date }): Promise<void> {
    try {
      const phoneHash = this.fingerprint(input.phoneE164);
      if (!phoneHash) return;
      const date = madridDateKey(input.occurredAt);
      await this.prisma.outboundSendFailure.updateMany({
        where: {
          accountId: input.accountId,
          phoneHash,
          date: new Date(`${date}T00:00:00Z`),
          resolvedAt: null,
        },
        data: { resolvedAt: new Date() },
      });
    } catch (e: unknown) {
      this.logger.warn(
        `No se pudieron anular los fallos de envio (cuenta=${input.accountId}): ${
          e instanceof Error ? e.message : String(e)
        }`,
      );
    }
  }

  /** Huella del telefono: solo digitos, HMAC-SHA256. null si no hay digitos. */
  fingerprint(phone: string | null | undefined): string | null {
    const digits = (phone ?? '').replace(/\D/g, '');
    if (!digits) return null;
    return this.hmac(`phone:${digits}`);
  }

  private hmac(value: string): string {
    const secret = this.config.get<string>('N8N_API_KEY');
    if (!secret) throw new Error('Falta N8N_API_KEY para calcular la huella del telefono');
    return createHmac('sha256', secret).update(value).digest('hex');
  }

  private async wasContactedOn(accountId: string, phoneHash: string, date: string): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<{ phone: string }[]>(Prisma.sql`
      SELECT DISTINCT l."phoneE164" AS "phone"
      FROM "LeadAcquisitionTouch" t
      JOIN "Lead" l ON l."id" = t."leadId"
      WHERE l."accountId" = ${accountId}
        AND ((t."occurredAt" AT TIME ZONE 'UTC') AT TIME ZONE ${ACQUISITION_TIME_ZONE})::date = ${date}::date
    `);
    return rows.some((r) => this.fingerprint(r.phone) === phoneHash);
  }
}

function clean(value: string | null | undefined): string | null {
  const v = (value ?? '').trim();
  return v ? v : null;
}

function toE164(value: string): string | null {
  const digits = value.replace(/\D/g, '');
  return digits ? `+${digits}` : null;
}
