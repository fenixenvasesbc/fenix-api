import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import nodemailer, { Transporter } from 'nodemailer';
import type { ControlDay } from './lead-distribution.service';

const COUNTRY_NAMES: Record<string, string> = {
  ES: 'España',
  FR: 'Francia',
  IT: 'Italia',
  CH: 'Suiza',
  DE: 'Alemania',
  SIN_FAMILIA: 'Sin familia',
};

/**
 * 21/dic/2026: aviso a soporte cuando el control diario del reparto no
 * cuadra. Usa el mismo SMTP que la recuperacion de contraseña. Destinatarios
 * en ACQUISITION_ALERT_EMAILS (separados por comas); si no esta, solo queda
 * en el log.
 */
@Injectable()
export class AcquisitionAlertMailService {
  private readonly logger = new Logger(AcquisitionAlertMailService.name);
  private transporter: Transporter | null = null;

  constructor(private readonly config: ConfigService) {}

  recipients(): string[] {
    return (this.config.get<string>('ACQUISITION_ALERT_EMAILS') ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }

  async sendDistributionControlAlert(day: ControlDay): Promise<boolean> {
    const to = this.recipients();
    if (!to.length) {
      this.logger.warn('ACQUISITION_ALERT_EMAILS no configurado: el aviso del control del reparto solo queda en el log');
      return false;
    }
    const { subject, text } = buildControlAlert(day);
    const from =
      this.config.get<string>('SMTP_FROM') ||
      this.config.get<string>('SMTP_USER') ||
      'Fenix CRM <no-reply@fenixcrm.site>';
    await this.getTransporter().sendMail({ from, to, subject, text });
    return true;
  }

  private getTransporter() {
    if (this.transporter) return this.transporter;
    const host = this.config.get<string>('SMTP_HOST');
    const port = Number(this.config.get<string>('SMTP_PORT') || '587');
    const user = this.config.get<string>('SMTP_USER');
    const pass = this.config.get<string>('SMTP_PASS');
    const secure = this.config.get<string>('SMTP_SECURE') === 'true' || port === 465;
    if (!host || !user || !pass) throw new Error('SMTP configuration is incomplete');
    this.transporter = nodemailer.createTransport({ host, port, secure, auth: { user, pass } });
    return this.transporter;
  }
}

export function buildControlAlert(day: ControlDay): { subject: string; text: string } {
  const [y, m, d] = day.date.split('-');
  const fecha = `${d}/${m}/${y}`;
  if (day.status === 'MISSING_DISTRIBUTION') {
    return {
      subject: `Fenix: no llegó el reparto de leads del ${fecha}`,
      text: [
        `El ${fecha} n8n contactó ${day.contacted} leads, pero Fenix no recibió el reparto de ese día.`,
        '',
        'Revisa la ejecución de "Reparto Leads" en n8n o reenvía los totales del día.',
      ].join('\n'),
    };
  }
  const lines = day.byCountry.map((c) => {
    const diff = c.distributed - c.contacted - c.failed;
    return `- ${COUNTRY_NAMES[c.country] ?? c.country}: repartidos ${c.distributed}, contactados ${c.contacted}, fallidos ${c.failed}${diff ? ` (diferencia ${diff > 0 ? '+' : ''}${diff})` : ''}`;
  });
  return {
    subject: `Fenix: el reparto del ${fecha} no cuadra (diferencia ${day.difference})`,
    text: [
      `Control del reparto del ${fecha}:`,
      '',
      `Repartidos: ${day.distributed}`,
      `Contactados en Fenix: ${day.contacted}`,
      `Fallidos avisados por n8n: ${day.failed}`,
      `Diferencia sin explicar: ${day.difference}`,
      '',
      ...lines,
      '',
      'Una diferencia positiva suele ser un envío que no llegó a Fenix (por ejemplo, "Post Fenix" falló y se cortaron los envíos de una comercial) o un teléfono repetido en el reparto.',
      day.runs > 1 ? `El reparto de ese día se recibió ${day.runs} veces; vale el último.` : '',
    ]
      .filter((l, i, arr) => l !== '' || arr[i - 1] !== '')
      .join('\n'),
  };
}
