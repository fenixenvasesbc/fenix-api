-- 23/dic/2026: ventas a clientes nuevos en Campañas / ROI. Copia local del
-- servicio externo y codigos de familia de ventas de cada landing.

ALTER TABLE "InvestmentFamily" ADD COLUMN "salesFamilyCodes" INTEGER[] DEFAULT ARRAY[]::INTEGER[];

CREATE TABLE "NewCustomerSale" (
    "id" TEXT NOT NULL,
    "month" DATE NOT NULL,
    "familyCode" INTEGER NOT NULL,
    "familyName" TEXT NOT NULL,
    "countryCode" INTEGER NOT NULL,
    "countryName" TEXT NOT NULL,
    "amount" DECIMAL(14,4) NOT NULL,
    "syncedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "NewCustomerSale_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "NewCustomerSale_month_familyCode_countryCode_key" ON "NewCustomerSale"("month", "familyCode", "countryCode");

-- Correspondencia decidida por el usuario. "LANDING CE CON ASA" queda sin
-- codigo: sus ventas ya estan en la familia 3, dentro de Caja Envio.
-- Envio: 3 cajas de envio, 19 caja base tapa, 29 caja envio economica.
UPDATE "InvestmentFamily" SET "salesFamilyCodes" = ARRAY[3, 19, 29]
WHERE "name" IN ('LANDING CAJA ENVÍO', 'LANDING CAJA ENVÍO FRANCIA', 'LANDING CAJA ENVIO ITALIA', 'LANDING CAJA ENVÍO SUIZA');
-- Negra: 44 caja envio colores.
UPDATE "InvestmentFamily" SET "salesFamilyCodes" = ARRAY[44]
WHERE "name" IN ('LANDING CAJA ENVIO NEGRA', 'LANDING CAJA ENVIO NEGRA FRANCIA');
-- Antigrasa: 20 papel antigrasa, 37 antigrasa cantidades reducidas.
UPDATE "InvestmentFamily" SET "salesFamilyCodes" = ARRAY[20, 37]
WHERE "name" IN ('LANDING ANTIGRASA', 'LANDING ANTIGRASA FRANCIA', 'LANDING ANTIGRASA ITALIA');
-- Vasos: 30 vasos, 33 tapas vasos, 45 vaso cantidad reducida.
UPDATE "InvestmentFamily" SET "salesFamilyCodes" = ARRAY[30, 33, 45]
WHERE "name" IN ('LANDING VASOS', 'LANDING VASOS FRANCIA', 'LANDING VASOS ITALIA', 'LANDING VASOS SUIZA');
-- Pizza: 6 cajas de pizza.
UPDATE "InvestmentFamily" SET "salesFamilyCodes" = ARRAY[6]
WHERE "name" IN ('LANDING PIZZA', 'LANDING PIZZA FRANCIA', 'LANDING PIZZA ITALIA');
-- Bolsas: 10 bolsa papel AP, 36 bolsas americanas, 43 bolsas papel cantidades altas.
UPDATE "InvestmentFamily" SET "salesFamilyCodes" = ARRAY[10, 36, 43] WHERE "name" = 'LANDING BOLSAS DE PAPEL';
UPDATE "InvestmentFamily" SET "salesFamilyCodes" = ARRAY[21] WHERE "name" IN ('LANDING COMBO', 'LANDING COMBO ITALIA');
UPDATE "InvestmentFamily" SET "salesFamilyCodes" = ARRAY[4] WHERE "name" = 'LANDING TARTAS';
UPDATE "InvestmentFamily" SET "salesFamilyCodes" = ARRAY[14] WHERE "name" = 'LANDING HAMBURGUESAS';
