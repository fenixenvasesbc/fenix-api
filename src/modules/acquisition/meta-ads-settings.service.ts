import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CredentialCryptoService } from '../credentials/credential-crypto.service';

/**
 * ADR-009: ajustes de la integracion con Meta Ads (fila unica id="default").
 *
 * El token de System User NUNCA se guarda ni se devuelve en claro: se cifra
 * con CredentialCryptoService (misma pieza que ya cifra las credenciales de
 * YCloud) y las respuestas solo exponen un hint (ultimos 4 caracteres),
 * igual que AccountProviderCredential.apiKeyHint.
 *
 * 07/dic/2026: a pedido del usuario, se agrega un atajo por variables de
 * entorno (META_ADS_AD_ACCOUNT_ID / META_ADS_ACCESS_TOKEN /
 * META_ADS_SYNC_ENABLED) para no tener que pasar por el endpoint cifrado ni
 * por ninguna UI: basta con poner el token en el .env del servidor y
 * reiniciar. Si ademas hay algo guardado en BD (futura UI de Configuracion),
 * la BD tiene prioridad sobre el .env.
 */
@Injectable()
export class MetaAdsSettingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CredentialCryptoService,
  ) {}

  private readEnvCredentials(): { adAccountId: string; accessToken: string } | null {
    const adAccountId = process.env.META_ADS_AD_ACCOUNT_ID?.trim();
    const accessToken = process.env.META_ADS_ACCESS_TOKEN?.trim();
    if (!adAccountId || !accessToken) return null;
    // Por defecto activado si hay credenciales en el .env; para desactivar
    // sin borrar el token basta con META_ADS_SYNC_ENABLED=false.
    if (process.env.META_ADS_SYNC_ENABLED === 'false') return null;
    return { adAccountId, accessToken };
  }

  async getSettings() {
    const settings = await this.prisma.metaAdsSettings.findUnique({ where: { id: 'default' } });
    const envCredentials = this.readEnvCredentials();
    const hasDbToken = Boolean(settings?.accessTokenEncrypted);

    if (!hasDbToken && envCredentials) {
      return {
        adAccountId: envCredentials.adAccountId,
        accessTokenHint: `...${envCredentials.accessToken.slice(-4)}`,
        hasAccessToken: true,
        syncEnabled: true,
        lastSyncedAt: settings?.lastSyncedAt ?? null,
        lastSyncError: settings?.lastSyncError ?? null,
        source: 'env' as const,
      };
    }

    return {
      adAccountId: settings?.adAccountId ?? null,
      accessTokenHint: settings?.accessTokenHint ?? null,
      hasAccessToken: hasDbToken,
      syncEnabled: settings?.syncEnabled ?? false,
      lastSyncedAt: settings?.lastSyncedAt ?? null,
      lastSyncError: settings?.lastSyncError ?? null,
      source: hasDbToken ? ('db' as const) : ('none' as const),
    };
  }

  async updateSettings(
    input: { adAccountId?: string | null; accessToken?: string; syncEnabled?: boolean },
    userId: string,
  ) {
    const data: {
      adAccountId?: string | null;
      accessTokenEncrypted?: string;
      accessTokenHint?: string;
      syncEnabled?: boolean;
      updatedByUserId: string;
    } = { updatedByUserId: userId };

    if (input.adAccountId !== undefined) data.adAccountId = input.adAccountId;
    if (input.syncEnabled !== undefined) data.syncEnabled = input.syncEnabled;
    if (input.accessToken) {
      data.accessTokenEncrypted = this.crypto.encrypt(input.accessToken);
      data.accessTokenHint = this.crypto.buildHint(input.accessToken);
    }

    await this.prisma.metaAdsSettings.upsert({
      where: { id: 'default' },
      update: data,
      create: { id: 'default', ...data },
    });

    return this.getSettings();
  }

  /**
   * Para el servicio de sincronizacion: token en claro y cuenta configurada.
   * Prioridad: BD (si hay token guardado ahi) y, si no, el .env del
   * servidor (META_ADS_AD_ACCOUNT_ID / META_ADS_ACCESS_TOKEN).
   */
  async getDecryptedCredentials(): Promise<{ adAccountId: string; accessToken: string } | null> {
    const settings = await this.prisma.metaAdsSettings.findUnique({ where: { id: 'default' } });
    if (settings?.syncEnabled && settings.adAccountId && settings.accessTokenEncrypted) {
      return {
        adAccountId: settings.adAccountId,
        accessToken: this.crypto.decrypt(settings.accessTokenEncrypted),
      };
    }
    return this.readEnvCredentials();
  }

  async recordSyncResult(result: { ok: boolean; error?: string }) {
    // Si las credenciales vienen del .env no hay fila "default" obligatoria
    // creada por el usuario; se usa upsert para no romper el cron.
    await this.prisma.metaAdsSettings.upsert({
      where: { id: 'default' },
      update: {
        lastSyncedAt: new Date(),
        lastSyncError: result.ok ? null : (result.error ?? 'Error desconocido'),
      },
      create: {
        id: 'default',
        lastSyncedAt: new Date(),
        lastSyncError: result.ok ? null : (result.error ?? 'Error desconocido'),
      },
    });
  }
}
