-- Correcciones de respuestas del asistente guardadas en Fenix. Antes se
-- creaban como anotaciones en la app de chat de Dify, que el RAG nativo
-- (ADR-005) no consulta, asi que no tenian efecto.

-- AlterEnum
ALTER TYPE "AssistantAuditAction" ADD VALUE 'CORRECTION_CREATE';
ALTER TYPE "AssistantAuditAction" ADD VALUE 'CORRECTION_UPDATE';
ALTER TYPE "AssistantAuditAction" ADD VALUE 'CORRECTION_DELETE';

-- CreateTable
CREATE TABLE "AssistantAnswerCorrection" (
    "id" TEXT NOT NULL,
    "question" TEXT NOT NULL,
    "answer" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "embedding" DOUBLE PRECISION[],
    "embeddingModel" TEXT,
    "sourceFeedbackId" TEXT,
    "createdByUserId" TEXT,
    "updatedByUserId" TEXT,
    "matchCount" INTEGER NOT NULL DEFAULT 0,
    "lastMatchedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AssistantAnswerCorrection_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AssistantAnswerCorrection_sourceFeedbackId_key" ON "AssistantAnswerCorrection"("sourceFeedbackId");

-- CreateIndex
CREATE INDEX "AssistantAnswerCorrection_isActive_idx" ON "AssistantAnswerCorrection"("isActive");

-- AddForeignKey
ALTER TABLE "AssistantAnswerCorrection" ADD CONSTRAINT "AssistantAnswerCorrection_sourceFeedbackId_fkey" FOREIGN KEY ("sourceFeedbackId") REFERENCES "AssistantFeedback"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AssistantAnswerCorrection" ADD CONSTRAINT "AssistantAnswerCorrection_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Backfill: las anotaciones ya hechas pasan a ser correcciones de Fenix.
-- Pregunta y respuesta salen del ultimo evento de auditoria exitoso de
-- anotado por feedback. El embedding queda vacio y se calcula la primera
-- vez que el orquestador lo necesite.
INSERT INTO "AssistantAnswerCorrection" (
    "id", "question", "answer", "isActive", "embedding", "sourceFeedbackId",
    "createdByUserId", "createdAt", "updatedAt"
)
SELECT
    gen_random_uuid()::text,
    TRIM(e."metadata"->>'question'),
    TRIM(e."metadata"->>'answer'),
    true,
    ARRAY[]::DOUBLE PRECISION[],
    f."id",
    e."userId",
    e."createdAt",
    CURRENT_TIMESTAMP
FROM (
    SELECT DISTINCT ON (ae."metadata"->>'feedbackId')
        ae."metadata", ae."userId", ae."createdAt"
    FROM "AssistantAuditEvent" ae
    WHERE ae."action" = 'FEEDBACK_ANNOTATE'
      AND ae."success" = true
      AND ae."metadata" ? 'feedbackId'
    ORDER BY ae."metadata"->>'feedbackId', ae."createdAt" DESC
) e
JOIN "AssistantFeedback" f ON f."id" = e."metadata"->>'feedbackId'
WHERE f."status" = 'ANNOTATED'
  AND COALESCE(TRIM(e."metadata"->>'question'), '') <> ''
  AND COALESCE(TRIM(e."metadata"->>'answer'), '') <> '';
