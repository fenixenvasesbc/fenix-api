import {
  Controller,
  INestApplication,
  Post,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import {
  decodeUploadedFileName,
  Utf8FileInterceptor,
} from './uploaded-file-name';

// Cómo llega hoy un nombre UTF-8 tras pasar por multer (leído como Latin-1).
const asMulterReadsIt = (name: string) =>
  Buffer.from(name, 'utf8').toString('latin1');

describe('decodeUploadedFileName', () => {
  it.each([
    'Tarjeta navideña para colorear.png',
    'Outra Fariña Vaso 8 Onzas V1 CR DRK.pdf',
    'ESPAÑA logo.ai',
    'Etiqueta premium de jamón español.png',
    'Cliché Melchor Bolsas.pdf',
    'Marco botánico tropical.png',
    'Pingüino ü Ü.eps',
  ])('recupera "%s" desde el nombre mal decodificado', (original) => {
    const garbled = asMulterReadsIt(original);
    expect(garbled).not.toBe(original);
    expect(decodeUploadedFileName(garbled)).toBe(original);
  });

  it('deja igual un nombre ASCII', () => {
    expect(decodeUploadedFileName('logo-final_v2 (1).png')).toBe(
      'logo-final_v2 (1).png',
    );
  });

  it('no toca un nombre que ya llegó bien con caracteres Latin-1', () => {
    // "jamón" bien decodificado: al reinterpretarlo no es UTF-8 válido.
    expect(decodeUploadedFileName('jamón ñandú.pdf')).toBe('jamón ñandú.pdf');
  });

  it('no toca un nombre con caracteres fuera de Latin-1 (ya decodificado)', () => {
    expect(decodeUploadedFileName('diseño 🎨 €.png')).toBe('diseño 🎨 €.png');
  });

  it('devuelve vacío tal cual', () => {
    expect(decodeUploadedFileName('')).toBe('');
  });
});

@Controller('test-upload')
class UploadProbeController {
  @Post('utf8')
  @UseInterceptors(Utf8FileInterceptor('file'))
  utf8(@UploadedFile() file: Express.Multer.File) {
    return { originalname: file.originalname, size: file.size };
  }

  @Post('plain')
  @UseInterceptors(FileInterceptor('file'))
  plain(@UploadedFile() file: Express.Multer.File) {
    return { originalname: file.originalname };
  }
}

describe('Utf8FileInterceptor (multer real, servidor en loopback)', () => {
  let app: INestApplication<App>;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [UploadProbeController],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('el controlador recibe el nombre con Ñ y tildes correcto', async () => {
    const response = await request(app.getHttpServer())
      .post('/test-upload/utf8')
      .attach('file', Buffer.from('contenido'), 'Tarjeta NAVIDEÑA jamón.pdf')
      .expect(201);

    expect(response.body).toEqual({
      originalname: 'Tarjeta NAVIDEÑA jamón.pdf',
      size: 9,
    });
  });

  it('sin el interceptor multer entrega el nombre roto (el bug que se corrige)', async () => {
    const response = await request(app.getHttpServer())
      .post('/test-upload/plain')
      .attach('file', Buffer.from('contenido'), 'Tarjeta NAVIDEÑA jamón.pdf')
      .expect(201);

    expect(response.body).toEqual({
      originalname: 'Tarjeta NAVIDEÃ\u0091A jamÃ³n.pdf',
    });
  });
});
