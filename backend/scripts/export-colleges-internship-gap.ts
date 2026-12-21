/**
 * Outreach sheet for colleges: how many students per branch still have NO internship, and which
 * open State opportunities (stipend based by default) with vacant seats their branches can apply to.
 *
 * Use it to tell a college: "You have N students without internships (ME: 20, EE: 30) and these
 * stipend-based opportunities are open for those branches - please ask your students to apply."
 *
 * READ-ONLY: this script never writes to the database.
 * PRIVACY: output is aggregate counts + opportunity/company details only. No student data and no
 *          industry-contact / faculty-POC fields are exported, so it is safe to share with colleges.
 *
 * Definitions (same as the app):
 *   Student has an internship = a self-identified internship (active, not deleted, not rejected/withdrawn)
 *                               OR a confirmed State-opportunity application (SELECTED/APPROVED/JOINED/COMPLETED).
 *   Available opportunity     = not deleted, status OPEN, application deadline not passed, and the branch
 *                               still has seats left (positions - approvedCount > 0).
 *   Matching                  = by branch (the student's branchId, exactly like the student app does).
 *
 * Output: a single "Colleges" sheet, one row per college, sorted by students-without-internship
 * (highest first): totals, "ME: 20, EE: 30" branch-wise text, number of matching open opportunities,
 * vacant seats for those branches, and the available companies (with branch-wise seats and stipend).
 *
 * Usage:
 *   ts-node scripts/export-colleges-internship-gap.ts --dry-run
 *   ts-node scripts/export-colleges-internship-gap.ts
 *   ts-node scripts/export-colleges-internship-gap.ts --batch=2024-2027 --min-without=10
 *
 * Options:
 *   --dry-run, -d            Print the summary, but do NOT write the Excel file
 *   --batch=<name>           Only students of batches whose name contains this text (e.g. 2024-2027)
 *   --year=<1|2|3>           Only students currently in this year (default: all years)
 *   --institution-id=<uuid>  Limit to one college
 *   --min-without=<n>        Only colleges with at least n students without internship (default 1)
 *   --include-unpaid         Also include opportunities with no stipend (default: stipend-based only)
 *   --output=<path>          Output file (default reports/colleges-internship-gap-<timestamp>.xlsx)
 */

import 'dotenv/config';
import * as path from 'path';
import { promises as fs } from 'fs';
import ExcelJS from 'exceljs';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, Prisma, OpportunityStatus } from '../src/generated/prisma/client';
import { CONFIRMED_STATUSES } from '../src/api/internship-opportunity/opportunity.constants';
import { parseMonthlyStipend } from '../src/api/internship-opportunity/stipend.util';

const UNKNOWN_COLLEGE = 'Unknown Institution';

function getArgValue(args: string[], name: string): string | null {
  const arg = args.find((a) => a.startsWith(`--${name}=`));
  return arg ? arg.slice(name.length + 3).trim() : null;
}

function getTimestampLabel(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

const fmtDate = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : '');

interface Column {
  header: string;
  width: number;
}

function writeSheet(workbook: ExcelJS.Workbook, name: string, columns: Column[], rows: (string | number)[][]) {
  const sheet = workbook.addWorksheet(name);
  const headerRow = sheet.getRow(1);
  columns.forEach((c, i) => {
    const cell = headerRow.getCell(i + 1);
    cell.value = c.header;
    cell.font = { name: 'Arial', bold: true };
    cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9E1F2' } };
    sheet.getColumn(i + 1).width = c.width;
  });
  headerRow.height = 34;
  sheet.views = [{ state: 'frozen', ySplit: 1 }];
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } };
  for (const r of rows) {
    const row = sheet.addRow(r);
    row.font = { name: 'Arial' };
    row.alignment = { vertical: 'top', wrapText: true };
  }
  return sheet;
}

/** "ME: 20, EE: 30" - largest first, then alphabetical. */
function branchText(map: Map<string, number>): string {
  return [...map.entries()]
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([k, n]) => `${k}: ${n}`)
    .join(', ');
}

const add = (m: Map<string, number>, k: string, n: number) => m.set(k, (m.get(k) ?? 0) + n);

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run') || args.includes('-d');
  const includeUnpaid = args.includes('--include-unpaid');
  const batch = getArgValue(args, 'batch');
  const institutionId = getArgValue(args, 'institution-id');
  const output = getArgValue(args, 'output');
  const yearArg = getArgValue(args, 'year');
  const year = yearArg ? Number(yearArg) : null;
  const minWithoutArg = getArgValue(args, 'min-without');
  const minWithout = minWithoutArg ? Number(minWithoutArg) : 1;

  if (year !== null && ![1, 2, 3].includes(year)) throw new Error('--year must be 1, 2 or 3');
  if (!Number.isInteger(minWithout) || minWithout < 0) throw new Error('--min-without must be a whole number >= 0');
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set (check backend/.env)');

  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) } as any);

  try {
    const now = new Date();

    // ---------------- Students (active only) and whether each has an internship ----------------
    const studentWhere: Prisma.StudentWhereInput = {
      user: { active: true },
      ...(batch ? { batch: { name: { contains: batch, mode: 'insensitive' } } } : {}),
      ...(year ? { currentYear: year } : {}),
      ...(institutionId ? { OR: [{ institutionId }, { user: { institutionId } }] } : {}),
    };

    const students = await prisma.student.findMany({
      where: studentWhere,
      select: {
        id: true,
        branchId: true,
        institutionId: true,
        branch: { select: { id: true, name: true, shortName: true, code: true } },
        Institution: { select: { id: true, name: true, shortName: true, district: true, city: true } },
        user: {
          select: {
            branchId: true,
            branchName: true,
            Institution: { select: { id: true, name: true, shortName: true, district: true, city: true } },
          },
        },
        internshipApplications: {
          where: { isActive: true, deletedAt: null },
          select: { isSelfIdentified: true, opportunityId: true, status: true },
        },
      },
    });
    console.log(`Active students considered: ${students.length}`);

    type CollegeAgg = {
      id: string;
      name: string;
      district: string;
      total: number;
      withIntern: number;
      without: Map<string, number>; // branch label -> students without internship
      withoutBranchIds: Map<string, string>; // branchId -> branch label (only branches with a gap)
      withoutByBranchId: Map<string, number>;
    };
    const colleges = new Map<string, CollegeAgg>();
    let noBranch = 0;

    for (const s of students) {
      const inst = s.Institution ?? s.user.Institution;
      const key = inst?.id ?? 'unknown';
      let c = colleges.get(key);
      if (!c) {
        c = {
          id: key,
          name: inst?.name || inst?.shortName || UNKNOWN_COLLEGE,
          district: inst?.district || inst?.city || '',
          total: 0,
          withIntern: 0,
          without: new Map(),
          withoutBranchIds: new Map(),
          withoutByBranchId: new Map(),
        };
        colleges.set(key, c);
      }
      c.total++;

      const hasInternship = s.internshipApplications.some((a) =>
        a.isSelfIdentified
          ? a.status !== 'REJECTED' && a.status !== 'WITHDRAWN'
          : !!a.opportunityId && CONFIRMED_STATUSES.includes(a.status),
      );
      if (hasInternship) {
        c.withIntern++;
        continue;
      }

      const branchId = s.branchId ?? s.user.branchId ?? null;
      const label = s.branch?.shortName || s.branch?.code || s.branch?.name || s.user.branchName || 'No Branch';
      if (!branchId) noBranch++;
      add(c.without, label, 1);
      if (branchId) {
        c.withoutBranchIds.set(branchId, label);
        add(c.withoutByBranchId, branchId, 1);
      }
    }

    // ---------------- Available opportunities (branch level) ----------------
    const opportunities = await prisma.internshipOpportunity.findMany({
      where: { isDeleted: false, status: OpportunityStatus.OPEN, applicationDeadline: { gte: now } },
      select: {
        id: true,
        title: true,
        district: true,
        durationMonths: true,
        stipend: true,
        startDate: true,
        applicationDeadline: true,
        eligibleYears: true,
        company: { select: { name: true, displayName: true, city: true, state: true, industrySector: true } },
        branches: {
          select: {
            branchId: true,
            positions: true,
            approvedCount: true,
            stipend: true,
            branch: { select: { name: true, shortName: true, code: true } },
          },
        },
      },
      orderBy: [{ applicationDeadline: 'asc' }, { createdAt: 'desc' }],
    });

    interface Slot {
      oppId: string;
      company: string;
      sector: string;
      location: string;
      title: string;
      district: string;
      durationMonths: number;
      stipendText: string;
      stipendMonthly: number | null;
      startDate: Date;
      deadline: Date;
      eligibleYears: string;
      branchId: string;
      branchLabel: string;
      seatsLeft: number;
    }
    const slots: Slot[] = [];
    let skippedUnpaid = 0;
    for (const o of opportunities) {
      for (const b of o.branches) {
        const seatsLeft = Math.max(b.positions - b.approvedCount, 0);
        if (seatsLeft <= 0) continue;
        const stipendText = b.stipend ?? o.stipend ?? '';
        const monthly = parseMonthlyStipend(stipendText);
        if (!includeUnpaid && !(monthly && monthly > 0)) {
          skippedUnpaid++;
          continue;
        }
        slots.push({
          oppId: o.id,
          company: o.company.displayName || o.company.name,
          sector: o.company.industrySector ?? '',
          location: [o.company.city, o.company.state].filter(Boolean).join(', '),
          title: o.title,
          district: o.district ?? '',
          durationMonths: o.durationMonths,
          stipendText,
          stipendMonthly: monthly,
          startDate: o.startDate,
          deadline: o.applicationDeadline,
          eligibleYears: o.eligibleYears.length ? [...o.eligibleYears].sort().join(', ') : 'All',
          branchId: b.branchId,
          branchLabel: b.branch.shortName || b.branch.code || b.branch.name,
          seatsLeft,
        });
      }
    }
    const slotsByBranch = new Map<string, Slot[]>();
    for (const s of slots) {
      const l = slotsByBranch.get(s.branchId) ?? [];
      l.push(s);
      slotsByBranch.set(s.branchId, l);
    }
    console.log(
      `Open opportunities: ${opportunities.length}; branch seat-slots available: ${slots.length}` +
        (includeUnpaid ? '' : ` (${skippedUnpaid} unpaid slots left out)`),
    );

    // ---------------- Build colleges list ----------------
    const list = [...colleges.values()]
      .map((c) => ({ c, without: c.total - c.withIntern }))
      .filter((x) => x.without >= minWithout && x.without > 0)
      .sort((a, b) => b.without - a.without || a.c.name.localeCompare(b.c.name));

    const collegeRows: (string | number)[][] = [];

    list.forEach(({ c, without }, i) => {
      // Vacant seats matching branches where this college has a gap
      const seatsByBranch = new Map<string, number>();
      const oppIds = new Set<string>();
      const byCompany = new Map<string, { seats: Map<string, number>; stipends: Set<string>; maxStipend: number }>();
      for (const branchId of c.withoutBranchIds.keys()) {
        for (const s of slotsByBranch.get(branchId) ?? []) {
          add(seatsByBranch, s.branchLabel, s.seatsLeft);
          oppIds.add(s.oppId);
          const e = byCompany.get(s.company) ?? { seats: new Map(), stipends: new Set<string>(), maxStipend: 0 };
          add(e.seats, s.branchLabel, s.seatsLeft);
          if (s.stipendMonthly) e.stipends.add(s.stipendMonthly.toLocaleString('en-IN'));
          e.maxStipend = Math.max(e.maxStipend, s.stipendMonthly ?? 0);
          byCompany.set(s.company, e);
        }
      }
      const totalSeats = [...seatsByBranch.values()].reduce((n, x) => n + x, 0);
      // One line per company in both columns (same order), highest stipend first
      const sorted = [...byCompany.entries()].sort((a, b) => b[1].maxStipend - a[1].maxStipend || a[0].localeCompare(b[0]));
      const companies = sorted.map(([name, e]) => `${name} (${branchText(e.seats)})`).join('\n');
      const stipends = sorted.map(([, e]) => ([...e.stipends].join(' / ') || '-')).join('\n');

      collegeRows.push([
        i + 1,
        c.name,
        c.district,
        c.total,
        c.withIntern,
        without,
        c.total ? Math.round((c.withIntern / c.total) * 1000) / 10 : 0,
        branchText(c.without),
        oppIds.size,
        totalSeats,
        branchText(seatsByBranch),
        companies,
        stipends,
      ]);
    });

    // ---------------- Summary ----------------
    const totalStudents = list.reduce((n, x) => n + x.c.total, 0);
    const totalWithout = list.reduce((n, x) => n + x.without, 0);
    const totalSeats = slots.reduce((n, s) => n + s.seatsLeft, 0);
    console.log(`\nColleges listed: ${list.length}`);
    console.log(`Students without internship: ${totalWithout} of ${totalStudents}`);
    console.log(`Vacant stipend-based seats: ${totalSeats}`);
    if (noBranch) console.log(`Note: ${noBranch} students without internship have no branch on their profile.`);
    console.log('\nTop colleges by students without internship:');
    for (const { c, without } of list.slice(0, 10)) {
      console.log(`  ${String(without).padStart(5)}  ${c.name}  [${branchText(c.without)}]`);
    }

    if (dryRun) {
      console.log('\nDry run: no file written.');
      return;
    }

    const workbook = new ExcelJS.Workbook();
    workbook.created = now;
    writeSheet(
      workbook,
      'Colleges',
      [
        { header: 'S.No', width: 6 },
        { header: 'College', width: 40 },
        { header: 'District', width: 16 },
        { header: 'Active Students', width: 10 },
        { header: 'With Internship', width: 11 },
        { header: 'Without Internship', width: 12 },
        { header: '% With Internship', width: 11 },
        { header: 'Branch-wise Students Without Internship', width: 38 },
        { header: 'Matching Open Opportunities', width: 12 },
        { header: 'Vacant Stipend Seats for Their Branches', width: 14 },
        { header: 'Branch-wise Vacant Seats', width: 36 },
        { header: 'Available Companies (branch-wise seats)', width: 60 },
        { header: 'Stipend per Month (Rs)', width: 20 },
      ],
      collegeRows,
    );

    const outPath = output
      ? path.resolve(output)
      : path.resolve(__dirname, '..', 'reports', `colleges-internship-gap-${getTimestampLabel(now)}.xlsx`);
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
