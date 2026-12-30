/**
 * Sets companies.city from prisma/company-cities.json. No other column is written
 * (raw SQL is used so updatedAt is not bumped either).
 *
 * Companies are matched by their exact name. Companies not listed in the file keep their current city.
 * A real run first saves the old values to reports/company-city-backup-<timestamp>.json.
 *
 * Usage:
 *   npm run seed:company-cities:dry    # preview, writes nothing
 *   npm run seed:company-cities        # apply
 */
import 'dotenv/config';
import { promises as fs } from 'fs';
import * as path from 'path';
import { Pool } from 'pg';

const DRY_RUN = process.argv.includes('--dry-run');

async function main() {
  const cities: { name: string; city: string }[] = JSON.parse(
    await fs.readFile(path.join(__dirname, 'company-cities.json'), 'utf8'),
  );
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const client = await pool.connect();

  try {
    const { rows } = await client.query<{ id: string; name: string; city: string | null }>(
      'SELECT id, name, city FROM companies',
    );
    const byName = new Map(rows.map((r) => [r.name, r]));

    const missing = cities.filter((c) => !byName.has(c.name));
    const changes = cities.flatMap(({ name, city }) => {
      const row = byName.get(name);
      return row && row.city !== city ? [{ id: row.id, name, from: row.city, to: city }] : [];
    });

    console.log(`Companies in table:        ${rows.length}`);
    console.log(`Cities in file:            ${cities.length}`);
    console.log(`Names not found in table:  ${missing.length}`);
    console.log(`Cities to change:          ${changes.length}`);

    if (DRY_RUN) {
      changes.forEach((c) => console.log(`  ${c.name}: ${c.from ?? '(empty)'} -> ${c.to}`));
      console.log('\nDRY RUN: nothing written.');
      return;
    }
    if (!changes.length) return;

    const backup = path.resolve(__dirname, '..', 'reports', `company-city-backup-${Date.now()}.json`);
    await fs.mkdir(path.dirname(backup), { recursive: true });
    await fs.writeFile(backup, JSON.stringify(changes, null, 1));

    await client.query('BEGIN');
    for (const c of changes) {
      await client.query('UPDATE companies SET city = $1 WHERE id = $2', [c.to, c.id]);
    }
    await client.query('COMMIT');
    console.log(`Updated ${changes.length} rows. Old values: ${backup}`);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
