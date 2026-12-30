/**
 * College-wise internship summary: total students, internships, and whether the joining report
 * has been submitted for the internships where it is already due.
 *
 * READ-ONLY: this script never writes to the database.
 * PRIVACY: aggregate counts per college only, no student data.
 *
 * Definitions:
 *   Students          = active users only.
 *   Internships       = self-identified (active, not deleted, not rejected/withdrawn) plus confirmed
 *                       State-opportunity applications (SELECTED/APPROVED/JOINED/COMPLETED), merged.
 *   Start date        = joining date, else the application's start date, else the State
 *                       opportunity's start date.
 *   Started           = start date is today or earlier. Internships with no date at all count as
 *                       started only if marked active/joined/completed.
 *   Report required   = started at least --grace-days (default 7) days ago. Internships with no
 *                       date that count as started are treated as required.
 *   Submitted         = a joining letter file is uploaded. Counted only among "report required".
 *
 * Sheets:
 *   Colleges              = one row per college with the counts above.
 *   Pending Internships   = only colleges where some students have not added any internship,
 *                           most pending first, with a branch-wise count.
 *
 * A student can hold more than one internship, so "Total Internships" can be higher than
 * "Students With Internship".
 *
 * Usage:
 *   ts-node scripts/export-college-internship-summary.ts --dry-run
 *   ts-node scripts/export-college-internship-summary.ts
 *   ts-node scripts/export-college-internship-summary.ts --batch=2024-2027 --year=3
 *
 * Options:
 *   --dry-run, -d            Print the summary, but do NOT write the Excel file
 *   --batch=<name>           Only students of batches whose name contains this text
 *   --year=<1|2|3>           Only students currently in this year (default: all years)
 *   --institution-id=<uuid>  Limit to one college
 *   --grace-days=<n>         Days after the start before a joining report is required (default 7)
 *   --output=<path>          Output file (default reports/college-internship-summary-<timestamp>.xlsx)
 */

import 'dotenv/config';
import * as path from 'path';
import { promises as fs } from 'fs';
import ExcelJS from 'exceljs';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, Prisma } from '../src/generated/prisma/client';
import { CONFIRMED_STATUSES } from '../src/api/internship-opportunity/opportunity.constants';

function getArgValue(args: string[], name: string): string | null {
  const arg = args.find((a) => a.startsWith(`--${name}=`));
  return arg ? arg.slice(name.length + 3).trim() : null;
}

function getTimestampLabel(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

const emptyCounts = () => ({
  students: 0,
  withInternship: 0,
  internships: 0,
  started: 0,
  required: 0,
  submitted: 0,
});

type Counts = ReturnType<typeof emptyCounts>;

const pct = (n: number, of: number) => (of ? Math.round((n / of) * 1000) / 10 : 0);

function toValues(c: Counts): number[] {
  return [
    c.students,
    c.withInternship,
    c.students - c.withInternship,
    c.internships,
    c.started,
    c.required,
    c.submitted,
    c.required - c.submitted,
    pct(c.submitted, c.required),
  ];
}

const columns = (graceDays: number): { header: string; width: number }[] => [
  { header: 'S.No', width: 6 },
  { header: 'College', width: 45 },
  { header: 'District', width: 18 },
  { header: 'Total Students', width: 10 },
  { header: 'Students With Internship', width: 12 },
  { header: 'Students Without Internship', width: 12 },
  { header: 'Total Internships', width: 11 },
  { header: 'Internships Started', width: 11 },
  { header: `Joining Report Required (started ${graceDays}+ days ago)`, width: 18 },
  { header: 'Joining Report Submitted', width: 13 },
  { header: 'Joining Report Not Submitted', width: 13 },
  { header: '% Submitted', width: 11 },
];

function styleSheet(sheet: ExcelJS.Worksheet, totalRow: ExcelJS.Row, dataRows: number, columnCount: number) {
  sheet.eachRow((row) => {
    row.font = { name: 'Arial' };
    row.alignment = { vertical: 'top', wrapText: true };
  });
  const header = sheet.getRow(1);
  header.height = 48;
  header.eachCell((cell) => {
    cell.font = { name: 'Arial', bold: true };
    cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9E1F2' } };
  });
  totalRow.font = { name: 'Arial', bold: true };
  sheet.views = [{ state: 'frozen', xSplit: 2, ySplit: 1 }];
  // Filter covers college rows only, so sorting does not move the TOTAL row
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: dataRows + 1, column: columnCount } };
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run') || args.includes('-d');
  const batch = getArgValue(args, 'batch');
  const institutionId = getArgValue(args, 'institution-id');
  const output = getArgValue(args, 'output');
  const yearArg = getArgValue(args, 'year');
  const year = yearArg ? Number(yearArg) : null;
  const graceArg = getArgValue(args, 'grace-days');
  const graceDays = graceArg ? Number(graceArg) : 7;

  if (year !== null && ![1, 2, 3].includes(year)) throw new Error('--year must be 1, 2 or 3');
  if (!Number.isInteger(graceDays) || graceDays < 0) throw new Error('--grace-days must be a whole number >= 0');
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set (check backend/.env)');

  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) } as any);

  try {
    const now = new Date();
    const requiredIfStartedBy = new Date(now.getTime() - graceDays * 24 * 60 * 60 * 1000);
    const collegeSelect = { id: true, name: true, shortName: true, district: true, city: true } as const;

    const studentWhere: Prisma.StudentWhereInput = {
      user: { active: true },
      ...(batch ? { batch: { name: { contains: batch, mode: 'insensitive' } } } : {}),
      ...(year ? { currentYear: year } : {}),
      ...(institutionId ? { OR: [{ institutionId }, { user: { institutionId } }] } : {}),
    };

    const students = await prisma.student.findMany({
      where: studentWhere,
      select: {
        Institution: { select: collegeSelect },
        branch: { select: { name: true, shortName: true, code: true } },
        user: { select: { branchName: true, Institution: { select: collegeSelect } } },
        internshipApplications: {
          where: { isActive: true, deletedAt: null },
          select: {
            isSelfIdentified: true,
            opportunityId: true,
            status: true,
            joiningLetterUrl: true,
            startDate: true,
            joiningDate: true,
            internshipPhase: true,
            opportunity: { select: { startDate: true } },
          },
        },
      },
    });

    const colleges = new Map<
      string,
      { name: string; district: string; counts: Counts; pendingByBranch: Map<string, number> }
    >();

    for (const s of students) {
      const inst = s.Institution ?? s.user.Institution;
      const key = inst?.id ?? 'unknown';
      let college = colleges.get(key);
      if (!college) {
        college = {
          name: inst?.name || inst?.shortName || 'Unknown Institution',
          district: inst?.district || inst?.city || '',
          counts: emptyCounts(),
          pendingByBranch: new Map(),
        };
        colleges.set(key, college);
      }
      const c = college.counts;
      c.students++;

      let hasInternship = false;
      for (const a of s.internshipApplications) {
        if (a.isSelfIdentified) {
          if (a.status === 'REJECTED' || a.status === 'WITHDRAWN') continue;
        } else if (!a.opportunityId || !CONFIRMED_STATUSES.includes(a.status)) {
          continue;
        }
        c.internships++;
        hasInternship = true;

        const startDate = a.joiningDate ?? a.startDate ?? a.opportunity?.startDate ?? null;
        const started = startDate
          ? startDate <= now
          : a.internshipPhase === 'ACTIVE' ||
            a.internshipPhase === 'COMPLETED' ||
            a.status === 'JOINED' ||
            a.status === 'COMPLETED';
        if (!started) continue;
        c.started++;

        if (startDate && startDate > requiredIfStartedBy) continue;
        c.required++;
        if (a.joiningLetterUrl) c.submitted++;
      }
      if (hasInternship) {
        c.withInternship++;
      } else {
        const branch = s.branch?.shortName || s.branch?.code || s.branch?.name || s.user.branchName || 'No Branch';
        college.pendingByBranch.set(branch, (college.pendingByBranch.get(branch) ?? 0) + 1);
      }
    }

    const list = [...colleges.values()].sort((a, b) => a.name.localeCompare(b.name));
    const totals = emptyCounts();
    for (const { counts } of list) {
      for (const k of Object.keys(totals) as (keyof Counts)[]) totals[k] += counts[k];
    }

    const pending = list
      .map((college) => ({ ...college, notAdded: college.counts.students - college.counts.withInternship }))
      .filter((college) => college.notAdded > 0)
      .sort((a, b) => b.notAdded - a.notAdded || a.name.localeCompare(b.name));

    console.log(`Colleges: ${list.length}`);
    console.log(`Students: ${totals.students} (with internship: ${totals.withInternship})`);
    console.log(
      `Colleges with students yet to add an internship: ${pending.length} of ${list.length} ` +
        `(${totals.students - totals.withInternship} students pending)`,
    );
    console.log(`Internships: ${totals.internships} (started: ${totals.started})`);
    console.log(`Joining report required (started ${graceDays}+ days ago): ${totals.required}`);
    console.log(
      `  submitted: ${totals.submitted}, not submitted: ${totals.required - totals.submitted} ` +
        `(${pct(totals.submitted, totals.required)}% submitted)`,
    );

    if (dryRun) {
      console.log('\nDry run: no file written.');
      return;
    }

    const workbook = new ExcelJS.Workbook();
    workbook.created = now;
    const sheet = workbook.addWorksheet('Colleges');
    const headers = columns(graceDays);
    sheet.columns = headers.map((c) => ({ header: c.header, width: c.width }));
    list.forEach((c, i) => sheet.addRow([i + 1, c.name, c.district, ...toValues(c.counts)]));
    const totalRow = sheet.addRow(['', 'TOTAL', '', ...toValues(totals)]);

    styleSheet(sheet, totalRow, list.length, headers.length);

    const pendingSheet = workbook.addWorksheet('Pending Internships');
    const pendingHeaders = [
      { header: 'S.No', width: 6 },
      { header: 'College', width: 45 },
      { header: 'District', width: 18 },
      { header: 'Total Students', width: 10 },
      { header: 'Students Added Internship', width: 13 },
      { header: 'Students Not Added', width: 12 },
      { header: '% Added', width: 10 },
      { header: 'Branch-wise Students Not Added', width: 50 },
    ];
    pendingSheet.columns = pendingHeaders.map((c) => ({ header: c.header, width: c.width }));
    pending.forEach((c, i) =>
      pendingSheet.addRow([
        i + 1,
        c.name,
        c.district,
        c.counts.students,
        c.counts.withInternship,
        c.notAdded,
        pct(c.counts.withInternship, c.counts.students),
        [...c.pendingByBranch.entries()]
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .map(([branch, n]) => `${branch}: ${n}`)
          .join(', '),
      ]),
    );
    const pendingStudents = pending.reduce((n, c) => n + c.counts.students, 0);
    const pendingAdded = pending.reduce((n, c) => n + c.counts.withInternship, 0);
    const pendingTotalRow = pendingSheet.addRow([
      '',
      `TOTAL (${pending.length} colleges)`,
      '',
      pendingStudents,
      pendingAdded,
      pendingStudents - pendingAdded,
      pct(pendingAdded, pendingStudents),
      '',
    ]);
    styleSheet(pendingSheet, pendingTotalRow, pending.length, pendingHeaders.length);

    const outPath = output
      ? path.resolve(output)
      : path.resolve(__dirname, '..', 'reports', `college-internship-summary-${getTimestampLabel(now)}.xlsx`);
    await fs.mkdir(path.dirname(outPath), { recursive: true });
    await workbook.xlsx.writeFile(outPath);
    console.log(`\nSaved: ${outPath}`);
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
