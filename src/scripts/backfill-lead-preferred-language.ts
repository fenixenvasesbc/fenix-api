// Fix 10/dic/2026 (bug reportado por el usuario: un lead entrado por la
// campaña de Italia recibió, al reenviarle un boceto, la plantilla en
// español): Lead.preferredLanguage se completa ahora en el momento en que
// n8n manda la primera plantilla automática de una campaña
// (EventsService.registerOutboundAccepted(), usando
// `template.language.code` del payload de YCloud -- ver commit de ese
// mismo día). Pero eso solo corrige los envíos NUEVOS a partir del deploy
// de ese fix -- todo lead que ya existía antes se queda con
// preferredLanguage=null para siempre, salvo que algo lo rellene.
//
// Este script reconcilia el histórico, igual que
// backfill-lead-campaign-responses.ts (ADR-006) hizo para
// LeadCampaign.respondedAt. Para cada lead con preferredLanguage=null:
//
//   1. Busca su primer Message OUTBOUND con templateLang no nulo (el
//      campo ya existía desde antes de este fix, ver comentario de
//      Message.templateLang en el schema: "outbound.template.language.code"
//      -- el dato estaba ahi, solo nunca se copio a Lead) -- si lo
//      encuentra, usa ese idioma (fuente "message", la más confiable: es
//      el idioma REAL con el que se le mandó la primera plantilla).
//   2. Si no hay ningún Message así (lead que nunca recibió una plantilla
//      por este camino -- p.ej. entró por un inbound directo), resuelve
//      por el prefijo de su teléfono con el mismo
//      LeadLanguageResolverService que usan Reenganche/Repetición/
//      LabelMessageRule (fuente "phone").
//   3. Si ninguna de las dos resuelve nada (sin phoneE164, caso raro),
//      el lead queda sin tocar.
//
// Uso (dry-run por defecto, no escribe nada):
//   npm run leads:backfill-preferred-language
//   npm run leads:backfill-preferred-language -- --account=<ACCOUNT_UUID>
//   npm run leads:backfill-preferred-language -- --limit=500
//
// Aplicar los cambios:
//   npm run leads:backfill-preferred-language -- --apply

import 'dotenv/config';
import { MessageDirection, PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { LeadLanguageResolverService } from '../common/utils/lead-language-resolver.service';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type Args = {
  apply: boolean;
  accountId: string | null;
  limit: number | null;
};

type CandidateLead = {
  id: string;
  // Lead.accountId es nullable en el schema (String?, SetNull si se borra
  // la Account) -- bug de build encontrado el 11/dic/2026 (CI de
  // fenix-api, pnpm build con tsc real): este campo no se usa en ningun
  // lado del script (no se filtra ni se imprime por accountId de lead,
  // solo por --account de la cuenta en el WHERE), pero el tipo declarado
  // aca como `string` no coincidia con lo que Prisma realmente devuelve
  // (`string | null`) -- en este sandbox no hay tsc real para detectarlo
  // antes de pushear (limitacion conocida, ver otros ADRs de esta sesion).
  accountId: string | null;
  phoneE164: string;
};

type Resolution = {
  leadId: string;
  language: string;
  source: 'message' | 'phone';
};

function readArg(argv: string[], name: string) {
  return argv.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
}

function parseArgs(argv: string[]): Args {
  const apply = argv.includes('--apply');
  const accountId = readArg(argv, '--account')?.trim() || null;
  const limitRaw = readArg(argv, '--limit')?.trim();

  if (accountId && !UUID_RE.test(accountId)) {
    throw new Error('--account must be a valid UUID');
  }

  let limit: number | null = null;
  if (limitRaw) {
    limit = Number(limitRaw);
    if (!Number.isInteger(limit) || limit < 1) {
      throw new Error('--limit must be a positive integer');
    }
  }

  return { apply, accountId, limit };
}

async function findCandidateLeads(
  prisma: PrismaClient,
  args: Args,
): Promise<CandidateLead[]> {
  const rows = await prisma.lead.findMany({
    where: {
      preferredLanguage: null,
      phoneE164: { not: '' },
      ...(args.accountId ? { accountId: args.accountId } : {}),
    },
    orderBy: { createdAt: 'asc' },
    select: { id: true, accountId: true, phoneE164: true },
    ...(args.limit ? { take: args.limit } : {}),
  });

  return rows;
}

// Primer Message OUTBOUND con templateLang no nulo, por lead -- un solo
// query agrupado en vez de uno por lead (el volumen de leads candidatos
// puede ser grande en la primera corrida). Se trae TODO el historial de
// cada lead candidato y se queda con el más viejo en memoria (mismo
// criterio simple que ya usa el script hermano de ADR-006 para no
// depender de SQL crudo con window functions).
async function findFirstTemplateLanguageByLead(
  prisma: PrismaClient,
  leadIds: string[],
): Promise<Map<string, string>> {
  const rows = await prisma.message.findMany({
    where: {
      leadId: { in: leadIds },
      direction: MessageDirection.OUTBOUND,
      templateLang: { not: null },
    },
    orderBy: { occurredAt: 'asc' },
    select: { leadId: true, templateLang: true },
  });

  const byLead = new Map<string, string>();
  for (const row of rows) {
    // orderBy occurredAt asc + "solo si todavia no hay uno": el primer
    // match por lead en este recorrido es, por construccion, el mas viejo.
    if (!byLead.has(row.leadId) && row.templateLang) {
      byLead.set(row.leadId, row.templateLang);
    }
  }
  return byLead;
}

function printBreakdown(resolutions: Resolution[], totalCandidates: number) {
  const bySource = new Map<string, number>();
  for (const r of resolutions) {
    bySource.set(r.source, (bySource.get(r.source) ?? 0) + 1);
  }

  console.log(`\nLeads candidatos (preferredLanguage=null): ${totalCandidates}`);
  console.log(`Resueltos: ${resolutions.length}`);
  for (const [source, count] of [...bySource.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`  - via ${source}: ${count}`);
  }
  const unresolved = totalCandidates - resolutions.length;
  if (unresolved > 0) {
    console.log(
      `Sin resolver (sin Message con templateLang y sin match de prefijo de telefono): ${unresolved}`,
    );
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is missing');

  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: databaseUrl }),
  });
  const languageResolver = new LeadLanguageResolverService();

  try {
    const candidates = await findCandidateLeads(prisma, args);

    if (candidates.length === 0) {
      console.log('\nNada para reconciliar.');
      return;
    }

    const leadIds = candidates.map((c) => c.id);
    const messageLanguageByLead = await findFirstTemplateLanguageByLead(
      prisma,
      leadIds,
    );

    const resolutions: Resolution[] = [];
    for (const lead of candidates) {
      const fromMessage = messageLanguageByLead.get(lead.id);
      if (fromMessage) {
        resolutions.push({ leadId: lead.id, language: fromMessage, source: 'message' });
        continue;
      }

      const fromPhone = languageResolver.resolveFromPhone(lead.phoneE164);
      if (fromPhone) {
        resolutions.push({ leadId: lead.id, language: fromPhone, source: 'phone' });
      }
      // Si tampoco resuelve por telefono (solo pasa si phoneE164 esta
      // vacio, ya filtrado arriba -- queda por las dudas), el lead no
      // entra a `resolutions` y se reporta como "sin resolver".
    }

    printBreakdown(resolutions, candidates.length);

    if (!args.apply) {
      console.log(
        '\nDry run only (no se escribió nada). Agrega --apply para guardar estos idiomas.',
      );
      return;
    }

    if (resolutions.length === 0) {
      console.log('\nNada para aplicar.');
      return;
    }

    let applied = 0;
    let skippedRace = 0;

    for (const r of resolutions) {
      // Guard de carrera: si en el medio tiempo ya se seteo
      // preferredLanguage por trafico en vivo (p.ej. el lead recibio una
      // plantilla nueva), este update no lo pisa.
      const result = await prisma.lead.updateMany({
        where: { id: r.leadId, preferredLanguage: null },
        data: { preferredLanguage: r.language },
      });

      if (result.count === 1) {
        applied += 1;
      } else {
        skippedRace += 1;
      }
    }

    console.log(`\nAplicados: ${applied}`);
    if (skippedRace > 0) {
      console.log(
        `Omitidos por carrera con trafico en vivo (ya tenian preferredLanguage): ${skippedRace}`,
      );
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
