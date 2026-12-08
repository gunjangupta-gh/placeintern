/**
 * Approves the internship-opportunity applications of students who were SELECTED in the
 * Deltron (CDIL) interview of 6 December 2026 ("Deltron Selection Result - Institution-wise").
 *
 * Input is a CSV derived from that PDF (default: prisma/data/deltron-selection-result.csv,
 * columns: institution,sr,name,branch,roll,result,plant,candidateId). Only rows whose
 * result is "Selected" are acted on. "Not selected" / "Result awaited" rows are left untouched
 * (they are NOT rejected by this script).
 *
 * For every selected student the script:
 *   1. Finds the student - by roll number (User.rollNumber). Rows with no roll number in the
 *      PDF fall back to an exact (normalised) name match inside the matching institution;
 *      anything not matched uniquely is reported, never guessed.
 *   2. Finds the student's active application against a Deltron opportunity (company name
 *      matches --company, default "Deltron, Continental Device, CDIL"; or an explicit --opportunity-id). If the student
 *      applied to several Deltron opportunities, the plant (Chandigarh / Mohali) is used to
 *      pick one; if that is still ambiguous the row is reported and skipped.
 *   3. Approves it exactly like OpportunityService.approve() does, in one transaction:
 *        status APPROVED, isSelected, selection/review dates, start/end dates, industry
 *        contact + company details, expected report/visit counts,
 *        OpportunityBranch.approvedCount++ and InternshipOpportunity.approvedCount++ (FILLED
 *        when every branch is full), and the student's OTHER pending opportunity applications
 *        are auto-withdrawn (frees their seats).
 *
 * Walk-in candidates: a selected student with no application at all (they came to the interview
 * as a walk-in) gets an application created on the Deltron/CDIL opportunity and approved in the
 * same transaction. If several matching opportunities exist, the plant picks one; if that is
 * still ambiguous (or none exists) the row is reported and skipped - pass --opportunity-id.
 * Disable with --no-walk-in.
 *
 * Safe to re-run: applications that are already approved/selected/joined/completed are
 * reported as ALREADY_APPROVED and skipped. Seats are respected (a branch with no seats left
 * is reported as SEAT_FULL) unless --ignore-seats is passed.
 *
 * An Excel report (reports/, git-ignored) is written in both modes. It contains student names
 * and roll numbers - treat it as student data: keep it local, do not upload it anywhere.
 * Likewise the input CSV (prisma/data/, git-ignored).
 *
 * Usage:
 *   ts-node prisma/seed-approve-deltron-selected.ts -- --dry-run            (no DB writes)
 *   ts-node prisma/seed-approve-deltron-selected.ts -- --dry-run --verbose  (list every row)
 *   ts-node prisma/seed-approve-deltron-selected.ts                         (applies changes)
 * Options:
 *   --file=<path>            CSV to read
 *   --company=<a,b,c>        company-name terms, any match (default "Deltron,Continental Device,CDIL")
 *   --opportunity-id=<uuid>  restrict to one opportunity (overrides --company)
 *   --no-walk-in             do NOT create applications for selected students who have none
 *   --ignore-seats           approve even if the branch has no seats / is not listed on the opportunity
 *   --remarks=<text>         reviewRemarks to store
 */

import { PrismaClient, Role, ApplicationStatus, InternshipPhase, OpportunityStatus } from '../src/generated/prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import * as XLSX from 'xlsx';
import * as fs from 'fs/promises';
import * as path from 'path';
import 'dotenv/config';
import {
  CONFIRMED_STATUSES,
  PENDING_DECISION_STATUSES,
} from '../src/api/internship-opportunity/opportunity.constants';
import { addMonthsIST } from '../src/api/internship-opportunity/opportunity-dates.util';
import { getTotalExpectedReports, getTotalExpectedVisits } from '../src/common/utils/monthly-cycle.util';

const DEFAULT_FILE = path.join(__dirname, 'data', 'deltron-selection-result.csv');
// Deltron is the trade name of Continental Device India Pvt. Ltd. (CDIL); match any of these.
const DEFAULT_COMPANY_TERMS = ['Deltron', 'Continental Device', 'CDIL'];
const DEFAULT_REMARKS = 'Approved via Deltron (CDIL) interview selection result, 6 Dec 2026 (seed script)';

// PDF institution name -> keywords that must ALL appear (lower-case) in the DB institution name.
const INSTITUTION_KEYWORDS: Record<string, string[]> = {
  'gpc khunimajra (mohali)': ['khunimajra'],
  's. amarjit singh sahi gpc talwara': ['talwara'],
  'gpc ranwan': ['ranwan'],
  'gpc bathinda': ['bathinda'],
  'gpc fatuhikhera': ['fatuhi'],
  'gpc batala': ['batala'],
  'gpc gtb garh (moga)': ['gtb'],
  'gpc jalandhar': ['jalandhar'],
  'sbas gpc badbar': ['badbar'],
  'pt. j.r. gpc hoshiarpur': ['hoshiarpur'],
  'gpc ferozepur': ['ferozepur'],
};

interface ParsedArgs {
  dryRun: boolean;
  verbose: boolean;
  file: string;
  companyTerms: string[];
  opportunityId: string | null;
  ignoreSeats: boolean;
  walkIn: boolean;
  remarks: string;
}

interface CsvRow {
  institution: string;
  sr: string;
  name: string;
  branch: string;
  roll: string;
  result: string;
  plant: string;
  candidateId: string;
}

type RowStatus =
  | 'WOULD_APPROVE'
  | 'APPROVED'
  | 'WOULD_CREATE_AND_APPROVE'
  | 'CREATED_AND_APPROVED'
  | 'ALREADY_APPROVED'
  | 'STUDENT_NOT_FOUND'
  | 'STUDENT_AMBIGUOUS'
  | 'NO_APPLICATION'
  | 'APPLICATION_AMBIGUOUS'
  | 'NOT_PENDING'
  | 'SEAT_FULL'
  | 'BRANCH_NOT_ELIGIBLE'
  | 'ALREADY_PLACED_ELSEWHERE'
  | 'FAILED';

interface ReportRow {
  institution: string;
  name: string;
  roll: string;
  candidateId: string;
  plant: string;
  matchedBy: string;
  studentId: string;
  applicationId: string;
  opportunity: string;
  previousStatus: string;
  status: RowStatus;
  note: string;
}

function parseArgs(): ParsedArgs {
  const args = process.argv.slice(2);
  const val = (key: string) => args.find((a) => a.startsWith(`--${key}=`))?.slice(key.length + 3);
  return {
    dryRun: args.includes('--dry-run') || args.includes('-d'),
    verbose: args.includes('--verbose') || args.includes('-v'),
    file: val('file') ?? DEFAULT_FILE,
    companyTerms: val('company')?.split(',').map((t) => t.trim()).filter(Boolean) ?? DEFAULT_COMPANY_TERMS,
    opportunityId: val('opportunity-id') ?? null,
    ignoreSeats: args.includes('--ignore-seats'),
    walkIn: !args.includes('--no-walk-in'),
    remarks: val('remarks') ?? DEFAULT_REMARKS,
  };
}

function parseCsv(text: string): CsvRow[] {
  const records: string[][] = [];
  let field = '';
  let rec: string[] = [];
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      rec.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      rec.push(field);
      field = '';
      if (rec.some((c) => c.trim() !== '')) records.push(rec);
      rec = [];
    } else field += ch;
  }
  if (field !== '' || rec.length) {
    rec.push(field);
    if (rec.some((c) => c.trim() !== '')) records.push(rec);
  }
  const [header, ...body] = records;
  const idx = (k: string) => header.map((h) => h.trim()).indexOf(k);
  const cols = ['institution', 'sr', 'name', 'branch', 'roll', 'result', 'plant', 'candidateId'];
  for (const c of cols) if (idx(c) < 0) throw new Error(`CSV is missing column "${c}"`);
  return body.map((r) => {
    const o: any = {};
    for (const c of cols) o[c] = (r[idx(c)] ?? '').trim();
    return o as CsvRow;
  });
}

const normName = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
const nameTokensKey = (s: string) => normName(s).split(' ').filter(Boolean).sort().join(' ');

function institutionMatches(pdfName: string, dbName: string | null | undefined): boolean {
  if (!dbName) return false;
  const db = dbName.toLowerCase();
  const keys = INSTITUTION_KEYWORDS[pdfName.trim().toLowerCase()];
  if (keys) return keys.every((k) => db.includes(k));
  // Fallback for institutions not in the map: every distinctive word must appear
  const stop = new Set(['gpc', 'govt', 'government', 'polytechnic', 'college', 'pt', 'sbas', 's', 'jr']);
  const words = normName(pdfName).split(' ').filter((w) => w.length > 2 && !stop.has(w));
  return words.length > 0 && words.every((w) => db.includes(w));
}

function getTimestampLabel(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

async function writeExcelReport(rows: ReportRow[], dryRun: boolean): Promise<string> {
  const reportDir = path.join(__dirname, '..', 'reports');
  await fs.mkdir(reportDir, { recursive: true });
  const now = new Date();
  const outputPath = path.join(reportDir, `approve-deltron-selected-${dryRun ? 'dry-run' : 'applied'}-${getTimestampLabel(now)}.xlsx`);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), 'Students');
  const counts: Record<string, number> = {};
  for (const r of rows) counts[r.status] = (counts[r.status] ?? 0) + 1;
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.json_to_sheet([{ generatedAt: now.toISOString(), mode: dryRun ? 'DRY_RUN' : 'LIVE', totalSelectedRows: rows.length, ...counts }]),
    'Summary',
  );
  XLSX.writeFile(wb, outputPath);
  return outputPath;
}

async function main() {
  const args = parseArgs();
  const { dryRun, verbose } = args;
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');

  const allRows = parseCsv(await fs.readFile(args.file, 'utf8'));
  const selected = allRows.filter((r) => r.result.toLowerCase() === 'selected');
  console.log(`\n${dryRun ? '[DRY RUN] ' : ''}Deltron selection -> approve applications`);
  console.log(`CSV: ${args.file}`);
  console.log(`Rows: ${allRows.length} total, ${selected.length} selected, ${allRows.length - selected.length} not acted on (not selected / result awaited)`);
  console.log(`Target: ${args.opportunityId ? `opportunity ${args.opportunityId}` : `company name/alias contains any of: ${args.companyTerms.join(', ')}`}`);
  if (args.ignoreSeats) console.log('NOTE: --ignore-seats is on, seat limits will not block approvals');

  const dupRolls = selected.map((r) => r.roll).filter(Boolean);
  const dups = dupRolls.filter((r, i) => dupRolls.indexOf(r) !== i);
  if (dups.length) throw new Error(`Duplicate roll numbers in CSV: ${[...new Set(dups)].join(', ')}`);

  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) } as any);
  const report: ReportRow[] = [];

  try {
    // ---- Load candidate students -------------------------------------------------------
    const rolls = selected.map((r) => r.roll).filter(Boolean);
    const userSelect = {
      id: true,
      name: true,
      rollNumber: true,
      branchId: true,
      Institution: { select: { id: true, name: true } },
      Student: { select: { id: true, branchId: true } },
    } as const;
    const byRoll = new Map<string, any[]>();
    if (rolls.length) {
      const users = await prisma.user.findMany({ where: { role: Role.STUDENT, rollNumber: { in: rolls } }, select: userSelect });
      for (const u of users) {
        if (!u.Student) continue;
        const list = byRoll.get(u.rollNumber as string) ?? [];
        list.push(u);
        byRoll.set(u.rollNumber as string, list);
      }
    }

    // Students for the name fallback (only institutions of rows with no roll number)
    const noRoll = selected.filter((r) => !r.roll);
    const byInstitutionName = new Map<string, any[]>();
    if (noRoll.length) {
      const institutions = await prisma.institution.findMany({ select: { id: true, name: true } });
      for (const pdfInst of new Set(noRoll.map((r) => r.institution))) {
        const ids = institutions.filter((i) => institutionMatches(pdfInst, i.name)).map((i) => i.id);
        const users = ids.length
          ? await prisma.user.findMany({ where: { role: Role.STUDENT, institutionId: { in: ids } }, select: userSelect })
          : [];
        byInstitutionName.set(pdfInst, users.filter((u) => u.Student));
      }
    }

    // ---- In-memory seat ledger so dry-run predicts exactly what live would do ----------
    const seatLedger = new Map<string, { positions: number; approvedCount: number }>();
    const placedInRun = new Set<string>();

    // Opportunities a walk-in application can be attached to (loaded once)
    const targetOpps = await prisma.internshipOpportunity.findMany({
      where: args.opportunityId
        ? { id: args.opportunityId, isDeleted: false }
        : { isDeleted: false, company: { OR: args.companyTerms.flatMap((t) => [{ name: { contains: t, mode: 'insensitive' as const } }, { displayName: { contains: t, mode: 'insensitive' as const } }, { alias: { has: t } }]) } },
      select: { id: true, title: true, description: true, district: true, status: true },
    });

    for (const row of selected) {
      const base: ReportRow = {
        institution: row.institution,
        name: row.name,
        roll: row.roll,
        candidateId: row.candidateId,
        plant: row.plant,
        matchedBy: '',
        studentId: '',
        applicationId: '',
        opportunity: '',
        previousStatus: '',
        status: 'FAILED',
        note: '',
      };
      const push = (status: RowStatus, note = '', extra: Partial<ReportRow> = {}) => {
        report.push({ ...base, ...extra, status, note });
        if (verbose) console.log(`  [${status}] ${row.institution} | ${row.name} | ${row.roll || 'no roll'}${note ? ` | ${note}` : ''}`);
      };

      try {
        // 1. Student
        let user: any = null;
        if (row.roll) {
          const found = byRoll.get(row.roll) ?? [];
          const narrowed = found.length > 1 ? found.filter((u) => institutionMatches(row.institution, u.Institution?.name)) : found;
          if (narrowed.length === 0) {
            push('STUDENT_NOT_FOUND', 'no active-student record with this roll number');
            continue;
          }
          if (narrowed.length > 1) {
            push('STUDENT_AMBIGUOUS', `${narrowed.length} students share this roll number`);
            continue;
          }
          user = narrowed[0];
          base.matchedBy = 'roll';
          if (!institutionMatches(row.institution, user.Institution?.name)) {
            base.note = `warning: institution in DB ("${user.Institution?.name ?? 'none'}") does not match the PDF`;
          }
        } else {
          const pool2 = byInstitutionName.get(row.institution) ?? [];
          const key = nameTokensKey(row.name);
          const found = pool2.filter((u) => nameTokensKey(u.name) === key);
          if (found.length === 0) {
            push('STUDENT_NOT_FOUND', 'no roll number in PDF and no exact name match in the institution');
            continue;
          }
          if (found.length > 1) {
            push('STUDENT_AMBIGUOUS', `no roll number in PDF and ${found.length} students share this name in the institution`);
            continue;
          }
          user = found[0];
          base.matchedBy = 'name+institution';
        }
        base.studentId = user.Student.id;
        const studentBranchId: string | null = user.Student.branchId ?? user.branchId ?? null;

        // 2. Application
        const apps = await prisma.internshipApplication.findMany({
          where: {
            studentId: user.Student.id,
            isActive: true,
            deletedAt: null,
            opportunityId: args.opportunityId ?? { not: null },
            opportunity: args.opportunityId
              ? { isDeleted: false }
              : { isDeleted: false, company: { OR: args.companyTerms.flatMap((t) => [{ name: { contains: t, mode: 'insensitive' as const } }, { displayName: { contains: t, mode: 'insensitive' as const } }, { alias: { has: t } }]) } },
          },
          select: {
            id: true,
            status: true,
            appliedDate: true,
            opportunity: { select: { id: true, title: true, description: true, district: true } },
          },
          orderBy: { appliedDate: 'desc' },
        });
        const label = (a: (typeof apps)[number]) => a.opportunity!.title;
        let app: (typeof apps)[number] | null = null;
        let opportunityId = '';
        let oppTitle = '';
        let walkIn = false;
        if (apps.length === 0) {
          if (!args.walkIn) {
            push('NO_APPLICATION', 'student has no active application against this opportunity');
            continue;
          }
          let cands = targetOpps;
          if (cands.length > 1 && row.plant) {
            const plantKey = row.plant.toLowerCase();
            const narrowed = cands.filter((o) => `${o.title} ${o.description ?? ''} ${o.district ?? ''}`.toLowerCase().includes(plantKey));
            if (narrowed.length >= 1) cands = narrowed;
          }
          if (cands.length !== 1) {
            push('NO_APPLICATION', cands.length === 0 ? 'walk-in: no matching opportunity found - pass --opportunity-id' : `walk-in: ${cands.length} matching opportunities - pass --opportunity-id`);
            continue;
          }
          walkIn = true;
          opportunityId = cands[0].id;
          oppTitle = cands[0].title;
        }
        const confirmed = walkIn ? [] : apps.filter((a) => CONFIRMED_STATUSES.includes(a.status));
        if (confirmed.length) {
          push('ALREADY_APPROVED', `already ${confirmed[0].status}`, { applicationId: confirmed[0].id, opportunity: label(confirmed[0]), previousStatus: confirmed[0].status });
          continue;
        }
        let pending = walkIn ? [] : apps.filter((a) => PENDING_DECISION_STATUSES.includes(a.status));
        if (!walkIn && pending.length === 0) {
          push('NOT_PENDING', `application is ${apps[0].status}; only pending applications are approved`, { applicationId: apps[0].id, opportunity: label(apps[0]), previousStatus: apps[0].status });
          continue;
        }
        if (pending.length > 1 && row.plant) {
          const plantKey = row.plant.toLowerCase();
          const narrowed = pending.filter((a) => `${a.opportunity!.title} ${a.opportunity!.description ?? ''} ${a.opportunity!.district ?? ''}`.toLowerCase().includes(plantKey));
          if (narrowed.length >= 1) pending = narrowed;
        }
        if (pending.length > 1) {
          push('APPLICATION_AMBIGUOUS', `${pending.length} pending applications to matching opportunities and the plant did not narrow it down`, { previousStatus: pending.map((p) => p.status).join('/') });
          continue;
        }
        if (!walkIn) {
          app = pending[0];
          opportunityId = app.opportunity!.id;
          oppTitle = label(app);
        }
        const ctx = { applicationId: app?.id ?? '', opportunity: oppTitle, previousStatus: app?.status ?? 'NONE (walk-in)' };
        const otherThanThis = app ? { id: { not: app.id } } : {};

        // 3. Approve (mirrors OpportunityService.approve)
        if (placedInRun.has(user.Student.id)) {
          push('ALREADY_PLACED_ELSEWHERE', 'student was already approved earlier in this run', ctx);
          continue;
        }

        if (dryRun) {
          const placed = await prisma.internshipApplication.findFirst({
            where: { studentId: user.Student.id, isActive: true, ...otherThanThis, status: { in: CONFIRMED_STATUSES } },
            select: { id: true },
          });
          if (placed) {
            push('ALREADY_PLACED_ELSEWHERE', 'student already has another approved internship', ctx);
            continue;
          }
          let slotNote = '';
          if (!args.ignoreSeats) {
            const slot = studentBranchId
              ? await prisma.opportunityBranch.findUnique({
                  where: { opportunityId_branchId: { opportunityId, branchId: studentBranchId } },
                  select: { positions: true, approvedCount: true },
                })
              : null;
            if (!slot) {
              push('BRANCH_NOT_ELIGIBLE', "student's branch is not listed on this opportunity", ctx);
              continue;
            }
            const key = `${opportunityId}|${studentBranchId}`;
            const led = seatLedger.get(key) ?? { ...slot };
            if (led.approvedCount >= led.positions) {
              push('SEAT_FULL', `all ${led.positions} position(s) for this branch are filled`, ctx);
              continue;
            }
            led.approvedCount++;
            seatLedger.set(key, led);
            slotNote = `seat ${led.approvedCount}/${led.positions}`;
          }
          placedInRun.add(user.Student.id);
          push(walkIn ? 'WOULD_CREATE_AND_APPROVE' : 'WOULD_APPROVE', [walkIn ? 'walk-in: application will be created' : '', base.note, slotNote].filter(Boolean).join('; '), ctx);
          continue;
        }

        const outcome = await prisma.$transaction(
          async (tx) => {
            await tx.$queryRaw`SELECT id FROM "Student" WHERE id = ${user.Student.id} FOR UPDATE`;
            await tx.$queryRaw`SELECT id FROM internship_opportunities WHERE id = ${opportunityId} FOR UPDATE`;

            let appId = app?.id ?? '';
            // Walk-in: the application is only created once every check below has passed
            const cur = walkIn
              ? { status: ApplicationStatus.UNDER_REVIEW, startDate: null as Date | null, endDate: null as Date | null }
              : await tx.internshipApplication.findUnique({
                  where: { id: appId },
                  select: { status: true, startDate: true, endDate: true },
                });
            if (!cur || !PENDING_DECISION_STATUSES.includes(cur.status)) {
              return { status: 'NOT_PENDING' as RowStatus, note: `application is now ${cur?.status ?? 'missing'}` };
            }
            const opp = await tx.internshipOpportunity.findUnique({
              where: { id: opportunityId },
              select: {
                startDate: true,
                durationMonths: true,
                contactName: true,
                contactPhone: true,
                contactEmail: true,
                company: { select: { email: true, contact: true, address: true } },
              },
            });
            if (!opp) return { status: 'NO_APPLICATION' as RowStatus, note: 'opportunity not found' };

            const placed = await tx.internshipApplication.findFirst({
              where: { studentId: user.Student.id, isActive: true, id: { not: appId }, status: { in: CONFIRMED_STATUSES } },
              select: { id: true },
            });
            if (placed) return { status: 'ALREADY_PLACED_ELSEWHERE' as RowStatus, note: 'student already has another approved internship' };

            const slot = studentBranchId
              ? await tx.opportunityBranch.findUnique({
                  where: { opportunityId_branchId: { opportunityId, branchId: studentBranchId } },
                  select: { positions: true, approvedCount: true },
                })
              : null;
            if (!args.ignoreSeats) {
              if (!slot) return { status: 'BRANCH_NOT_ELIGIBLE' as RowStatus, note: "student's branch is not listed on this opportunity" };
              if (slot.approvedCount >= slot.positions) {
                return { status: 'SEAT_FULL' as RowStatus, note: `all ${slot.positions} position(s) for this branch are filled` };
              }
            }

            const start = cur.startDate ?? opp.startDate;
            const end = cur.endDate ?? addMonthsIST(start, opp.durationMonths);
            const now = new Date();
            if (walkIn) {
              const created = await tx.internshipApplication.create({
                data: {
                  studentId: user.Student.id,
                  opportunityId,
                  status: ApplicationStatus.UNDER_REVIEW,
                  appliedDate: now,
                  notes: 'Walk-in candidate at the Deltron (CDIL) interview; application created by seed script',
                },
                select: { id: true },
              });
              appId = created.id;
            }
            await tx.internshipApplication.update({
              where: { id: appId },
              data: {
                status: ApplicationStatus.APPROVED,
                internshipPhase: InternshipPhase.NOT_STARTED,
                isSelected: true,
                selectionDate: now,
                reviewedAt: now,
                reviewedDate: now,
                reviewRemarks: row.candidateId ? `${args.remarks} [${row.candidateId}${row.plant ? `, ${row.plant} plant` : ''}]` : args.remarks,
                rejectionReason: null,
                startDate: start,
                endDate: end,
                hrName: opp.contactName ?? undefined,
                hrContact: opp.contactPhone ?? undefined,
                hrEmail: opp.contactEmail ?? undefined,
                companyEmail: opp.company.email ?? undefined,
                companyContact: opp.company.contact ?? undefined,
                companyAddress: opp.company.address ?? undefined,
                totalExpectedReports: getTotalExpectedReports(start, end),
                totalExpectedVisits: getTotalExpectedVisits(start, end),
                expectedCountsLastCalculated: now,
              },
            });

            if (slot && studentBranchId) {
              await tx.opportunityBranch.update({
                where: { opportunityId_branchId: { opportunityId, branchId: studentBranchId } },
                data: { approvedCount: { increment: 1 } },
              });
            }
            const allSlots = await tx.opportunityBranch.findMany({ where: { opportunityId }, select: { positions: true, approvedCount: true } });
            await tx.internshipOpportunity.update({
              where: { id: opportunityId },
              data: {
                approvedCount: { increment: 1 },
                ...(allSlots.length > 0 && allSlots.every((b) => b.approvedCount >= b.positions) ? { status: OpportunityStatus.FILLED } : {}),
              },
            });

            const withdrawn = await tx.internshipApplication.updateMany({
              where: { studentId: user.Student.id, id: { not: appId }, opportunityId: { not: null }, status: { in: PENDING_DECISION_STATUSES } },
              data: {
                status: ApplicationStatus.WITHDRAWN,
                reviewRemarks: 'Auto-withdrawn: student was approved for another internship',
                reviewedAt: now,
                reviewedDate: now,
              },
            });
            return { appId, status: (walkIn ? 'CREATED_AND_APPROVED' : 'APPROVED') as RowStatus, note: withdrawn.count ? `${withdrawn.count} other pending application(s) auto-withdrawn` : '' };
          },
          { timeout: 30000 },
        );
        if (outcome.status === 'APPROVED' || outcome.status === 'CREATED_AND_APPROVED') placedInRun.add(user.Student.id);
        push(outcome.status, [base.note, outcome.note].filter(Boolean).join('; '), { ...ctx, applicationId: (outcome as any).appId ?? ctx.applicationId });
      } catch (err: any) {
        push('FAILED', String(err?.message ?? err).split('\n').slice(-1)[0]);
      }
    }
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }

  // ---- Summary ----------------------------------------------------------------------
  const counts: Record<string, number> = {};
  for (const r of report) counts[r.status] = (counts[r.status] ?? 0) + 1;
  const reportPath = await writeExcelReport(report, dryRun);
  console.log(`\n${dryRun ? 'DRY RUN - nothing was changed.' : 'Done.'} Result per selected student:`);
  for (const [k, v] of Object.entries(counts).sort()) console.log(`  ${k.padEnd(26)} ${v}`);
  const byInst: Record<string, Record<string, number>> = {};
  for (const r of report) {
    byInst[r.institution] ??= {};
    byInst[r.institution][r.status] = (byInst[r.institution][r.status] ?? 0) + 1;
  }
  console.log('\nBy institution:');
  for (const [inst, c] of Object.entries(byInst)) console.log(`  ${inst}: ${Object.entries(c).map(([k, v]) => `${k}=${v}`).join(', ')}`);
  const problems = report.filter((r) => !['WOULD_APPROVE', 'APPROVED', 'ALREADY_APPROVED', 'WOULD_CREATE_AND_APPROVE', 'CREATED_AND_APPROVED'].includes(r.status));
  if (problems.length) console.log(`\n${problems.length} student(s) need attention - see the report for names and reasons.`);
  console.log(`\nReport: ${reportPath} (contains student data - keep local)`);
  if (!dryRun && report.some((r) => r.status === 'FAILED')) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
