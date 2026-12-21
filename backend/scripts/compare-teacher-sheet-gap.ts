/**
 * Compares the teacher-collected internship sheet (Excel) with PlaceIntern and builds an outreach file.
 *
 * Students listed (from the teacher sheet):
 *   - branch is Mechanical, Electrical, Electronics or Civil
 *   - NOT dropped out
 *   - stipend = Unpaid, OR no company identified yet (Industries identified = N / blank)
 *   - AND they do not already have an internship in PlaceIntern
 *     (self-identified, or confirmed State opportunity: SELECTED/APPROVED/JOINED/COMPLETED),
 *     matched on Registration Number = portal roll number.
 *
 * Output (new Excel file):
 *   1. "College Summary" - per district/college: branch-wise count ("ME: 5, CE: 3"), plus the open
 *                          stipend-based PlaceIntern opportunities for those branches (companies, seats, stipend).
 *   2. "Students"        - Student Name, Registration Number, College, District, Branch, Semester, reason, portal status.
 *
 * PRIVACY: the teacher sheet has bank account, IFSC, government ID and father's name. This script NEVER copies
 * those columns. The output still contains student names + registration numbers, so share it only with the
 * concerned college / authorised staff.
 *
 * READ-ONLY on the database.
 *
 * Usage:
 *   ts-node scripts/compare-teacher-sheet-gap.ts --skip-portal        (sheet check only, no database)
 *   ts-node scripts/compare-teacher-sheet-gap.ts --dry-run            (counts only, no file)
 *   ts-node scripts/compare-teacher-sheet-gap.ts
 *   ts-node scripts/compare-teacher-sheet-gap.ts --file=D:/placeintern/Book1.xlsx --output=./reports/x.xlsx
 *
 * Options:
 *   --file=<path>     Teacher sheet (default D:/placeintern/Book1.xlsx)
 *   --dry-run, -d     Print counts only, do not write the file
 *   --skip-portal     Do not connect to the database (no PlaceIntern exclusion, no opportunities)
 *   --include-unpaid  Also show opportunities without a stipend (default: stipend-based only)
 *   --output=<path>   Output file (default reports/teacher-sheet-gap-<timestamp>.xlsx)
 */

import 'dotenv/config';
import * as path from 'path';
import { promises as fs } from 'fs';
import ExcelJS from 'exceljs';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, OpportunityStatus } from '../src/generated/prisma/client';
import { CONFIRMED_STATUSES } from '../src/api/internship-opportunity/opportunity.constants';
import { parseMonthlyStipend } from '../src/api/internship-opportunity/stipend.util';

type Cat = 'ME' | 'EE' | 'ECE' | 'CE';
const CAT_NAME: Record<Cat, string> = { ME: 'Mechanical', EE: 'Electrical', ECE: 'Electronics', CE: 'Civil' };

function getArg(args: string[], name: string): string | null {
  const a = args.find((x) => x.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3).trim() : null;
}
const stamp = (d: Date) => {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};
const fmtDate = (d: Date) => d.toISOString().slice(0, 10);

function cellText(v: ExcelJS.CellValue): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') {
    const o = v as any;
    if (o.result !== undefined) return String(o.result).trim();
    if (o.text !== undefined) return String(o.text).trim();
    if (Array.isArray(o.richText)) return o.richText.map((r: any) => r.text).join('').trim();
    return '';
  }
  return String(v).trim();
}

const normRoll = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');

/** Category of a branch name, or null if it is not one of the four. */
function branchCat(raw: string): Cat | null {
  const t = raw.toLowerCase();
  if (!t) return null;
  if (/computer|information|software|\bit\b|\bcse\b|automobile|chemical|textile|mining|production|agricultur/.test(t)) return null;
  if (/mech/.test(t) || /^me$/.test(t.trim())) return 'ME';
  if (/civil/.test(t) || /^ce$/.test(t.trim())) return 'CE';
  if (/electrical/.test(t) || /^ee$/.test(t.trim())) return 'EE';
  if (/electronic|\bece\b|\bete\b|communication/.test(t) || /^el$/.test(t.trim())) return 'ECE';
  return null;
}

const COLLEGE_NOISE = new Set(['government', 'govt', 'polytechnic', 'college', 'the', 'of', 'for', 'institute', 'and', 'gpc', 'gp']);
function collegeTokens(s: string): Set<string> {
  return new Set(
    s.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w && !COLLEGE_NOISE.has(w)),
  );
}
function collegeKey(s: string) {
  return [...collegeTokens(s)].sort().join(' ');
}
function similar(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let n = 0;
  for (const x of a) if (b.has(x)) n++;
  return n / Math.max(a.size, b.size);
}

const add = (m: Map<string, number>, k: string, n: number) => m.set(k, (m.get(k) ?? 0) + n);
function catText(m: Map<string, number>): string {
  return [...m.entries()].filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([k, n]) => `${k}: ${n}`).join(', ');
}

interface SheetStudent {
  district: string;
  college: string;
  name: string;
  reg: string;
  branchRaw: string;
  cat: Cat;
  semester: string;
  reason: 'Unpaid' | 'Company not identified';
}

async function readSheet(file: string) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  const ws = wb.worksheets[0];
  const headers = ws.getRow(1).values as ExcelJS.CellValue[];
  const find = (...needles: string[]) => {
    for (let i = 1; i < headers.length; i++) {
      const h = cellText(headers[i]).toLowerCase();
      if (needles.every((n) => h.includes(n))) return i;
    }
    return -1;
  };
  const col = {
    district: find('district'),
    college: find('college'),
    name: find('student name'),
    reg: find('registration'),
    branch: find('branch'),
    semester: find('semester'),
    enrolled: find('enrolled'),
    identified: find('identified'),
    companyName: find('name of the identified'),
    stipend: find('is stipend'),
  };
  const missing = Object.entries(col).filter(([k, v]) => v < 0 && k !== 'companyName').map(([k]) => k);
  if (missing.length) throw new Error(`Column(s) not found in sheet: ${missing.join(', ')}`);
  // "Industries or Companies Identified" must not match the "name of the identified companies" column
  const identifiedCol = (() => {
    for (let i = 1; i < headers.length; i++) {
      const h = cellText(headers[i]).toLowerCase();
      if (h.includes('identified') && h.includes('(y/n)')) return i;
    }
    return col.identified;
  })();

  const stats = { rows: 0, blank: 0, droppedOut: 0, otherBranch: 0, paidOrIdentified: 0, noReg: 0 };
  const students: SheetStudent[] = [];
  ws.eachRow({ includeEmpty: false }, (row, rn) => {
    if (rn === 1) return;
    const g = (i: number) => (i > 0 ? cellText(row.getCell(i).value) : '');
    const name = g(col.name);
    const college = g(col.college);
    if (!name && !college) {
      stats.blank++;
      return;
    }
    stats.rows++;
    const cat = branchCat(g(col.branch));
    if (!cat) {
      stats.otherBranch++;
      return;
    }
    if (/drop/i.test(g(col.enrolled))) {
      stats.droppedOut++;
      return;
    }
    const stipend = g(col.stipend).toLowerCase();
    const identified = g(identifiedCol).toLowerCase();
    const company = g(col.companyName);
    let reason: SheetStudent['reason'] | null = null;
    if (stipend.includes('unpaid')) reason = 'Unpaid';
    else if (!stipend.includes('paid') && (identified === '' || identified.startsWith('n')) && !company) reason = 'Company not identified';
    if (!reason) {
      stats.paidOrIdentified++;
      return;
    }
    const reg = g(col.reg);
    if (!reg) stats.noReg++;
    students.push({
      district: g(col.district),
      college,
      name,
      reg,
      branchRaw: g(col.branch),
      cat,
      semester: g(col.semester),
      reason,
    });
  });
  return { students, stats };
}

function writeSheet(wb: ExcelJS.Workbook, name: string, cols: { header: string; width: number }[], rows: (string | number)[][]) {
  const sheet = wb.addWorksheet(name);
  const hr = sheet.getRow(1);
  cols.forEach((c, i) => {
    const cell = hr.getCell(i + 1);
    cell.value = c.header;
    cell.font = { name: 'Arial', bold: true };
    cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9E1F2' } };
    sheet.getColumn(i + 1).width = c.width;
  });
  hr.height = 34;
  sheet.views = [{ state: 'frozen', ySplit: 1 }];
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: cols.length } };
  for (const r of rows) {
    const row = sheet.addRow(r);
    row.font = { name: 'Arial' };
    row.alignment = { vertical: 'top', wrapText: true };
  }
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run') || args.includes('-d');
  const skipPortal = args.includes('--skip-portal');
  const includeUnpaid = args.includes('--include-unpaid');
  const file = path.resolve(getArg(args, 'file') ?? 'D:/placeintern/Book1.xlsx');
  const output = getArg(args, 'output');
  const now = new Date();

  console.log(`Reading teacher sheet: ${file}`);
  const { students: sheetStudents, stats } = await readSheet(file);
  console.log(`Student rows: ${stats.rows}`);
  console.log(`  other branches (skipped):         ${stats.otherBranch}`);
  console.log(`  dropped out (skipped):            ${stats.droppedOut}`);
  console.log(`  already paid / company identified: ${stats.paidOrIdentified}`);
  console.log(`  candidates (unpaid / not identified): ${sheetStudents.length}  (without registration number: ${stats.noReg})`);

  let students = sheetStudents;
  const inPortal = new Map<string, string>(); // normalised reg -> note
  let excludedHasInternship = 0;

  // Opportunity slots by category
  interface Slot { oppId: string; company: string; seats: number; stipendMonthly: number | null; stipendText: string; branchId: string; cat: Cat }
  let slots: Slot[] = [];

  if (!skipPortal) {
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set (check backend/.env)');
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    const prisma = new PrismaClient({ adapter: new PrismaPg(pool) } as any);
    try {
      // PlaceIntern students keyed by roll number
      const portal = await prisma.student.findMany({
        where: { user: { rollNumber: { not: null } } },
        select: {
          user: { select: { rollNumber: true } },
          internshipApplications: {
            where: { isActive: true, deletedAt: null },
            select: { isSelfIdentified: true, opportunityId: true, status: true },
          },
        },
      });
      const hasInternship = new Set<string>();
      for (const s of portal) {
        const key = normRoll(s.user.rollNumber ?? '');
        if (!key) continue;
        inPortal.set(key, 'In PlaceIntern');
        const has = s.internshipApplications.some((a) =>
          a.isSelfIdentified ? a.status !== 'REJECTED' && a.status !== 'WITHDRAWN' : !!a.opportunityId && CONFIRMED_STATUSES.includes(a.status),
        );
        if (has) hasInternship.add(key);
      }
      console.log(`PlaceIntern students with roll number: ${portal.length}; with an internship: ${hasInternship.size}`);

      const before = students.length;
      students = students.filter((s) => !(s.reg && hasInternship.has(normRoll(s.reg))));
      excludedHasInternship = before - students.length;
      console.log(`Excluded (already have internship in PlaceIntern): ${excludedHasInternship}`);

      // Branches are shared by all colleges in PlaceIntern (not tied to an institution)
      const branches = await prisma.branch.findMany({ select: { id: true, name: true, shortName: true } });
      const branchCatById = new Map<string, Cat>();
      for (const b of branches) {
        const cat = branchCat(b.name) ?? branchCat(b.shortName);
        if (!cat) continue;
        branchCatById.set(b.id, cat);
      }

      const opps = await prisma.internshipOpportunity.findMany({
        where: { isDeleted: false, status: OpportunityStatus.OPEN, applicationDeadline: { gte: now } },
        select: {
          id: true,
          stipend: true,
          company: { select: { name: true, displayName: true } },
          branches: { select: { branchId: true, positions: true, approvedCount: true, stipend: true } },
        },
      });
      for (const o of opps) {
        for (const b of o.branches) {
          const cat = branchCatById.get(b.branchId);
          const seats = Math.max(b.positions - b.approvedCount, 0);
          if (!cat || seats <= 0) continue;
          const text = b.stipend ?? o.stipend ?? '';
          const monthly = parseMonthlyStipend(text);
          if (!includeUnpaid && !(monthly && monthly > 0)) continue;
          slots.push({
            oppId: o.id,
            company: o.company.displayName || o.company.name,
            seats,
            stipendMonthly: monthly,
            stipendText: text,
            branchId: b.branchId,
            cat,
          });
        }
      }
      console.log(`Open opportunities: ${opps.length}; branch seat-slots (${includeUnpaid ? 'all' : 'stipend-based'}) in the four branches: ${slots.length}`);
    } finally {
      await prisma.$disconnect();
      await pool.end();
    }
  }

  // ---------- Group by college ----------
  const byCollege = new Map<string, { district: string; college: string; list: SheetStudent[] }>();
  for (const s of students) {
    const key = `${s.district.toLowerCase()}|${collegeKey(s.college) || s.college.toLowerCase()}`;
    const e = byCollege.get(key) ?? { district: s.district, college: s.college, list: [] };
    e.list.push(s);
    byCollege.set(key, e);
  }

  const summaryRows: (string | number)[][] = [];
  const colleges = [...byCollege.values()].sort((a, b) => b.list.length - a.list.length || a.college.localeCompare(b.college));

  colleges.forEach((c, i) => {
    const counts = new Map<string, number>();
    const unpaid = c.list.filter((s) => s.reason === 'Unpaid').length;
    for (const s of c.list) add(counts, s.cat, 1);

    const seats = new Map<string, number>();
    const byCompany = new Map<string, { seats: Map<string, number>; stipends: Set<number>; max: number }>();
    const oppIds = new Set<string>();
    for (const cat of counts.keys() as Iterable<Cat>) {
      for (const sl of slots) {
        if (sl.cat !== cat) continue;
        add(seats, cat, sl.seats);
        oppIds.add(sl.oppId);
        const e = byCompany.get(sl.company) ?? { seats: new Map(), stipends: new Set<number>(), max: 0 };
        add(e.seats, cat, sl.seats);
        if (sl.stipendMonthly) e.stipends.add(sl.stipendMonthly);
        e.max = Math.max(e.max, sl.stipendMonthly ?? 0);
        byCompany.set(sl.company, e);
      }
    }
    const sorted = [...byCompany.entries()].sort((a, b) => b[1].max - a[1].max || a[0].localeCompare(b[0]));
    summaryRows.push([
      i + 1,
      c.district,
      c.college,
      c.list.length,
      unpaid,
      c.list.length - unpaid,
      catText(counts),
      oppIds.size,
      [...seats.values()].reduce((n, x) => n + x, 0),
      catText(seats),
      sorted.map(([n, e]) => `${n} (${catText(e.seats)})`).join('\n'),
      sorted.map(([, e]) => [...e.stipends].sort((a, b) => b - a).map((x) => x.toLocaleString('en-IN')).join(' / ') || '-').join('\n'),
    ]);
  });

  const studentRows: (string | number)[][] = [];
  let sn = 0;
  for (const c of colleges) {
    for (const s of [...c.list].sort((a, b) => a.cat.localeCompare(b.cat) || a.name.localeCompare(b.name))) {
      studentRows.push([
        ++sn,
        s.district,
        s.college,
        s.name,
        s.reg,
        s.branchRaw,
        s.semester,
        s.reason,
        skipPortal ? '' : s.reg && inPortal.has(normRoll(s.reg)) ? 'In PlaceIntern, no internship yet' : 'Not found in PlaceIntern',
      ]);
    }
  }

  const unpaidTotal = students.filter((s) => s.reason === 'Unpaid').length;
  console.log(`\nFinal list: ${students.length} students in ${colleges.length} colleges (Unpaid: ${unpaidTotal}, Company not identified: ${students.length - unpaidTotal})`);
  const cats = new Map<string, number>();
  for (const s of students) add(cats, s.cat, 1);
  console.log(`Branch-wise: ${catText(cats)}`);
  if (!skipPortal) {
    const notInPortal = studentRows.filter((r) => r[8] === 'Not found in PlaceIntern').length;
    console.log(`Not found in PlaceIntern at all: ${notInPortal}; in PlaceIntern without internship: ${studentRows.length - notInPortal}`);
  }

  if (dryRun || skipPortal) {
    console.log(`\n${skipPortal ? '--skip-portal' : 'Dry run'}: no file written.`);
    return;
  }

  const wb = new ExcelJS.Workbook();
  wb.created = now;
  writeSheet(
    wb,
    'College Summary',
    [
      { header: 'S.No', width: 6 },
      { header: 'District', width: 16 },
      { header: 'College', width: 40 },
      { header: 'Students Without Stipend', width: 11 },
      { header: 'Unpaid', width: 9 },
      { header: 'Company Not Identified', width: 12 },
      { header: 'Branch-wise Students (ME / EE / ECE / CE)', width: 34 },
      { header: 'Matching Open Opportunities', width: 12 },
      { header: 'Vacant Stipend Seats', width: 10 },
      { header: 'Branch-wise Vacant Seats', width: 30 },
      { header: 'Available Companies on PlaceIntern (branch-wise seats)', width: 60 },
      { header: 'Stipend per Month (Rs)', width: 20 },
    ],
    summaryRows,
  );
  writeSheet(
    wb,
    'Students',
    [
      { header: 'S.No', width: 6 },
      { header: 'District', width: 16 },
      { header: 'College', width: 38 },
      { header: 'Student Name', width: 26 },
      { header: 'Registration Number', width: 18 },
      { header: 'Branch', width: 22 },
      { header: 'Semester', width: 9 },
      { header: 'Reason', width: 22 },
      { header: 'PlaceIntern Status', width: 30 },
    ],
    studentRows,
  );
  const outPath = output ? path.resolve(output) : path.resolve(__dirname, '..', 'reports', `teacher-sheet-gap-${stamp(now)}.xlsx`);
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await wb.xlsx.writeFile(outPath);
  console.log(`\nSaved: ${outPath}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
