/**
 * Short usage summary of PlaceIntern (counts + percentages).
 *
 * READ-ONLY: never writes to the database. Prints aggregate numbers only (no student identities).
 *
 * Definitions (mirror the Report Builder "College-wise Compliance Summary",
 * report-generator.service.ts -> generateCollegeWiseSummaryReport):
 *   - Total students      : students whose user account is active (use --include-inactive for all)
 *   - Profile complete    : all 15 STUDENT_PROFILE_FIELDS filled (name, email, phone, dob, gender, category,
 *                           admissionType, parentName, parentContact, address, city, tehsil, district,
 *                           state, pinCode; the profile photo is optional). Partial = 1-14 filled, not started = 0.
 *   - Has internship      : student has at least one application that is not soft-deleted and not WITHDRAWN.
 *                           Self-identified = isSelfIdentified; State opportunity = has opportunityId.
 *   - State-opportunity applicants by branch : distinct students with a state-opportunity application,
 *                           grouped by course/branch (% = of that branch's students).
 *   - Mentor assigned     : student has an active MentorAssignment.
 *
 * Usage:
 *   ts-node scripts/placeintern-usage-summary.ts
 *   ts-node scripts/placeintern-usage-summary.ts --institution-id=<uuid> --include-inactive
 *   ts-node scripts/placeintern-usage-summary.ts --docx                 (writes reports/placeintern-usage-summary-YYYYMMDD.docx)
 *   ts-node scripts/placeintern-usage-summary.ts --docx=path/to/file.docx --json=path/to/data.json --days=7
 */

import 'dotenv/config';
import { mkdirSync, writeFileSync } from 'fs';
import { dirname } from 'path';
import {
  AlignmentType, BorderStyle, Document, Footer, Packer, PageNumber, Paragraph, ShadingType, Table, TableCell, TableRow, TextRun, WidthType,
} from 'docx';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { Prisma, PrismaClient } from '../src/generated/prisma/client';
import { STUDENT_PROFILE_FIELDS } from '../src/domain/report/builder/constants/student-profile-fields';

const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];
const flag = (name: string) => process.argv.includes(`--${name}`);

const isFilled = (v: unknown) => v !== null && v !== undefined && String(v).trim() !== '';
const pct = (n: number, d: number) => (d > 0 ? `${((n / d) * 100).toFixed(1)}%` : '0.0%');
const t0 = Date.now();
const log = (m: string) => console.error(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`);
const line = (label: string, n: number, d: number) =>
  console.log(`  ${label.padEnd(46)} ${String(n).padStart(7)}   ${pct(n, d).padStart(7)}`);

async function main() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set in environment.');
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    // DB is often reached through a high-latency SSH tunnel (plink -L 5432:...): new connections and
    // round trips are slow, so allow generous timeouts, keep connections alive and cap the pool.
    max: 5,
    connectionTimeoutMillis: 90000,
    query_timeout: 300000,
    keepAlive: true,
  });
  pool.on('error', (e) => log(`Pool error: ${e.message}`));
  try {
    log(`Connecting to ${new URL(process.env.DATABASE_URL).host} ...`);
    await pool.query('SELECT 1');
    log('Connected.');
  } catch (e: any) {
    await pool.end().catch(() => {});
    throw new Error(`Database connection failed (90s timeout): ${e.message}`);
  }
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) } as any);

  try {
    const institutionId = arg('institution-id');
    const studentWhere: any = {};
    if (institutionId) studentWhere.institutionId = institutionId;
    if (!flag('include-inactive')) studentWhere.user = { active: true };

    // ---- Daily-active-user window (IST) ----
    const days = Math.max(1, parseInt(arg('days') ?? '7', 10) || 7);
    const ROLES = ['STUDENT', 'TEACHER', 'FACULTY_COORDINATOR'] as const;
    const IST_MS = 5.5 * 60 * 60 * 1000;
    const istDay = (d: Date) => new Date(d.getTime() + IST_MS).toISOString().slice(0, 10);
    const since = new Date(Date.now() - (days - 1) * 86400000);
    since.setTime(new Date(`${istDay(since)}T00:00:00+05:30`).getTime());

    // All queries are independent, so run them concurrently (pool handles up to 10 connections).
    log('Loading students, applications, opportunities, user counts and logins in parallel ...');
    const timed = <T>(label: string, p: Promise<T>) => p.then((r) => (log(`  ${label} done`), r));
    const [students, apps, oppBranches, roleCounts, loginRows] = await Promise.all([
      timed('students', prisma.student.findMany({
      where: studentWhere,
      select: {
        id: true,
        gender: true,
        category: true,
        admissionType: true,
        parentName: true,
        parentContact: true,
        address: true,
        city: true,
        tehsil: true,
        district: true,
        state: true,
        pinCode: true,
        user: { select: { name: true, email: true, phoneNo: true, dob: true, branchName: true } },
        branch: { select: { name: true } },
        Institution: { select: { name: true, code: true } },
        mentorAssignments: { where: { isActive: true }, select: { id: true }, take: 1 },
      },
    })),
      timed('applications', prisma.internshipApplication.findMany({
      where: { student: studentWhere, deletedAt: null, status: { not: 'WITHDRAWN' } },
      select: {
        studentId: true,
        isSelfIdentified: true,
        opportunityId: true,
        status: true,
        isSelected: true,
        isActive: true,
        internshipType: true,
        stipend: true,
      },
    })),
      timed('opportunities', prisma.opportunityBranch.findMany({
        where: { opportunity: { isDeleted: false, status: 'OPEN' } },
        select: { opportunityId: true, branchId: true, positions: true, approvedCount: true, branch: { select: { name: true } } },
      })),
      timed('role counts', prisma.user.groupBy({
        by: ['role'],
        where: { role: { in: [...ROLES] }, active: true, ...(institutionId ? { institutionId } : {}) },
        _count: { _all: true },
      })),
      // Distinct users per IST day per role, aggregated in the database (no raw login rows transferred).
      timed('logins', prisma.$queryRaw<{ d: string; r: string; n: number }[]>(Prisma.sql`
        SELECT to_char(("timestamp" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS d,
               "userRole"::text AS r,
               COUNT(DISTINCT "userId")::int AS n
        FROM "AuditLog"
        WHERE action = 'USER_LOGIN'
          AND "timestamp" >= ${since}
          AND "userRole"::text IN (${Prisma.join([...ROLES])})
          AND "userId" IS NOT NULL
          ${institutionId ? Prisma.sql`AND "institutionId" = ${institutionId}` : Prisma.empty}
        GROUP BY 1, 2`)),
    ]);
    log(`Loaded ${students.length} students, ${apps.length} applications. Computing summary ...`);
    // State-opportunity applications that are still active (isActive) - "selected" = isSelected or
    // status SELECTED/APPROVED/JOINED/COMPLETED (opportunity approval sets APPROVED + isSelected).
    const stateActive = apps.filter((a) => !a.isSelfIdentified && a.opportunityId && a.isActive);
    const SELECTED_STATUSES = ['SELECTED', 'APPROVED', 'JOINED', 'COMPLETED'];
    const stateSelected = stateActive.filter((a) => a.isSelected || SELECTED_STATUSES.includes(a.status));
    const stateByStatus = new Map<string, number>();
    for (const a of stateActive) stateByStatus.set(a.status, (stateByStatus.get(a.status) ?? 0) + 1);
    const selectedStudents = new Set(stateSelected.map((a) => a.studentId)).size;

    // Stipend (per application): WITH_STIPEND count; amounts parsed from the free-text monthly stipend.
    const stipendStats = (list: typeof apps) => {
      const withStipend = list.filter((a) => a.internshipType === 'WITH_STIPEND');
      const amounts = withStipend
        .map((a) => parseFloat(String(a.stipend ?? '').replace(/[^0-9.]/g, '')))
        .filter((n) => Number.isFinite(n) && n > 0)
        .sort((x, y) => x - y);
      const avg = amounts.length ? amounts.reduce((x, y) => x + y, 0) / amounts.length : 0;
      const median = amounts.length ? amounts[Math.floor(amounts.length / 2)] : 0;
      return { total: list.length, withStipend: withStipend.length, withAmount: amounts.length, avg, median };
    };

    const kinds = new Map<string, { self: boolean; state: boolean }>();
    for (const a of apps) {
      const kind = a.isSelfIdentified ? 'self' : a.opportunityId ? 'state' : null;
      if (!kind) continue;
      const k = kinds.get(a.studentId) ?? { self: false, state: false };
      k[kind] = true;
      kinds.set(a.studentId, k);
    }

    const branchOf = new Map(students.map((s) => [s.id, s.branch?.name || s.user?.branchName || 'Unknown']));
    const total = students.length;
    let complete = 0, partial = 0, notStarted = 0, mentor = 0;
    let anyIntern = 0, self = 0, state = 0, both = 0;
    const byBranch = new Map<string, { total: number; state: number }>();
    const mentorPendingByCollege = new Map<string, number>();
    // College-wise pending work: students with an incomplete profile / without any internship.
    const byCollege = new Map<string, { total: number; profilePending: number; noIntern: number }>();

    for (const s of students) {
      const v = [
        s.user?.name, s.user?.email, s.user?.phoneNo, s.user?.dob, s.gender, s.category, s.admissionType,
        s.parentName, s.parentContact, s.address, s.city, s.tehsil, s.district, s.state, s.pinCode,
      ];
      if (v.length !== STUDENT_PROFILE_FIELDS.length) throw new Error('Profile field list out of sync with report builder');
      const filled = v.filter(isFilled).length;
      if (filled === v.length) complete++;
      else if (filled > 0) partial++;
      else notStarted++;

      if (s.mentorAssignments.length > 0) mentor++;
      else {
        const c = s.Institution ? `${s.Institution.name}${s.Institution.code ? ` (${s.Institution.code})` : ''}` : 'Unknown college';
        mentorPendingByCollege.set(c, (mentorPendingByCollege.get(c) ?? 0) + 1);
      }

      const k = kinds.get(s.id);
      const collegeName = s.Institution ? `${s.Institution.name}${s.Institution.code ? ` (${s.Institution.code})` : ''}` : 'Unknown college';
      const col = byCollege.get(collegeName) ?? { total: 0, profilePending: 0, noIntern: 0 };
      col.total++;
      if (filled < v.length) col.profilePending++;
      if (!k) col.noIntern++;
      byCollege.set(collegeName, col);
      if (k) {
        anyIntern++;
        if (k.self) self++;
        if (k.state) state++;
        if (k.self && k.state) both++;
      }

      const branch = s.branch?.name || s.user?.branchName || 'Unknown';
      const b = byBranch.get(branch) ?? { total: 0, state: 0 };
      b.total++;
      if (k?.state) b.state++;
      byBranch.set(branch, b);
    }

    console.log('\n=== PlaceIntern Usage Summary ===');
    console.log(`Scope: ${flag('include-inactive') ? 'all' : 'active'} students${institutionId ? ` of institution ${institutionId}` : ''}\n`);
    console.log(`  ${'Total students'.padEnd(46)} ${String(total).padStart(7)}`);

    console.log('\nProfile completion (15 fields; profile photo is optional)');
    line('Complete', complete, total);
    line('Partial', partial, total);
    line('Not started', notStarted, total);

    const collegeRows = [...byCollege.entries()]
      .map(([college, c]) => ({ college, ...c }))
      .sort((a, b) => b.profilePending - a.profilePending || b.noIntern - a.noIntern || a.college.localeCompare(b.college));
    console.log('\nCollege-wise profile completion and internships (students / profile pending / no internship)');
    for (const c of collegeRows) {
      console.log(`  ${c.college.slice(0, 54).padEnd(54)} ${String(c.total).padStart(6)} ${String(c.profilePending).padStart(8)} ${pct(c.profilePending, c.total).padStart(7)} ${String(c.noIntern).padStart(8)} ${pct(c.noIntern, c.total).padStart(7)}`);
    }

    console.log('\nInternship (applications excl. withdrawn/deleted)');
    line('Students with any internship', anyIntern, total);
    line('  Self-identified', self, total);
    line('  State opportunity', state, total);
    line('  Both', both, total);
    line('No internship yet', total - anyIntern, total);

    console.log('\nState-opportunity applicants by course/branch (% of branch students)');
    const rows = [...byBranch.entries()].sort((a, b) => b[1].state - a[1].state || a[0].localeCompare(b[0]));
    for (const [name, b] of rows) {
      console.log(`  ${name.slice(0, 40).padEnd(40)} ${String(b.state).padStart(6)} / ${String(b.total).padEnd(6)} ${pct(b.state, b.total).padStart(7)}`);
    }

    console.log('\nMentor assignment');
    line('Mentor assigned', mentor, total);
    line('Mentor not assigned', total - mentor, total);
    if (mentorPendingByCollege.size) {
      console.log('\n  Colleges with mentor assignment pending (students without mentor)');
      for (const [c, n] of [...mentorPendingByCollege.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))) {
        console.log(`    ${c.slice(0, 60).padEnd(60)} ${String(n).padStart(5)}`);
      }
    }

    console.log('\nState opportunity - active applications');
    console.log(`  ${'Active applications'.padEnd(46)} ${String(stateActive.length).padStart(7)}`);
    for (const [st, n] of [...stateByStatus.entries()].sort((a, b) => b[1] - a[1])) line(`  ${st}`, n, stateActive.length);
    line('Selected (selected/approved/joined/completed)', stateSelected.length, stateActive.length);
    line('Distinct students selected (% of all students)', selectedStudents, total);

    // ---- Course-wise opportunity table: available (OPEN, not deleted) opportunities vs applications vs selected ----
    type Row = { opps: Set<string>; seats: number; filled: number; applied: number; selected: number };
    const courseRows = new Map<string, Row>();
    const getRow = (name: string) => {
      let r = courseRows.get(name);
      if (!r) courseRows.set(name, (r = { opps: new Set(), seats: 0, filled: 0, applied: 0, selected: 0 }));
      return r;
    };
    for (const ob of oppBranches) {
      const r = getRow(ob.branch?.name ?? 'Unknown');
      r.opps.add(ob.opportunityId);
      r.seats += ob.positions;
      r.filled += ob.approvedCount;
    }
    for (const a of stateActive) {
      const r = getRow(branchOf.get(a.studentId) ?? 'Unknown');
      r.applied++;
      if (a.isSelected || SELECTED_STATUSES.includes(a.status)) r.selected++;
    }
    const allOpps = new Set(oppBranches.map((o) => o.opportunityId));
    const th = ['Course / Branch', 'Opportunities', 'Seats', 'Applications', 'Selected', 'Seats left'];
    const w = [42, 14, 8, 13, 10, 11];
    const fmt = (c: (string | number)[]) => '  ' + c.map((v, i) => (i === 0 ? String(v).slice(0, w[0]).padEnd(w[0]) : String(v).padStart(w[i]))).join('');
    console.log('\nState opportunity by course/branch (available = OPEN & not deleted)');
    console.log(fmt(th));
    console.log('  ' + '-'.repeat(w.reduce((x, y) => x + y, 0)));
    const sorted = [...courseRows.entries()].sort((a, b) => b[1].seats - a[1].seats || a[0].localeCompare(b[0]));
    let tSeats = 0, tApplied = 0, tSelected = 0;
    for (const [name, r] of sorted) {
      tSeats += r.seats; tApplied += r.applied; tSelected += r.selected;
      console.log(fmt([name, r.opps.size, r.seats, r.applied, r.selected, Math.max(0, r.seats - r.filled)]));
    }
    console.log('  ' + '-'.repeat(w.reduce((x, y) => x + y, 0)));
    console.log(fmt(['TOTAL', allOpps.size, tSeats, tApplied, tSelected, sorted.reduce((x, [, r]) => x + Math.max(0, r.seats - r.filled), 0)]));
    console.log('  Note: Opportunities/Seats are per course (one opportunity can list several courses, so rows do not add up to the distinct total).');
    console.log('        Applications/Selected = active state applications by the student\'s course.');

    console.log('\nStipend (per application; amounts parsed from monthly stipend text)');
    for (const [label, list] of [
      ['All internships', apps],
      ['Self-identified', apps.filter((a) => a.isSelfIdentified)],
      ['State opportunity', apps.filter((a) => !a.isSelfIdentified && a.opportunityId)],
    ] as const) {
      const st = stipendStats(list as typeof apps);
      line(`${label}: with stipend`, st.withStipend, st.total);
      console.log(`      amount known for ${st.withAmount}; avg ${st.avg.toFixed(0)}, median ${st.median.toFixed(0)}`);
    }
    // ---- Daily active users by role (from the aggregated login query above) ----
    const roleTotals = new Map<string, number>(ROLES.map((r) => [r, 0]));
    for (const rc of roleCounts) roleTotals.set(rc.role, rc._count._all);
    const perDay = new Map<string, Record<string, number>>();
    for (const l of loginRows) {
      const rec = perDay.get(l.d) ?? Object.fromEntries(ROLES.map((r) => [r, 0]));
      rec[l.r] = l.n;
      perDay.set(l.d, rec);
    }
    log('Daily active users computed.');

    console.log(`\nDaily active users by role (distinct logins per day, last ${days} days, IST)`);
    console.log(
      `  ${'Date'.padEnd(12)}${ROLES.map((r) => (r === 'FACULTY_COORDINATOR' ? 'COORDINATOR' : r).padStart(18)).join('')}`,
    );
    for (let i = 0; i < days; i++) {
      const d = istDay(new Date(Date.now() - i * 86400000));
      const rec = perDay.get(d);
      const cells = ROLES.map((r) => {
        const n = rec ? rec[r] : 0;
        return `${n} (${pct(n, roleTotals.get(r) ?? 0)})`.padStart(18);
      });
      console.log(`  ${d.padEnd(12)}${cells.join('')}`);
    }
    console.log(
      `  ${'Active users'.padEnd(12)}${ROLES.map((r) => String(roleTotals.get(r) ?? 0).padStart(18)).join('')}   (% = of active users in role)`,
    );
    console.log('');

    log('Done.');
    // ---- Optional exports (JSON and/or Word) built from one data object ----
    const jsonPath = arg('json');
    const docxFlag = flag('docx') || process.argv.some((x) => x.startsWith('--docx='));
    if (jsonPath || docxFlag) {
      const dayRows = Array.from({ length: days }, (_, i) => {
        const d = istDay(new Date(Date.now() - i * 86400000));
        const rec = perDay.get(d);
        return { date: d, ...Object.fromEntries(ROLES.map((r) => [r, rec ? rec[r] : 0])) } as Record<string, any>;
      });
      const stip = (list: typeof apps) => stipendStats(list);
      const data: ReportData = {
        generatedAt: new Date().toISOString(),
        scope: `${flag('include-inactive') ? 'all' : 'active'} students${institutionId ? ` of institution ${institutionId}` : ''}`,
        total, profile: { complete, partial, notStarted },
        internship: { any: anyIntern, self, state, both, none: total - anyIntern },
        stateByBranch: rows.map(([name, b]) => ({ name, applicants: b.state, students: b.total })),
        mentor: { assigned: mentor, notAssigned: total - mentor },
        mentorPending: [...mentorPendingByCollege.entries()].map(([college, n]) => ({ college, n })),
        collegePending: collegeRows,
        stateActive: { total: stateActive.length, byStatus: Object.fromEntries(stateByStatus), selected: stateSelected.length, selectedStudents },
        courseTable: sorted.map(([name, r]) => ({ name, opportunities: r.opps.size, seats: r.seats, applications: r.applied, selected: r.selected, seatsLeft: Math.max(0, r.seats - r.filled) })),
        courseTotals: { opportunities: allOpps.size, seats: tSeats, applications: tApplied, selected: tSelected },
        stipend: {
          all: stip(apps),
          self: stip(apps.filter((a) => a.isSelfIdentified)),
          state: stip(apps.filter((a) => !a.isSelfIdentified && a.opportunityId)),
        },
        dau: { days, roleTotals: Object.fromEntries(roleTotals), rows: dayRows },
      };
      if (jsonPath) {
        writeFileSync(jsonPath, JSON.stringify(data, null, 2));
        console.log(`JSON written to ${jsonPath}`);
      }
      if (docxFlag) {
        const ymd = istDay(new Date()).replace(/-/g, '');
        const docxPath = arg('docx') || `reports/placeintern-usage-summary-${ymd}.docx`;
        mkdirSync(dirname(docxPath), { recursive: true });
        writeFileSync(docxPath, await buildDocx(data));
        console.log(`Word report written to ${docxPath}`);
      }
    }
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
}

// ---------------------------------------------------------------------------------------------
// Word report
// ---------------------------------------------------------------------------------------------
type ReportData = {
  generatedAt: string; scope: string; total: number;
  profile: { complete: number; partial: number; notStarted: number };
  internship: { any: number; self: number; state: number; both: number; none: number };
  stateByBranch: { name: string; applicants: number; students: number }[];
  mentor: { assigned: number; notAssigned: number };
  mentorPending: { college: string; n: number }[];
  collegePending: { college: string; total: number; profilePending: number; noIntern: number }[];
  stateActive: { total: number; byStatus: Record<string, number>; selected: number; selectedStudents: number };
  courseTable: { name: string; opportunities: number; seats: number; applications: number; selected: number; seatsLeft: number }[];
  courseTotals: { opportunities: number; seats: number; applications: number; selected: number };
  stipend: Record<'all' | 'self' | 'state', { total: number; withStipend: number; withAmount: number; avg: number; median: number }>;
  dau: { days: number; roleTotals: Record<string, number>; rows: Record<string, any>[] };
};

async function buildDocx(d: ReportData): Promise<Buffer> {
  // Layout mirrors the earlier manual reports (e.g. placeintern-usage-summary-20261212.docx):
  // US Letter, 1" margins (9360 DXA content width), navy header rows, zebra rows, shaded total rows.
  const FONT = 'Calibri';
  const NAVY = '1F3864', ZEBRA = 'F2F2F2', TOTAL = 'D9E2F3', GRID = 'BFBFBF', MUTED = '595959';
  const W = 9360;
  const num = (n: number) => n.toLocaleString('en-IN');
  const T = d.total;
  const pc = (n: number, den: number) => pct(n, den);

  type Run = { bold?: boolean; italics?: boolean; size?: number; color?: string };
  const run = (t: string, o: Run = {}) => new TextRun({ text: t, font: FONT, size: o.size ?? 20, bold: o.bold, italics: o.italics, color: o.color });
  const h1 = (t: string) => new Paragraph({ style: 'Heading1', children: [new TextRun(t)] });
  const h2 = (t: string) => new Paragraph({ style: 'Heading2', children: [new TextRun(t)] });
  const blank = () => new Paragraph({ children: [] });
  const intro = (t: string) => new Paragraph({ spacing: { after: 120 }, children: [run(t, { size: 20 })] });
  const note = (t: string) => new Paragraph({ spacing: { before: 80, after: 160 }, children: [run(t, { italics: true, size: 18, color: MUTED })] });

  const cellBorder = { style: BorderStyle.SINGLE, size: 4, color: GRID };
  const cellBorders = { top: cellBorder, bottom: cellBorder, left: cellBorder, right: cellBorder };
  const cell = (t: string, w: number, i: number, o: { header?: boolean; fill?: string; bold?: boolean }) =>
    new TableCell({
      width: { size: w, type: WidthType.DXA },
      borders: cellBorders,
      shading: o.fill ? { type: ShadingType.CLEAR, color: 'auto', fill: o.fill } : undefined,
      margins: { top: 70, bottom: 70, left: 110, right: 110 },
      children: [new Paragraph({
        alignment: i === 0 ? AlignmentType.LEFT : AlignmentType.CENTER,
        children: [run(t, { bold: o.header || o.bold || false, color: o.header ? 'FFFFFF' : undefined })],
      })],
    });
  // hasTotal: the last body row is a shaded, bold total row
  const table = (head: string[], body: (string | number)[][], widths: number[], hasTotal = false) =>
    new Table({
      width: { size: W, type: WidthType.DXA },
      columnWidths: widths,
      rows: [
        new TableRow({ tableHeader: true, children: head.map((c, i) => cell(c, widths[i], i, { header: true, fill: NAVY })) }),
        ...body.map((r, ri) => {
          const isTotal = hasTotal && ri === body.length - 1;
          const fill = isTotal ? TOTAL : ri % 2 === 1 ? ZEBRA : undefined;
          return new TableRow({ children: r.map((c, i) => cell(String(c), widths[i], i, { fill, bold: isTotal })) });
        }),
      ],
    });

  const three = [5160, 2000, 2200];
  const withTotal = d.profile.complete + d.profile.partial + d.profile.notStarted;
  const niceStatus = (st: string) => st.replace(/_/g, ' ');
  const generated = new Date(d.generatedAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' });
  const scopeText = d.scope;

  const stipLabel = { all: 'All internships', self: 'Self-identified', state: 'State opportunity' } as const;
  const stipRows = (['all', 'self', 'state'] as const).map((k) => {
    const s = d.stipend[k];
    return [stipLabel[k], num(s.total), num(s.withStipend), pc(s.withStipend, s.total), `Rs ${num(Math.round(s.avg))}`, `Rs ${num(Math.round(s.median))}`];
  });

  const ROLE_LABEL: Record<string, string> = { STUDENT: 'Students', TEACHER: 'Teachers', FACULTY_COORDINATOR: 'Faculty Coordinators' };
  const roles = Object.keys(d.dau.roleTotals);
  const dauFirst = 2460, dauRest = Math.floor((W - dauFirst) / roles.length);
  const dauWidths = [dauFirst, ...roles.map((_, i) => (i === roles.length - 1 ? W - dauFirst - dauRest * (roles.length - 1) : dauRest))];

  const courseSeatsLeft = d.courseTable.reduce((x, c) => x + c.seatsLeft, 0);

  const doc = new Document({
    creator: 'PlaceIntern',
    title: 'PlaceIntern Usage Summary',
    styles: {
      default: { document: { run: { font: FONT, size: 22 } } },
      paragraphStyles: [
        { id: 'Title', name: 'Title', basedOn: 'Normal', quickFormat: true, run: { font: FONT, bold: true, color: NAVY, size: 48 }, paragraph: { keepNext: true, spacing: { before: 0, after: 80 } } },
        { id: 'Heading1', name: 'heading 1', basedOn: 'Normal', next: 'Normal', quickFormat: true, run: { font: FONT, bold: true, color: NAVY, size: 30 }, paragraph: { keepNext: true, spacing: { before: 360, after: 140 }, outlineLevel: 0 } },
        { id: 'Heading2', name: 'heading 2', basedOn: 'Normal', next: 'Normal', quickFormat: true, run: { font: FONT, bold: true, color: '2F5496', size: 24 }, paragraph: { keepNext: true, spacing: { before: 200, after: 100 }, outlineLevel: 1 } },
      ],
    },
    sections: [{
      properties: { page: { size: { width: 12240, height: 15840 }, margin: { top: 1440, right: 1440, bottom: 1440, left: 1440 } } },
      footers: {
        default: new Footer({
          children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [
            new TextRun({ font: FONT, size: 18, color: '7F7F7F', children: ['PlaceIntern Usage Summary  |  Page ', PageNumber.CURRENT] }),
          ] })],
        }),
      },
      children: [
        new Paragraph({ style: 'Title', children: [new TextRun('PlaceIntern Usage Summary')] }),
        new Paragraph({
          spacing: { after: 240 },
          border: { bottom: { style: BorderStyle.SINGLE, size: 8, space: 6, color: NAVY } },
          children: [run(`Vibha  |  Generated ${generated}  |  Scope: ${scopeText}`, { color: MUTED })],
        }),

        h1('1. Key Figures at a Glance'),
        table(['Metric', 'Count', '% of students'], [
          [`Total students (${d.scope.startsWith('all') ? 'all' : 'active'})`, num(T), '100%'],
          ['Profile complete (all 15 fields)', num(d.profile.complete), pc(d.profile.complete, T)],
          ['Have an internship (self-identified or state)', num(d.internship.any), pc(d.internship.any, T)],
          ['Selected in a state opportunity', num(d.stateActive.selectedStudents), pc(d.stateActive.selectedStudents, T)],
          ['Mentor assigned', num(d.mentor.assigned), pc(d.mentor.assigned, T)],
        ], three),
        blank(),

        h1('2. Profile Completion'),
        intro('A profile is complete when all 15 profile fields are filled (name, email, phone, date of birth, gender, category, admission type, parent name and contact, address, city, tehsil, district, state and pin code). The profile photo is optional and not counted.'),
        table(['Status', 'Students', '% of students'], [
          ['Complete', num(d.profile.complete), pc(d.profile.complete, T)],
          ['Partial', num(d.profile.partial), pc(d.profile.partial, T)],
          ['Not started', num(d.profile.notStarted), pc(d.profile.notStarted, T)],
          ['Total', num(withTotal), '100%'],
        ], three, true),
        ...(d.collegePending.length ? [
          blank(),
          h2('College-wise profile completion and internships'),
          table(['College', 'Students', 'Profile pending', '%', 'No internship', '%'], [
            ...d.collegePending.map((c) => [c.college, num(c.total), num(c.profilePending), pc(c.profilePending, c.total), num(c.noIntern), pc(c.noIntern, c.total)]),
            ['Total', num(d.collegePending.reduce((x, c) => x + c.total, 0)), num(d.collegePending.reduce((x, c) => x + c.profilePending, 0)), '', num(d.collegePending.reduce((x, c) => x + c.noIntern, 0)), ''],
          ], [3660, 1000, 1300, 900, 1300, 1200], true),
          note('All colleges, sorted by most pending profiles; the totals match the overall student count. Profile pending = profile not fully complete (all 15 fields). "No internship" counts students at that college with no active self-identified or state-opportunity internship application.'),
        ] : []),

        h1('3. Internship Status'),
        intro('Counts students with at least one internship application that is not withdrawn or deleted.'),
        table(['Category', 'Students', '% of students'], [
          ['Students with any internship', num(d.internship.any), pc(d.internship.any, T)],
          ['    Self-identified', num(d.internship.self), pc(d.internship.self, T)],
          ['    State opportunity', num(d.internship.state), pc(d.internship.state, T)],
          ['    Both', num(d.internship.both), pc(d.internship.both, T)],
          ['No internship yet', num(d.internship.none), pc(d.internship.none, T)],
        ], three),
        blank(),
        h2('State-opportunity applicants by course'),
        table(['Course / Branch', 'Applicants', 'Students', '% of branch'],
          d.stateByBranch.map((b) => [b.name, num(b.applicants), num(b.students), pc(b.applicants, b.students)]), [4260, 1700, 1700, 1700]),

        h1('4. State Opportunities'),
        h2('Opportunities, applications and selections by course'),
        table(['Course / Branch', 'Opportunities', 'Seats', 'Applications', 'Selected', 'Seats left'], [
          ...d.courseTable.map((c) => [c.name, num(c.opportunities), num(c.seats), num(c.applications), num(c.selected), num(c.seatsLeft)]),
          ['Total', num(d.courseTotals.opportunities), num(d.courseTotals.seats), num(d.courseTotals.applications), num(d.courseTotals.selected), num(courseSeatsLeft)],
        ], [3060, 1300, 1000, 1400, 1200, 1400], true),
        note("Available = opportunities with status OPEN and not deleted. One opportunity can list several courses, so the course rows add up to more than the distinct total. Applications and Selected are active state-opportunity applications by the student's course."),
        h2('Active applications by status'),
        table(['Status', 'Applications', '% of active'], [
          ...Object.entries(d.stateActive.byStatus).sort((a, b) => b[1] - a[1]).map(([st, n]) => [niceStatus(st), num(n), pc(n, d.stateActive.total)]),
          ['Total active', num(d.stateActive.total), '100%'],
        ], three, true),
        note(`Selected = status selected, approved, joined or completed. ${num(d.stateActive.selected)} applications (${num(d.stateActive.selectedStudents)} students) are selected.`),

        h1('5. Mentor Assignment'),
        table(['Status', 'Students', '% of students'], [
          ['Mentor assigned', num(d.mentor.assigned), pc(d.mentor.assigned, T)],
          ['Mentor not assigned', num(d.mentor.notAssigned), pc(d.mentor.notAssigned, T)],
        ], three),
        ...(d.mentorPending.length ? [
          blank(),
          h2('Colleges with mentor assignment pending'),
          table(['College', 'Students without mentor'],
            [...d.mentorPending].sort((a, b) => b.n - a.n || a.college.localeCompare(b.college)).map((m) => [m.college, num(m.n)]), [6860, 2500]),
        ] : []),

        h1('6. Stipend'),
        table(['Internship type', 'Applications', 'With stipend', '%', 'Avg / month', 'Median / month'], stipRows, [2560, 1300, 1300, 1000, 1600, 1600]),
        note("Amounts are parsed from the monthly stipend text on the application. For state opportunities the stipend is stored on the opportunity (and per course), not on the student's application, so the state figure is unreliable."),

        h1('7. Daily Active Users by Role'),
        intro(`Distinct users with at least one successful login per day (IST), last ${d.dau.days} days. Percentages are of all active users in the role.`),
        table(['Date', ...roles.map((r) => ROLE_LABEL[r] ?? r)], [
          ...d.dau.rows.map((r) => [r.date, ...roles.map((role) => `${num(r[role])} (${pc(r[role], d.dau.roleTotals[role] ?? 0)})`)]),
          ['Active users in role', ...roles.map((r) => num(d.dau.roleTotals[r] ?? 0))],
        ], dauWidths, true),
        note("Today's figures are partial. Users already signed in with an open session are not counted again, so these are lower bounds of real usage."),
      ],
    }],
  });
  return Packer.toBuffer(doc);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
