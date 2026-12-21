import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Role } from '@prisma/client';
import { RolesGuard } from '../auth/guards/roles.guard';
import { AcquisitionController } from './acquisition.controller';

// 15/dic/2026: el rol MARKETING solo lee los reportes de Campañas / ROI.
// Se prueba con el guard real y los metadatos @Roles reales del controller.
describe('AcquisitionController: permisos del rol MARKETING', () => {
  const guard = new RolesGuard(new Reflector());

  function canActivate(method: keyof AcquisitionController, role: Role): boolean {
    const ctx = {
      getHandler: () => AcquisitionController.prototype[method],
      getClass: () => AcquisitionController,
      switchToHttp: () => ({ getRequest: () => ({ user: { userId: 'u-1', role } }) }),
    } as unknown as ExecutionContext;
    return guard.canActivate(ctx);
  }

  it.each(['report', 'conversionLag'] as const)('MARKETING puede leer %s', (method) => {
    expect(canActivate(method, Role.MARKETING)).toBe(true);
  });

  it.each(['report', 'conversionLag'] as const)('ADMIN y SUPPORT siguen pudiendo leer %s', (method) => {
    expect(canActivate(method, Role.ADMIN)).toBe(true);
    expect(canActivate(method, Role.SUPPORT)).toBe(true);
  });

  it.each(['getSpend', 'saveSpend', 'getSettings', 'createFamily', 'triggerMetaSync'] as const)(
    'MARKETING no puede usar %s',
    (method) => {
      if (typeof AcquisitionController.prototype[method] !== 'function') {
        throw new Error(`El metodo ${method} no existe en AcquisitionController`);
      }
      expect(() => canActivate(method, Role.MARKETING)).toThrow(ForbiddenException);
    },
  );

  // 15/dic/2026: sincronizacion con Meta al entrar en el panel.
  it('MARKETING y ADMIN pueden pedir la sincronizacion al entrar (refreshMeta); SALES no', () => {
    expect(canActivate('refreshMeta', Role.MARKETING)).toBe(true);
    expect(canActivate('refreshMeta', Role.ADMIN)).toBe(true);
    expect(canActivate('refreshMeta', Role.SUPPORT)).toBe(true);
    expect(() => canActivate('refreshMeta', Role.SALES)).toThrow(ForbiddenException);
  });

  it('solo SUPPORT lista las campañas de la cuenta de Meta para asociarlas', () => {
    expect(canActivate('listMetaAccountCampaigns', Role.SUPPORT)).toBe(true);
    expect(() => canActivate('listMetaAccountCampaigns', Role.ADMIN)).toThrow(ForbiddenException);
    expect(() => canActivate('listMetaAccountCampaigns', Role.MARKETING)).toThrow(ForbiddenException);
  });

  // 21/dic/2026: reparto de leads (panel) y control (solo soporte)
  it('el reparto lo leen ADMIN, SUPPORT y MARKETING; SALES no', () => {
    expect(canActivate('getDistribution', Role.ADMIN)).toBe(true);
    expect(canActivate('getDistribution', Role.SUPPORT)).toBe(true);
    expect(canActivate('getDistribution', Role.MARKETING)).toBe(true);
    expect(() => canActivate('getDistribution', Role.SALES)).toThrow(ForbiddenException);
  });

  it('el control del reparto es solo para SUPPORT', () => {
    expect(canActivate('getDistributionControl', Role.SUPPORT)).toBe(true);
    expect(() => canActivate('getDistributionControl', Role.ADMIN)).toThrow(ForbiddenException);
    expect(() => canActivate('getDistributionControl', Role.MARKETING)).toThrow(ForbiddenException);
  });

  it('SALES sigue sin poder leer el reporte', () => {
    expect(() => canActivate('report', Role.SALES)).toThrow(ForbiddenException);
  });
});
