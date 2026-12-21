/**
 * DRY RUN: shows what prisma/migrations/recalculate-all-counters.ts WOULD change.
 * READ-ONLY - performs no database writes.
 *
 * Compares stored vs newly computed (monthly-cycle.util.ts rules) values for:
 *   totalExpectedReports, totalExpectedVisits, submittedReportsCount, completedVisitsCount
 *
 * Run: npx ts-node scripts/dry-run-expected-counts.ts [output.csv]
 */
import { PrismaClient, MonthlyReportStatus } from '../src/generated/prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import * as fs from 'fs';
import { getTotalExpectedReports, getTotalExpectedVisits } from '../src/common/utils/monthly-cycle.util';
import 'dotenv/config';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) } as any);

async function main() {
  const outFile = process.argv[2] || 'dry-run-expected-counts.csv';

  const apps = await prisma.internshipApplication.findMany({
    where: { isActive: true },
    select: {
      id: true,
      startDate: true,
      endDate: true,
      joiningDate: true,
      completionDate: true,
      totalExpectedReports: true,
      totalExpectedVisits: true,
      submittedReportsCount: true,
      completedVisitsCount: true,
    },
  });

  const [reports, visits] = await Promise.all([
    prisma.monthlyReport.groupBy({
      by: ['applicationId'],
      where: {
        status: { in: [MonthlyReportStatus.SUBMITTED, MonthlyReportStatus.UNDER_REVIEW, MonthlyReportStatus.APPROVED] },
        isDeleted: false,
      },
      _count: { id: true },
    }),
    prisma.facultyVisitLog.groupBy({
      by: ['applicationId'],
      where: { isDeleted: false },
      _count: { id: true },
    }),
  ]);
  const rMap = new Map(reports.map((r) => [r.applicationId, r._count.id]));
  const vMap = new Map(visits.map((v) => [v.applicationId, v._count.id]));

  const rows: string[] = [
    'applicationId,start,end,expReports_old,expReports_new,expVisits_old,expVisits_new,subReports_old,subReports_new,doneVisits_old,doneVisits_new',
  ];
  let skipped = 0;
  let expReportsChanged = 0;
  let expVisitsChanged = 0;
  let actualChanged = 0;
  let deltaReports = 0;
  let deltaVisits = 0;

  for (const a of apps) {
    const start = a.startDate || a.joiningDate;
    const end = a.endDate || a.completionDate;
    if (!start || !end) {
      skipped++;
      continue;
    }
    const newExpR = getTotalExpectedReports(start, end);
    const newExpV = getTotalExpectedVisits(start, end);
    const newSubR = rMap.get(a.id) || 0;
    const newDoneV = vMap.get(a.id) || 0;

    const eR = (a.totalExpectedReports ?? 0) !== newExpR;
    const eV = (a.totalExpectedVisits ?? 0) !== newExpV;
    const act =
      (a.submittedReportsCount ?? 0) !== newSubR || (a.completedVisitsCount ?? 0) !== newDoneV;
    if (eR) expReportsChanged++;
    if (eV) expVisitsChanged++;
    if (act) actualChanged++;
    deltaReports += newExpR - (a.totalExpectedReports ?? 0);
    deltaVisits += newExpV - (a.totalExpectedVisits ?? 0);

    if (eR || eV || act) {
      rows.push(
        [
          a.id,
          start.toISOString().slice(0, 10),
          end.toISOString().slice(0, 10),
          a.totalExpectedReports ?? 0,
          newExpR,
          a.totalExpectedVisits ?? 0,
          newExpV,
          a.submittedReportsCount ?? 0,
          newSubR,
          a.completedVisitsCount ?? 0,
          newDoneV,
        ].join(','),
      );
    }
  }

  fs.writeFileSync(outFile, rows.join('\n'), 'utf8');

  console.log('DRY RUN - no database changes were made\n');
  console.log(`Active applications:            ${apps.length}`);
  console.log(`Skipped (no dates):             ${skipped}`);
  console.log(`Expected reports would change:  ${expReportsChanged} (net ${deltaReports >= 0 ? '+' : ''}${deltaReports})`);
  console.log(`Expected visits would change:   ${expVisitsChanged} (net ${deltaVisits >= 0 ? '+' : ''}${deltaVisits})`);
  console.log(`Actual counters would change:   ${actualChanged}`);
  console.log(`Changed rows written to:        ${outFile}`);
}

main()
  .catch((e) => {
    console.error('Fatal error:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
    await pool.end();
  });
