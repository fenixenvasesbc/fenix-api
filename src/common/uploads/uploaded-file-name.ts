import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
  Type,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { MulterOptions } from '@nestjs/platform-express/multer/interfaces/multer-options.interface';

/**
 * Corrige el nombre de un archivo subido por multipart.
 *
 * Multer 2.x lee el `filename` de la cabecera Content-Disposition como
 * Latin-1 (busboy usa ese juego de caracteres por defecto y multer no deja
 * cambiarlo). Los navegadores lo envían en UTF-8, así que "Tarjeta
 * navideña.png" llegaba como "Tarjeta navideÃ±a.png".
 *
 * Se reinterpretan los caracteres como bytes y se decodifican como UTF-8.
 * Solo se cambia el nombre cuando el resultado es UTF-8 válido: un nombre
 * ASCII queda igual y uno que ya llegó bien decodificado (UTF-8 inválido al
 * reinterpretarlo) no se toca.
 */
export function decodeUploadedFileName(name: string): string {
  const codes = [...(name ?? '')].map((char) => char.codePointAt(0) ?? 0);
  if (!name || !codes.some((code) => code >= 0x80)) return name;
  // Algún carácter fuera de Latin-1: el nombre ya viene bien decodificado.
  if (codes.some((code) => code > 0xff)) return name;

  const decoded = Buffer.from(name, 'latin1').toString('utf8');
  return decoded.includes('�') ? name : decoded;
}

/**
 * `FileInterceptor` de Nest que además corrige `file.originalname` (ver
 * `decodeUploadedFileName`) antes de que llegue al controlador. Usarlo en
 * lugar de `FileInterceptor` en todos los endpoints de subida.
 */
export function Utf8FileInterceptor(
  fieldName: string,
  localOptions?: MulterOptions,
): Type<NestInterceptor> {
  const Base = FileInterceptor(fieldName, localOptions);

  @Injectable()
  class Utf8FileNameInterceptor extends Base {
    intercept(context: ExecutionContext, next: CallHandler) {
      return super.intercept(context, {
        handle: () => {
          const request = context
            .switchToHttp()
            .getRequest<{ file?: Express.Multer.File }>();
          if (request.file?.originalname) {
            request.file.originalname = decodeUploadedFileName(
              request.file.originalname,
            );
          }
          return next.handle();
        },
      });
    }
  }

  return Utf8FileNameInterceptor;
}
