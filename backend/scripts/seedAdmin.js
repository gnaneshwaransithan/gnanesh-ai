import 'dotenv/config';
import crypto from 'node:crypto';
import db, { initDatabase } from '../database/db.js';
import { hashPassword } from '../middleware/auth.js';

function getArg(name) {
  const prefix = `--${name}=`;
  const found = process.argv.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : '';
}

const name = (getArg('name') || process.env.ADMIN_NAME || 'Gnanesh Admin').trim();
const email = (getArg('email') || process.env.ADMIN_EMAIL || '').trim().toLowerCase();
const password = getArg('password') || process.env.ADMIN_PASSWORD || '';
const resetPassword = process.argv.includes('--reset-password');
const claimLegacy = process.argv.includes('--claim-legacy');

if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
  console.error('Error: Provide a valid ADMIN_EMAIL env var or --email=... argument.');
  process.exit(1);
}

if (!password || password.length < 12) {
  console.error('Error: ADMIN_PASSWORD (or --password=...) must be at least 12 characters.');
  process.exit(1);
}

try {
  await initDatabase();
  const existing = await db.queryOne('SELECT id, role FROM users WHERE LOWER(email) = ?', [email]);
  let adminId;

  if (existing) {
    if (!resetPassword) {
      console.error(`Admin/user "${email}" already exists. Pass --reset-password to update.`);
      process.exit(1);
    }
    const newHash = await hashPassword(password);
    await db.execute('UPDATE users SET password_hash = ?, role = ? WHERE id = ?', [
      newHash,
      'admin',
      existing.id,
    ]);
    adminId = existing.id;
    console.log(`Updated password and ensured admin role for ${email}.`);
  } else {
    adminId = crypto.randomUUID();
    const passwordHash = await hashPassword(password);
    await db.execute(
      `INSERT INTO users (id, name, email, password_hash, role, created_at)
       VALUES (?, ?, ?, ?, 'admin', ?)`,
      [adminId, name, email, passwordHash, new Date().toISOString()]
    );
    console.log(`Created admin user ${email} (id=${adminId}).`);
  }

  if (claimLegacy) {
    await db.transaction(async (tx) => {
      const c = await tx.execute(
        'UPDATE conversations SET user_id = ? WHERE user_id IS NULL',
        [adminId]
      );
      const p = await tx.execute(
        'UPDATE projects SET user_id = ? WHERE user_id IS NULL',
        [adminId]
      );
      console.log(
        `Claimed legacy records for ${email}: ${c.changes} conversation(s), ${p.changes} project(s).`
      );
    });
  }

  process.exit(0);
} catch (err) {
  console.error('seedAdmin failed:', err.message);
  process.exit(1);
}
