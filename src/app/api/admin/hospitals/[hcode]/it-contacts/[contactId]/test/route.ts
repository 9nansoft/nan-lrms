// POST /api/admin/hospitals/[hcode]/it-contacts/[contactId]/test
// Sends one test LINE notification via MOPH Alert to the specified hospital IT
// contact so an admin can verify MorProm reachability right after adding them.
import { NextRequest, NextResponse } from 'next/server';
import { getDatabase } from '@/db/connection';
import { ensureInit } from '@/lib/ensure-init';
import { requireAdmin } from '@/lib/admin-guard';
import { ensureHospitalItContactsSchema } from '@/lib/hospital-it-contacts-schema';
import { sendHospitalItTestNotification } from '@/services/sync/sync-offline-alerts';
import { logger } from '@/lib/logger';

interface ContactHospitalRow {
  hospital_id: string;
  hcode: string;
  hospital_name: string;
  cid: string;
  name: string;
}

export async function POST(
  _request: NextRequest,
  { params }: { params: Promise<{ hcode: string; contactId: string }> },
) {
  try {
    const guard = await requireAdmin();
    if (guard instanceof NextResponse) return guard;

    await ensureInit();
    await ensureHospitalItContactsSchema();
    const { hcode, contactId } = await params;

    const db = await getDatabase();
    const rows = await db.query<ContactHospitalRow>(
      `SELECT h.id AS hospital_id, h.hcode, h.name AS hospital_name, c.cid, c.name
         FROM hospital_it_contacts c
         INNER JOIN hospitals h ON h.id = c.hospital_id
        WHERE c.id = ? AND h.hcode = ? AND h.is_active = true AND c.is_active = true
        LIMIT 1`,
      [contactId, hcode],
    );
    const target = rows[0];
    if (!target) {
      return NextResponse.json({ error: 'IT contact not found' }, { status: 404 });
    }

    const result = await sendHospitalItTestNotification(db, {
      hospitalId: target.hospital_id,
      hcode: target.hcode,
      hospitalName: target.hospital_name,
      cid: target.cid,
      name: target.name,
    });
    return NextResponse.json(result);
  } catch (error) {
    logger.error('admin_hospital_it_contact_test_failed', { error });
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
