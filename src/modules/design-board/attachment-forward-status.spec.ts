import { MessageStatus } from '@prisma/client';
import {
  attachmentIdFromForwardRequestId,
  buildForwardDeliveryMap,
} from './attachment-forward-status';

const at = (minute: number) => new Date(Date.UTC(2026, 11, 18, 9, minute));
const failed = (code?: string | number) => ({
  whatsappMessage: { errorCode: code },
});

describe('attachmentIdFromForwardRequestId', () => {
  it.each([
    ['design_request_forward:att-1', 'att-1'],
    ['design_request_forward_template:att-1', 'att-1'],
    ['design_request_forward_template:att-1:retry-2', 'att-1'],
    ['design_request_forward:', null],
    ['otro:att-1', null],
    [null, null],
  ])('%s -> %s', (input, expected) => {
    expect(attachmentIdFromForwardRequestId(input)).toBe(expected);
  });
});

describe('buildForwardDeliveryMap', () => {
  it.each([
    MessageStatus.ACCEPTED,
    MessageStatus.SENT,
    MessageStatus.DELIVERED,
    MessageStatus.READ,
  ])('%s cuenta como enviado', (status) => {
    const map = buildForwardDeliveryMap([
      {
        clientRequestId: 'design_request_forward:att-1',
        status,
        createdAt: at(0),
        rawPayload: null,
      },
    ]);
    expect(map.get('att-1')).toEqual({
      status: 'SENT',
      errorCode: null,
      errorMessage: null,
    });
  });

  it('explica el limite de plantillas de Meta (131049)', () => {
    const map = buildForwardDeliveryMap([
      {
        clientRequestId: 'design_request_forward_template:att-1',
        status: MessageStatus.FAILED,
        createdAt: at(0),
        rawPayload: failed(131049),
      },
    ]);
    expect(map.get('att-1')).toEqual({
      status: 'FAILED',
      errorCode: '131049',
      errorMessage:
        'WhatsApp limita los mensajes de plantilla que recibe cada cliente. Espera a que el cliente responda y vuelve a reenviarlo.',
    });
  });

  it.each([
    ['codigo desconocido', failed('999'), '999'],
    ['sin codigo', failed(), null],
    ['sin payload', null, null],
  ])('%s usa el mensaje generico', (_name, rawPayload, errorCode) => {
    const map = buildForwardDeliveryMap([
      {
        clientRequestId: 'design_request_forward:att-1',
        status: MessageStatus.FAILED,
        createdAt: at(0),
        rawPayload,
      },
    ]);
    expect(map.get('att-1')).toEqual({
      status: 'FAILED',
      errorCode,
      errorMessage: 'WhatsApp no pudo entregar el archivo.',
    });
  });

  it('manda el ultimo intento aunque llegue desordenado, y no mezcla adjuntos', () => {
    const map = buildForwardDeliveryMap([
      {
        clientRequestId: 'design_request_forward:att-1',
        status: MessageStatus.DELIVERED,
        createdAt: at(5),
        rawPayload: null,
      },
      {
        clientRequestId: 'design_request_forward_template:att-1',
        status: MessageStatus.FAILED,
        createdAt: at(1),
        rawPayload: failed('131049'),
      },
      {
        clientRequestId: 'design_request_forward_template:att-2',
        status: MessageStatus.FAILED,
        createdAt: at(9),
        rawPayload: failed('131049'),
      },
      {
        clientRequestId: 'campana:att-3',
        status: MessageStatus.FAILED,
        createdAt: at(9),
        rawPayload: null,
      },
    ]);
    expect(map.get('att-1')?.status).toBe('SENT');
    expect(map.get('att-2')?.status).toBe('FAILED');
    expect(map.size).toBe(2);
  });
});
