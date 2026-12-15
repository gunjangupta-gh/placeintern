/**
 * Sets the application deadline of every (non-deleted) State internship opportunity to one date
 * (default 20 December 2026), counted as 23:59:59.999 IST on that day - the same convention the
 * app uses, so students can apply for the whole of that day.
 *
 * SAFE BY DEFAULT: without --apply this only prints what WOULD change and writes nothing.
 *
 * Rules:
 *   - Soft-deleted opportunities are never touched.
 *   - Only applicationDeadline changes. Status is NOT changed (a CLOSED/FILLED opportunity is not
 *     re-opened).
 *   - An opportunity whose startDate is not after the new deadline is skipped (the app requires
 *     start date > deadline) and listed in the output.
 *   - Rows already on the target deadline are left alone, so the script is safe to re-run.
 *
 * Usage:
 *   ts-node scripts/update-opportunity-deadlines.ts                       # preview only
 *   ts-node scripts/update-opportunity-deadlines.ts --apply               # write the change
 *   ts-node scripts/update-opportunity-deadlines.ts --date=2026-12-20 --apply
 *
 * Options:
 *   --date=YYYY-MM-DD   New deadline date (default 2026-12-20)
 *   --apply             Actually update the database
 *   --status=<STATUS>   Only DRAFT | OPEN | CLOSED | FILLED
 */

import 'dotenv/config';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, Prisma } from '../src/generated/prisma/client';

const STATUSES = ['DRAFT', 'OPEN', 'CLOSED', 'FILLED'];
const DEFAULT_DATE = '2026-12-20';

function getArgValue(args: string[], name: string): string | null {
  const arg = args.find((a) => a.startsWith(`--${name}=`));
  return arg ? arg.slice(name.length + 3).trim() : null;
}

async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const date = getArgValue(args, 'date') ?? DEFAULT_DATE;
  const status = getArgValue(args, 'status')?.toUpperCase() ?? null;

  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m || isNaN(new Date(`${date}T00:00:00Z`).getTime())) {
    throw new Error(`Invalid --date "${date}". Use YYYY-MM-DD`);
  }
  if (status && !STATUSES.includes(status)) {
    throw new Error(`Invalid --status "${status}". Use one of: ${STATUSES.join(', ')}`);
  }
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL is not set (check backend/.env)');
  }

  const newDeadline = new Date(`${date}T23:59:59.999+05:30`);

  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const adapter = new PrismaPg(pool);
  const prisma = new PrismaClient({ adapter } as any);

  try {
    const where: Prisma.InternshipOpportunityWhereInput = { isDeleted: false };
    if (status) where.status = status as any;

    const rows = await prisma.internshipOpportunity.findMany({
      where,
      select: {
        id: true,
        title: true,
        status: true,
        startDate: true,
        applicationDeadline: true,
        company: { select: { name: true } },
      },
      orderBy: { createdAt: 'asc' },
    });

    const unchanged = rows.filter((r) => r.applicationDeadline.getTime() === newDeadline.getTime());
    const badStart = rows.filter(
      (r) => r.applicationDeadline.getTime() !== newDeadline.getTime() && r.startDate.getTime() <= newDeadline.getTime(),
    );
    const toUpdate = rows.filter(
      (r) => r.applicationDeadline.getTime() !== newDeadline.getTime() && r.startDate.getTime() > newDeadline.getTime(),
    );

    console.log(`New deadline: ${newDeadline.toISOString()} (${date} 23:59:59.999 IST)`);
    console.log(`Opportunities found (non-deleted${status ? `, ${status}` : ''}): ${rows.length}`);
    console.log(`  already on this deadline : ${unchanged.length}`);
    console.log(`  to update                : ${toUpdate.length}`);
    console.log(`  skipped (start <= deadline): ${badStart.length}`);

    const byStatus = new Map<string, number>();
    for (const r of toUpdate) byStatus.set(r.status, (byStatus.get(r.status) ?? 0) + 1);
    if (byStatus.size) console.log('  to update by status      :', Object.fromEntries(byStatus));

    for (const r of badStart) {
      console.log(`  SKIPPED ${r.company.name} - ${r.title} (starts ${r.startDate.toISOString().slice(0, 10)})`);
    }

    if (!apply) {
      console.log('\nPREVIEW ONLY - nothing was written. Re-run with --apply to update the database.');
      return;
    }
    if (toUpdate.length === 0) {
      console.log('\nNothing to update.');
      return;
    }

    const result = await prisma.internshipOpportunity.updateMany({
      where: { id: { in: toUpdate.map((r) => r.id) } },
      data: { applicationDeadline: newDeadline },
    });
    console.log(`\nUpdated ${result.count} opportunities.`);
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
