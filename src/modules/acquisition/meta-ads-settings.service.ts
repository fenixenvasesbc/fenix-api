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
 */
@Injectable()
export class MetaAdsSettingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CredentialCryptoService,
  ) {}

  async getSettings() {
    const settings = await this.prisma.metaAdsSettings.findUnique({ where: { id: 'default' } });
    return {
      adAccountId: settings?.adAccountId ?? null,
      accessTokenHint: settings?.accessTokenHint ?? null,
      hasAccessToken: Boolean(settings?.accessTokenEncrypted),
      syncEnabled: settings?.syncEnabled ?? false,
      lastSyncedAt: settings?.lastSyncedAt ?? null,
      lastSyncError: settings?.lastSyncError ?? null,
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

  /** Para el servicio de sincronizacion: token en claro y cuenta configurada. */
  async getDecryptedCredentials(): Promise<{ adAccountId: string; accessToken: string } | null> {
    const settings = await this.prisma.metaAdsSettings.findUnique({ where: { id: 'default' } });
    if (!settings?.syncEnabled || !settings.adAccountId || !settings.accessTokenEncrypted) {
      return null;
    }
    return {
      adAccountId: settings.adAccountId,
      accessToken: this.crypto.decrypt(settings.accessTokenEncrypted),
    };
  }

  async recordSyncResult(result: { ok: boolean; error?: string }) {
    await this.prisma.metaAdsSettings.update({
      where: { id: 'default' },
      data: {
        lastSyncedAt: new Date(),
        lastSyncError: result.ok ? null : (result.error ?? 'Error desconocido'),
      },
    });
  }
}
