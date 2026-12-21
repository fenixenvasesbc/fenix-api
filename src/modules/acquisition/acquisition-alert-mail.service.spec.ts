jest.mock('nodemailer', () => ({
  __esModule: true,
  default: { createTransport: jest.fn() },
}));

import nodemailer from 'nodemailer';
import { AcquisitionAlertMailService, buildControlAlert } from './acquisition-alert-mail.service';
import type { ControlDay } from './lead-distribution.service';

// 21/dic/2026: correo a soporte cuando el control del reparto no cuadra.
describe('AcquisitionAlertMailService', () => {
  const sendMail = jest.fn();
  const env: Record<string, string | undefined> = {};
  const config = { get: jest.fn((key: string) => env[key]) };
  let service: AcquisitionAlertMailService;

  const mismatch: ControlDay = {
    date: '2026-12-21',
    status: 'MISMATCH',
    distributed: 10,
    unassigned: 0,
    contacted: 7,
    failed: 1,
    difference: 2,
    runs: 2,
    byCountry: [
      { country: 'ES', distributed: 8, contacted: 6, failed: 0 },
      { country: 'FR', distributed: 2, contacted: 1, failed: 1 },
    ],
  };

  beforeEach(() => {
    jest.clearAllMocks();
    for (const k of Object.keys(env)) delete env[k];
    Object.assign(env, { SMTP_HOST: 'smtp.test', SMTP_USER: 'user', SMTP_PASS: 'pass', SMTP_FROM: 'Fenix <x@test>' });
    (nodemailer.createTransport as jest.Mock).mockReturnValue({ sendMail });
    service = new AcquisitionAlertMailService(config as any);
  });

  it('sin ACQUISITION_ALERT_EMAILS no envia nada (solo log)', async () => {
    expect(await service.sendDistributionControlAlert(mismatch)).toBe(false);
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('envia a cada destinatario configurado', async () => {
    env.ACQUISITION_ALERT_EMAILS = ' soporte@test.com , otro@test.com ,';
    expect(await service.sendDistributionControlAlert(mismatch)).toBe(true);
    expect(sendMail).toHaveBeenCalledWith(
      expect.objectContaining({
        from: 'Fenix <x@test>',
        to: ['soporte@test.com', 'otro@test.com'],
        subject: 'Fenix: el reparto del 21/12/2026 no cuadra (diferencia 2)',
      }),
    );
  });

  it('con SMTP incompleto falla (el control lo registra en el log)', async () => {
    env.ACQUISITION_ALERT_EMAILS = 'soporte@test.com';
    delete env.SMTP_PASS;
    await expect(service.sendDistributionControlAlert(mismatch)).rejects.toThrow('SMTP');
  });

  describe('buildControlAlert', () => {
    it('detalla repartidos, contactados, fallidos y la diferencia por pais', () => {
      const { text } = buildControlAlert(mismatch);
      expect(text).toContain('Repartidos: 10');
      expect(text).toContain('Contactados en Fenix: 7');
      expect(text).toContain('Fallidos avisados por n8n: 1');
      expect(text).toContain('Diferencia sin explicar: 2');
      expect(text).toContain('- España: repartidos 8, contactados 6, fallidos 0 (diferencia +2)');
      expect(text).toContain('- Francia: repartidos 2, contactados 1, fallidos 1');
      expect(text).not.toContain('Francia: repartidos 2, contactados 1, fallidos 1 (');
      expect(text).toContain('se recibió 2 veces');
    });

    it('reparto que no llego', () => {
      const { subject, text } = buildControlAlert({
        ...mismatch,
        status: 'MISSING_DISTRIBUTION',
        distributed: null,
        difference: null,
        contacted: 12,
      });
      expect(subject).toBe('Fenix: no llegó el reparto de leads del 21/12/2026');
      expect(text).toContain('n8n contactó 12 leads');
    });
  });
});
