import { MessageStatus } from '@prisma/client';

// Prefijos de Message.clientRequestId de los reenvios de bocetos. El id del
// adjunto va a continuacion y, en los reintentos, un sufijo ":retry-N".
export const FORWARD_MEDIA_PREFIX = 'design_request_forward:';
export const FORWARD_TEMPLATE_PREFIX = 'design_request_forward_template:';

export type AttachmentForwardDelivery = {
  status: 'SENT' | 'FAILED';
  errorCode: string | null;
  errorMessage: string | null;
};

type ForwardMessage = {
  clientRequestId: string | null;
  status: MessageStatus;
  createdAt: Date;
  rawPayload: unknown;
};

const FAILURE_MESSAGES: Record<string, string> = {
  '131049':
    'WhatsApp limita los mensajes de plantilla que recibe cada cliente. Espera a que el cliente responda y vuelve a reenviarlo.',
  '131053': 'WhatsApp no pudo procesar el archivo. Vuelve a reenviarlo.',
  '131026': 'WhatsApp no puede entregar mensajes a este número.',
  '131047':
    'Han pasado más de 24 horas desde el último mensaje del cliente. Vuelve a reenviarlo.',
};
const DEFAULT_FAILURE_MESSAGE = 'WhatsApp no pudo entregar el archivo.';

export function attachmentIdFromForwardRequestId(
  clientRequestId: string | null,
): string | null {
  if (!clientRequestId) return null;
  const prefix = [FORWARD_TEMPLATE_PREFIX, FORWARD_MEDIA_PREFIX].find((p) =>
    clientRequestId.startsWith(p),
  );
  if (!prefix) return null;
  return clientRequestId.slice(prefix.length).split(':')[0] || null;
}

function extractErrorCode(rawPayload: unknown): string | null {
  const code = (
    rawPayload as { whatsappMessage?: { errorCode?: unknown } } | null
  )?.whatsappMessage?.errorCode;
  return typeof code === 'string' || typeof code === 'number'
    ? String(code)
    : null;
}

// Estado real de entrega de cada adjunto: manda el ultimo intento.
export function buildForwardDeliveryMap(
  messages: ForwardMessage[],
): Map<string, AttachmentForwardDelivery> {
  const latest = new Map<string, ForwardMessage>();
  for (const message of messages) {
    const attachmentId = attachmentIdFromForwardRequestId(
      message.clientRequestId,
    );
    if (!attachmentId) continue;
    const current = latest.get(attachmentId);
    if (!current || message.createdAt > current.createdAt) {
      latest.set(attachmentId, message);
    }
  }

  return new Map(
    Array.from(latest, ([attachmentId, message]) => {
      if (message.status !== MessageStatus.FAILED) {
        return [
          attachmentId,
          { status: 'SENT', errorCode: null, errorMessage: null },
        ] as [string, AttachmentForwardDelivery];
      }
      const errorCode = extractErrorCode(message.rawPayload);
      return [
        attachmentId,
        {
          status: 'FAILED',
          errorCode,
          errorMessage:
            (errorCode && FAILURE_MESSAGES[errorCode]) ||
            DEFAULT_FAILURE_MESSAGE,
        },
      ] as [string, AttachmentForwardDelivery];
    }),
  );
}
