import { Test, TestingModule } from '@nestjs/testing';
import { AppNotificationType, Role } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { NotificationsService } from '../notifications.service';
import { DesignRequestNotificationsListener } from './design-request-notifications.listener';
import {
  DesignRequestApprovedEvent,
  DesignRequestCommentedEvent,
  DesignRequestInReviewEvent,
  DesignRequestReadyEvent,
  DesignRequestSentToModificationEvent,
  DesignRequestUpdatedEvent,
} from '../../design-board/events/design-board.events';

// Este listener es el único sitio que decide quién recibe cada alerta del
// tablero de bocetos (DesignBoardService solo emite eventos). Estas pruebas
// cubren lo que antes se comprobaba en design-board.service.spec.ts cuando
// el servicio creaba las notificaciones directamente.
describe('DesignRequestNotificationsListener', () => {
  let listener: DesignRequestNotificationsListener;
  let notifications: { createNotification: jest.Mock };
  let prisma: { user: { findMany: jest.Mock } };

  const OCCURRED_AT = new Date('2026-12-01T10:00:00.000Z');
  const TS = OCCURRED_AT.getTime();

  type CreatedNotification = { dedupeKey: string; recipientUserId: string };
  const createdNotifications = () =>
    notifications.createNotification.mock.calls as Array<[CreatedNotification]>;

  beforeEach(async () => {
    notifications = { createNotification: jest.fn().mockResolvedValue({}) };
    prisma = { user: { findMany: jest.fn().mockResolvedValue([]) } };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DesignRequestNotificationsListener,
        { provide: NotificationsService, useValue: notifications },
        { provide: PrismaService, useValue: prisma },
      ],
    }).compile();

    listener = module.get(DesignRequestNotificationsListener);
  });

  describe('onReady (boceto terminado)', () => {
    it('notifies the SALES who created the request, deduped per request and occurrence', async () => {
      await listener.onReady(
        new DesignRequestReadyEvent(
          'req-1',
          'account-1',
          'lead-1',
          'sales-1',
          OCCURRED_AT,
        ),
      );

      expect(notifications.createNotification).toHaveBeenCalledTimes(1);
      expect(notifications.createNotification).toHaveBeenCalledWith({
        accountId: 'account-1',
        leadId: 'lead-1',
        recipientUserId: 'sales-1',
        type: AppNotificationType.DESIGN_REQUEST_READY,
        dedupeKey: `design_request_ready:req-1:${TS}`,
        title: 'Boceto terminado',
        message: expect.any(String) as string,
        metadata: { designRequestId: 'req-1' },
      });
    });

    it('uses a different dedupeKey when the same request reaches "Terminado" again later', async () => {
      const later = new Date(OCCURRED_AT.getTime() + 60_000);

      await listener.onReady(
        new DesignRequestReadyEvent(
          'req-1',
          'account-1',
          'lead-1',
          'sales-1',
          OCCURRED_AT,
        ),
      );
      await listener.onReady(
        new DesignRequestReadyEvent(
          'req-1',
          'account-1',
          'lead-1',
          'sales-1',
          later,
        ),
      );

      const [first, second] = createdNotifications().map(
        ([input]) => input.dedupeKey,
      );
      expect(first).not.toEqual(second);
    });

    it('does not throw when creating the notification fails (fire-and-forget)', async () => {
      notifications.createNotification.mockRejectedValue(new Error('db down'));

      await expect(
        listener.onReady(
          new DesignRequestReadyEvent(
            'req-1',
            'account-1',
            'lead-1',
            'sales-1',
            OCCURRED_AT,
          ),
        ),
      ).resolves.toBeUndefined();
    });
  });

  describe('onCommented ("a la otra parte")', () => {
    const commented = (authorRole: Role, assignedUserId: string | null) =>
      new DesignRequestCommentedEvent(
        'req-1',
        'c-3',
        'account-1',
        'lead-1',
        'author-1',
        authorRole,
        'sales-1',
        assignedUserId,
      );

    it.each([Role.DESIGNER, Role.DESIGNER_MANAGER])(
      'notifies the SALES who created the request when %s comments',
      async (role) => {
        await listener.onCommented(commented(role, 'designer-1'));

        expect(notifications.createNotification).toHaveBeenCalledWith(
          expect.objectContaining({
            accountId: 'account-1',
            leadId: 'lead-1',
            recipientUserId: 'sales-1',
            type: AppNotificationType.DESIGN_REQUEST_COMMENTED,
            dedupeKey: 'design_request_commented:c-3',
            metadata: { designRequestId: 'req-1' },
          }),
        );
      },
    );

    it.each([Role.SALES, Role.ADMIN])(
      'notifies the assigned designer when %s comments',
      async (role) => {
        await listener.onCommented(commented(role, 'designer-1'));

        expect(notifications.createNotification).toHaveBeenCalledWith(
          expect.objectContaining({
            recipientUserId: 'designer-1',
            type: AppNotificationType.DESIGN_REQUEST_COMMENTED,
            dedupeKey: 'design_request_commented:c-3',
          }),
        );
      },
    );

    it('skips the notification when the sales side comments and nobody is assigned yet', async () => {
      await listener.onCommented(commented(Role.SALES, null));

      expect(notifications.createNotification).not.toHaveBeenCalled();
    });
  });

  describe('onSentToModification', () => {
    it('notifies the assigned designer, deduped per request and occurrence', async () => {
      await listener.onSentToModification(
        new DesignRequestSentToModificationEvent(
          'req-1',
          'account-1',
          'lead-1',
          'designer-1',
          OCCURRED_AT,
        ),
      );

      expect(notifications.createNotification).toHaveBeenCalledWith(
        expect.objectContaining({
          accountId: 'account-1',
          leadId: 'lead-1',
          recipientUserId: 'designer-1',
          type: AppNotificationType.DESIGN_REQUEST_SENT_TO_MODIFICATION,
          dedupeKey: `design_request_sent_to_modification:req-1:${TS}`,
          metadata: { designRequestId: 'req-1' },
        }),
      );
    });

    it('skips the notification when nobody is assigned', async () => {
      await listener.onSentToModification(
        new DesignRequestSentToModificationEvent(
          'req-1',
          'account-1',
          'lead-1',
          null,
          OCCURRED_AT,
        ),
      );

      expect(notifications.createNotification).not.toHaveBeenCalled();
    });
  });

  describe('onApproved', () => {
    it('notifies the assigned designer and every active DESIGNER_MANAGER, one dedupeKey each', async () => {
      prisma.user.findMany.mockResolvedValue([
        { id: 'manager-1' },
        { id: 'manager-2' },
      ]);

      await listener.onApproved(
        new DesignRequestApprovedEvent(
          'req-1',
          'account-1',
          'lead-1',
          'designer-1',
          OCCURRED_AT,
        ),
      );

      expect(prisma.user.findMany).toHaveBeenCalledWith({
        where: { role: Role.DESIGNER_MANAGER, isActive: true },
        select: { id: true },
      });
      const recipients = createdNotifications()
        .map(([input]) => input.recipientUserId)
        .sort();
      expect(recipients).toEqual(['designer-1', 'manager-1', 'manager-2']);
      expect(notifications.createNotification).toHaveBeenCalledWith(
        expect.objectContaining({
          recipientUserId: 'manager-1',
          type: AppNotificationType.DESIGN_REQUEST_APPROVED,
          dedupeKey: `design_request_approved:req-1:${OCCURRED_AT.getTime()}:manager-1`,
        }),
      );
    });

    it('avisa de nuevo cuando la solicitud se vuelve a aprobar tras devolverla', async () => {
      prisma.user.findMany.mockResolvedValue([{ id: 'manager-1' }]);
      const approve = (at: Date) =>
        listener.onApproved(
          new DesignRequestApprovedEvent('req-1', 'account-1', 'lead-1', null, at),
        );

      await approve(OCCURRED_AT);
      await approve(new Date(OCCURRED_AT.getTime() + 60_000));

      const keys = createdNotifications().map(([input]) => input.dedupeKey);
      expect(keys).toHaveLength(2);
      expect(new Set(keys).size).toBe(2);
    });

    it('does not notify the same user twice when the assigned designer is also a manager', async () => {
      prisma.user.findMany.mockResolvedValue([{ id: 'designer-1' }]);

      await listener.onApproved(
        new DesignRequestApprovedEvent(
          'req-1',
          'account-1',
          'lead-1',
          'designer-1',
          OCCURRED_AT,
        ),
      );

      expect(notifications.createNotification).toHaveBeenCalledTimes(1);
    });

    it('still notifies the assigned designer when listing managers fails', async () => {
      prisma.user.findMany.mockRejectedValue(new Error('db down'));

      await listener.onApproved(
        new DesignRequestApprovedEvent(
          'req-1',
          'account-1',
          'lead-1',
          'designer-1',
          OCCURRED_AT,
        ),
      );

      expect(notifications.createNotification).toHaveBeenCalledTimes(1);
      expect(notifications.createNotification).toHaveBeenCalledWith(
        expect.objectContaining({ recipientUserId: 'designer-1' }),
      );
    });
  });

  describe('onInReview', () => {
    it('notifies every active DESIGNER_MANAGER with a per-manager, per-occurrence dedupeKey', async () => {
      prisma.user.findMany.mockResolvedValue([
        { id: 'manager-1' },
        { id: 'manager-2' },
      ]);

      await listener.onInReview(
        new DesignRequestInReviewEvent(
          'req-1',
          'account-1',
          'lead-1',
          OCCURRED_AT,
        ),
      );

      expect(notifications.createNotification).toHaveBeenCalledTimes(2);
      expect(notifications.createNotification).toHaveBeenCalledWith(
        expect.objectContaining({
          recipientUserId: 'manager-2',
          type: AppNotificationType.DESIGN_REQUEST_IN_REVIEW,
          dedupeKey: `design_request_in_review:req-1:${TS}:manager-2`,
        }),
      );
    });

    it('creates nothing and does not throw when listing managers fails', async () => {
      prisma.user.findMany.mockRejectedValue(new Error('db down'));

      await expect(
        listener.onInReview(
          new DesignRequestInReviewEvent(
            'req-1',
            'account-1',
            'lead-1',
            OCCURRED_AT,
          ),
        ),
      ).resolves.toBeUndefined();
      expect(notifications.createNotification).not.toHaveBeenCalled();
    });
  });

  describe('onUpdated', () => {
    it('notifies the assigned designer listing the edited fields in Spanish', async () => {
      await listener.onUpdated(
        new DesignRequestUpdatedEvent(
          'req-1',
          'account-1',
          'lead-1',
          'designer-1',
          ['title', 'categories'],
          OCCURRED_AT,
        ),
      );

      expect(notifications.createNotification).toHaveBeenCalledWith(
        expect.objectContaining({
          recipientUserId: 'designer-1',
          type: AppNotificationType.DESIGN_REQUEST_UPDATED,
          dedupeKey: `design_request_updated:req-1:${TS}`,
          message: 'Se editó: título, categorías.',
        }),
      );
    });

    it('skips the notification when nobody is assigned', async () => {
      await listener.onUpdated(
        new DesignRequestUpdatedEvent(
          'req-1',
          'account-1',
          'lead-1',
          null,
          ['title'],
          OCCURRED_AT,
        ),
      );

      expect(notifications.createNotification).not.toHaveBeenCalled();
    });
  });
});
