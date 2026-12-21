import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AddDesignRequestCommentDto } from './create-design-request.dto';

// 21/dic/2026: la SPA deja elegir hasta 20 adjuntos por comentario y la API
// solo aceptaba 10 (caso ProHair): el limite pasa a 20.
const uploaded = (i: number) => ({
  kind: 'UPLOADED',
  mediaUrl: `https://cdn.example.com/archivo-${i}.png`,
  mimeType: 'image/png',
  fileName: `archivo-${i}.png`,
});

async function errorsFor(count: number) {
  const dto = plainToInstance(AddDesignRequestCommentDto, {
    attachments: Array.from({ length: count }, (_, i) => uploaded(i)),
  });
  return validate(dto);
}

describe('AddDesignRequestCommentDto.attachments', () => {
  it('acepta 14 adjuntos (el caso que antes se rechazaba)', async () => {
    expect(await errorsFor(14)).toHaveLength(0);
  });

  it('acepta justo 20 adjuntos', async () => {
    expect(await errorsFor(20)).toHaveLength(0);
  });

  it('rechaza 21 adjuntos', async () => {
    const errors = await errorsFor(21);
    expect(errors).toHaveLength(1);
    expect(errors[0].property).toBe('attachments');
    expect(errors[0].constraints).toHaveProperty('arrayMaxSize');
  });

  it('sigue aceptando un comentario sin adjuntos', async () => {
    const dto = plainToInstance(AddDesignRequestCommentDto, { body: 'Hola' });
    expect(await validate(dto)).toHaveLength(0);
  });
});
