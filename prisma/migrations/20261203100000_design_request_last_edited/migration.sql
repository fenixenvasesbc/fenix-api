-- Pedido explicito del usuario, 03/dic/2026: el indicador de "comentario
-- nuevo" de la tarjeta (ver DesignRequestCommentView /
-- DesignBoardService.loadHasNewCommentsMap) tambien debe encenderse
-- cuando se edita la informacion de la solicitud, no solo al comentar.
-- Campos dedicados en vez de reusar `updatedAt`: ese se toca con
-- cualquier escritura (mover de columna, pausar, aprobar, archivar...),
-- lo que marcaria la tarjeta de mas. Solo DesignBoardService.updateRequest()
-- escribe estos dos campos.

ALTER TABLE "DesignRequest" ADD COLUMN "lastEditedAt" TIMESTAMP(3);
ALTER TABLE "DesignRequest" ADD COLUMN "lastEditedByUserId" TEXT;
