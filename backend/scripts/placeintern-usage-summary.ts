/**
 * Short usage summary of PlaceIntern (counts + percentages).
 *
 * READ-ONLY: never writes to the database. Prints aggregate numbers only (no student identities).
 *
 * Definitions (mirror the Report Builder "College-wise Compliance Summary",
 * report-generator.service.ts -> generateCollegeWiseSummaryReport):
 *   - Total students      : students whose user account is active (use --include-inactive for all)
 *   - Profile complete    : all 16 STUDENT_PROFILE_FIELDS filled (name, email, phone, dob, gender, category,
 *                           admissionType, parentName, parentContact, address, city, tehsil, district,
 *                           state, pinCode, profileImage). Partial = 1-15 filled, not started = 0.
 *   - Has internship      : student has at least one application that is not soft-deleted and not WITHDRAWN.
 *                           Self-identified = isSelfIdentified; State opportunity = has opportunityId.
 *   - State-opportunity applicants by branch : distinct students with a state-opportunity application,
 *                           grouped by course/branch (% = of that branch's students).
 *   - Mentor assigned     : student has an active MentorAssignment.
 *
 * Usage:
 *   ts-node scripts/placeintern-usage-summary.ts
 *   ts-node scripts/placeintern-usage-summary.ts --institution-id=<uuid> --include-inactive
 */

import 'dotenv/config';
import { writeFileSync } from 'fs';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client';
import { STUDENT_PROFILE_FIELDS } from '../src/domain/report/builder/constants/student-profile-fields';

const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];
const flag = (name: string) => process.argv.includes(`--${name}`);

const isFilled = (v: unknown) => v !== null && v !== undefined && String(v).trim() !== '';
const pct = (n: number, d: number) => (d > 0 ? `${((n / d) * 100).toFixed(1)}%` : '0.0%');
const line = (label: string, n: number, d: number) =>
  console.log(`  ${label.padEnd(46)} ${String(n).padStart(7)}   ${pct(n, d).padStart(7)}`);

async function main() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set in environment.');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) } as any);

  try {
    const institutionId = arg('institution-id');
    const studentWhere: any = {};
    if (institutionId) studentWhere.institutionId = institutionId;
    if (!flag('include-inactive')) studentWhere.user = { active: true };

    const students = await prisma.student.findMany({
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
        profileImage: true,
        user: { select: { name: true, email: true, phoneNo: true, dob: true, branchName: true } },
        branch: { select: { name: true } },
        Institution: { select: { name: true, code: true } },
        mentorAssignments: { where: { isActive: true }, select: { id: true }, take: 1 },
      },
    });

    const apps = await prisma.internshipApplication.findMany({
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
        student: { select: { branchId: true, branch: { select: { name: true } }, user: { select: { branchName: true } } } },
      },
    });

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

    const total = students.length;
    let complete = 0, partial = 0, notStarted = 0, mentor = 0;
    let anyIntern = 0, self = 0, state = 0, both = 0;
    const byBranch = new Map<string, { total: number; state: number }>();
    const mentorPendingByCollege = new Map<string, number>();

    for (const s of students) {
      const v = [
        s.user?.name, s.user?.email, s.user?.phoneNo, s.user?.dob, s.gender, s.category, s.admissionType,
        s.parentName, s.parentContact, s.address, s.city, s.tehsil, s.district, s.state, s.pinCode, s.profileImage,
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

    console.log('\nProfile completion (16 fields)');
    line('Complete', complete, total);
    line('Partial', partial, total);
    line('Not started', notStarted, total);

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
    const oppBranches = await prisma.opportunityBranch.findMany({
      where: { opportunity: { isDeleted: false, status: 'OPEN' } },
      select: { opportunityId: true, branchId: true, positions: true, approvedCount: true, branch: { select: { name: true } } },
    });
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
      const r = getRow(a.student?.branch?.name || a.student?.user?.branchName || 'Unknown');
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
    // ---- Daily active users by role (distinct users with a successful login per day, IST) ----
    // Source: AuditLog USER_LOGIN events (same source as the admin login analytics).
    const days = Math.max(1, parseInt(arg('days') ?? '7', 10) || 7);
    const ROLES = ['STUDENT', 'TEACHER', 'FACULTY_COORDINATOR'] as const;
    const IST_MS = 5.5 * 60 * 60 * 1000;
    const istDay = (d: Date) => new Date(d.getTime() + IST_MS).toISOString().slice(0, 10);
    const since = new Date(Date.now() - (days - 1) * 86400000);
    since.setTime(new Date(`${istDay(since)}T00:00:00+05:30`).getTime());

    const roleTotals = new Map<string, number>();
    for (const r of ROLES) {
      roleTotals.set(
        r,
        await prisma.user.count({
          where: { role: r, active: true, ...(institutionId ? { institutionId } : {}) },
        }),
      );
    }
    const logins = await prisma.auditLog.findMany({
      where: {
        action: 'USER_LOGIN',
        timestamp: { gte: since },
        userRole: { in: [...ROLES] },
        userId: { not: null },
        ...(institutionId ? { institutionId } : {}),
      },
      select: { userId: true, userRole: true, timestamp: true },
    });
    const perDay = new Map<string, Record<string, Set<string>>>();
    for (const l of logins) {
      const d = istDay(l.timestamp);
      const rec = perDay.get(d) ?? Object.fromEntries(ROLES.map((r) => [r, new Set<string>()]));
      rec[l.userRole].add(l.userId as string);
      perDay.set(d, rec);
    }

    console.log(`\nDaily active users by role (distinct logins per day, last ${days} days, IST)`);
    console.log(
      `  ${'Date'.padEnd(12)}${ROLES.map((r) => (r === 'FACULTY_COORDINATOR' ? 'COORDINATOR' : r).padStart(18)).join('')}`,
    );
    for (let i = 0; i < days; i++) {
      const d = istDay(new Date(Date.now() - i * 86400000));
      const rec = perDay.get(d);
      const cells = ROLES.map((r) => {
        const n = rec ? rec[r].size : 0;
        return `${n} (${pct(n, roleTotals.get(r) ?? 0)})`.padStart(18);
      });
      console.log(`  ${d.padEnd(12)}${cells.join('')}`);
    }
    console.log(
      `  ${'Active users'.padEnd(12)}${ROLES.map((r) => String(roleTotals.get(r) ?? 0).padStart(18)).join('')}   (% = of active users in role)`,
    );
    console.log('');

    // ---- Optional machine-readable export (used to build the Word report) ----
    const jsonPath = arg('json');
    if (jsonPath) {
      const dayRows = Array.from({ length: days }, (_, i) => {
        const d = istDay(new Date(Date.now() - i * 86400000));
        const rec = perDay.get(d);
        return { date: d, ...Object.fromEntries(ROLES.map((r) => [r, rec ? rec[r].size : 0])) };
      });
      const stip = (list: typeof apps) => stipendStats(list);
      writeFileSync(
        jsonPath,
        JSON.stringify(
          {
            generatedAt: new Date().toISOString(),
            scope: `${flag('include-inactive') ? 'all' : 'active'} students${institutionId ? ` of institution ${institutionId}` : ''}`,
            total, profile: { complete, partial, notStarted },
            internship: { any: anyIntern, self, state, both, none: total - anyIntern },
            stateByBranch: rows.map(([name, b]) => ({ name, applicants: b.state, students: b.total })),
            mentor: { assigned: mentor, notAssigned: total - mentor },
            mentorPending: [...mentorPendingByCollege.entries()].map(([college, n]) => ({ college, n })),
            stateActive: { total: stateActive.length, byStatus: Object.fromEntries(stateByStatus), selected: stateSelected.length, selectedStudents },
            courseTable: sorted.map(([name, r]) => ({ name, opportunities: r.opps.size, seats: r.seats, applications: r.applied, selected: r.selected, seatsLeft: Math.max(0, r.seats - r.filled) })),
            courseTotals: { opportunities: allOpps.size, seats: tSeats, applications: tApplied, selected: tSelected },
            stipend: {
              all: stip(apps),
              self: stip(apps.filter((a) => a.isSelfIdentified)),
              state: stip(apps.filter((a) => !a.isSelfIdentified && a.opportunityId)),
            },
            dau: { days, roleTotals: Object.fromEntries(roleTotals), rows: dayRows },
          },
          null,
          2,
        ),
      );
      console.log(`JSON written to ${jsonPath}`);
    }
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
