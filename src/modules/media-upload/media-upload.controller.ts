import {
  Controller,
  ForbiddenException,
  Post,
  Query,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { Utf8FileInterceptor } from 'src/common/uploads/uploaded-file-name';
import { Role } from '@prisma/client';
import { memoryStorage } from 'multer';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { MediaUploadService } from './media-upload.service';
import { Roles } from '../auth/decorators/roles.decorator';

// Limite de WhatsApp/YCloud: no es nuestro, lo define la API de YCloud
// (por tipo de media, tipicamente bastante menor a esto); 100MB es un
// techo de seguridad del lado Fenix, no una cifra de negocio.
const YCLOUD_MEDIA_MAX_FILE_BYTES = 100 * 1024 * 1024;

// Adjuntos internos del tablero de bocetos (PSD/AI/PDF/video de disenio,
// no dependen de YCloud -- ver MediaUploadService.uploadInternal). Subido
// de 100MB a 300MB a pedido explicito del usuario (02/dic/2026): cubre
// con margen los formatos de entrega de disenio reales (PSD/AI nativos,
// PDFs de alta resolucion, mockups en video corto) sin acercarse a un
// uso de RAM peligroso por subida, dado que Multer usa memoryStorage()
// (el archivo completo se buffer-iza en RAM del proceso Node antes de
// escribirse a disco -- ver MessageMediaService.storeUploadedMedia). Si
// en el futuro se necesita ir por encima de esto de forma habitual,
// conviene migrar a diskStorage()/streaming en vez de seguir subiendo
// este numero, para no arriesgar memoria del proceso con varias subidas
// grandes en paralelo. La retencion/limpieza de estos archivos (ver
// MessageMediaService.cleanupExpiredLocalMedia, fix 28/oct/2026) ya
// protege los adjuntos en uso por un DesignRequestAttachment -- no se
// borran por expirar, asi que ampliar este limite no agrega riesgo de
// perdida de archivos de disenio ya adjuntados.
const DESIGN_BOARD_MEDIA_MAX_FILE_BYTES = 300 * 1024 * 1024;

type AuthUser = {
  userId: string;
  role: Role;
  accountId?: string | null;
};

@Controller('media')
@UseGuards(JwtAuthGuard, RolesGuard)
export class MediaUploadController {
  constructor(private readonly mediaUploadService: MediaUploadService) {}

  @Roles(Role.ADMIN, Role.SALES, Role.DESIGNER, Role.DESIGNER_MANAGER)
  @Post('upload')
  @UseInterceptors(
    Utf8FileInterceptor('file', {
      storage: memoryStorage(),
      limits: {
        fileSize: YCLOUD_MEDIA_MAX_FILE_BYTES,
      },
    }),
  )
  async upload(
    @UploadedFile() file: Express.Multer.File,
    @Query('accountId') accountIdFromQuery: string | undefined,
    @Req() req: { user: AuthUser },
  ) {
    const accountId = this.resolveAccountId(req.user, accountIdFromQuery);

    return this.mediaUploadService.uploadToYcloud({
      accountId,
      file,
    });
  }

  // Adjuntos internos (hoy: tablero de bocetos) que no deben depender de
  // YCloud -- ver el comentario largo en MediaUploadService.uploadInternal.
  // Mismos roles/resolucion de accountId que /media/upload.
  @Roles(Role.ADMIN, Role.SALES, Role.DESIGNER, Role.DESIGNER_MANAGER)
  @Post('upload-internal')
  @UseInterceptors(
    Utf8FileInterceptor('file', {
      storage: memoryStorage(),
      limits: {
        fileSize: DESIGN_BOARD_MEDIA_MAX_FILE_BYTES,
      },
    }),
  )
  async uploadInternal(
    @UploadedFile() file: Express.Multer.File,
    @Query('accountId') accountIdFromQuery: string | undefined,
    @Req() req: { user: AuthUser },
  ) {
    const accountId = this.resolveAccountId(req.user, accountIdFromQuery);

    return this.mediaUploadService.uploadInternal({
      accountId,
      file,
    });
  }

  private resolveAccountId(user: AuthUser, accountIdFromQuery?: string): string {
    // Pedido explicito del usuario, 28/oct/2026: SALES_MANAGER puede subir
    // adjuntos (ej. al chatear) para CUALQUIER comercial de la
    // organizacion, cuando la UI le pasa un accountId explicito -- antes
    // esta rama ignoraba por completo accountIdFromQuery para SALES/
    // SALES_MANAGER y siempre usaba user.accountId, lo que habria subido
    // el adjunto a la cuenta equivocada al chatear como otra comercial.
    // Si no manda accountId, cae a su propia cuenta (SALES se queda
    // exactamente igual que antes).
    if (user.role === Role.SALES_MANAGER) {
      if (accountIdFromQuery) {
        return accountIdFromQuery;
      }

      if (user.accountId) {
        return user.accountId;
      }

      throw new ForbiddenException('User has no accountId');
    }

    if (user.role === Role.SALES) {
      if (!user.accountId) {
        throw new ForbiddenException('User has no accountId');
      }

      return user.accountId;
    }

    // SUPPORT ve todo lo que ve ADMIN (herencia de roles en el backend).
    // DESIGNER/DESIGNER_MANAGER no tienen accountId propio (no son cuentas
    // comerciales): suben adjuntos para una DesignRequest puntual, y el
    // frontend manda el accountId de esa solicitud (ver
    // DesignRequestAttachmentPicker), igual que hace ADMIN.
    if (
      user.role === Role.ADMIN ||
      user.role === Role.SUPPORT ||
      user.role === Role.DESIGNER ||
      user.role === Role.DESIGNER_MANAGER
    ) {
      if (!accountIdFromQuery) {
        throw new ForbiddenException(
          'Upload requires accountId context for now',
        );
      }

      return accountIdFromQuery;
    }

    throw new ForbiddenException('Invalid role');
  }
}
