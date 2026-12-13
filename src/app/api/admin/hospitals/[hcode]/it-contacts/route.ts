// GET/POST /api/admin/hospitals/[hcode]/it-contacts
// Admin-managed hospital IT support contacts who receive MOPH Alert (LINE)
// notifications when the hospital stops syncing for > 6 hours (and on recovery).
import { NextRequest, NextResponse } from 'next/server';
import { v4 as uuidv4 } from 'uuid';
import { getDatabase } from '@/db/connection';
import { ensureInit } from '@/lib/ensure-init';
import { requireAdmin } from '@/lib/admin-guard';
import { ensureHospitalItContactsSchema } from '@/lib/hospital-it-contacts-schema';
import { logger } from '@/lib/logger';

interface ItContactPayload {
  cid?: string;
  name?: string;
  position?: string | null;
  phoneNumber?: string | null;
}

interface ItContactRow {
  id: string;
  hospital_id: string;
  hcode: string;
  cid: string;
  name: string;
  position: string | null;
  phone_number: string | null;
  is_active: boolean | number;
  created_at: string;
  updated_at: string;
}

function toContact(row: ItContactRow) {
  return {
    id: row.id,
    hospitalId: row.hospital_id,
    hcode: row.hcode,
    cid: row.cid,
    name: row.name,
    position: row.position,
    phoneNumber: row.phone_number,
    isActive: Boolean(row.is_active),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizePayload(body: ItContactPayload) {
  const cid = body.cid?.trim() ?? '';
  const name = body.name?.trim() ?? '';
  const position = body.position?.trim() || null;
  const phoneNumber = body.phoneNumber?.trim() || null;

  if (!/^\d{13}$/.test(cid)) {
    return { error: 'cid must be a 13-digit number' };
  }
  if (!name) {
    return { error: 'name is required' };
  }

  return { value: { cid, name, position, phoneNumber } };
}

async function getHospitalId(hcode: string) {
  const db = await getDatabase();
  const rows = await db.query<{ id: string }>(
    'SELECT id FROM hospitals WHERE hcode = ? AND is_active = ?',
    [hcode, true],
  );
  return rows[0]?.id ?? null;
}

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ hcode: string }> },
) {
  try {
    const guard = await requireAdmin();
    if (guard instanceof NextResponse) return guard;

    await ensureInit();
    await ensureHospitalItContactsSchema();
    const { hcode } = await params;
    const hospitalId = await getHospitalId(hcode);
    if (!hospitalId) {
      return NextResponse.json({ error: 'hospital not found' }, { status: 404 });
    }

    const db = await getDatabase();
    const contacts = await db.query<ItContactRow>(
      `SELECT c.id, c.hospital_id, h.hcode, c.cid, c.name, c.position,
              c.phone_number, c.is_active, c.created_at, c.updated_at
       FROM hospital_it_contacts c
       INNER JOIN hospitals h ON h.id = c.hospital_id
       WHERE c.hospital_id = ? AND c.is_active = ?
       ORDER BY c.name, c.created_at`,
      [hospitalId, true],
    );

    return NextResponse.json({ contacts: contacts.map(toContact) });
  } catch (error) {
    logger.error('admin_hospital_it_contacts_list_failed', { error });
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ hcode: string }> },
) {
  try {
    const guard = await requireAdmin();
    if (guard instanceof NextResponse) return guard;

    await ensureInit();
    await ensureHospitalItContactsSchema();
    const { hcode } = await params;
    const normalized = normalizePayload((await request.json()) as ItContactPayload);
    if ('error' in normalized) {
      return NextResponse.json({ error: normalized.error }, { status: 400 });
    }

    const hospitalId = await getHospitalId(hcode);
    if (!hospitalId) {
      return NextResponse.json({ error: 'hospital not found' }, { status: 404 });
    }

    const db = await getDatabase();
    const duplicate = await db.query<{ id: string }>(
      `SELECT id FROM hospital_it_contacts
       WHERE hospital_id = ? AND cid = ? AND is_active = ?`,
      [hospitalId, normalized.value.cid, true],
    );
    if (duplicate.length > 0) {
      return NextResponse.json(
        { error: 'IT contact cid already exists for this hospital' },
        { status: 409 },
      );
    }

    const now = new Date().toISOString();
    const id = uuidv4();
    await db.execute(
      `INSERT INTO hospital_it_contacts
        (id, hospital_id, cid, name, position, phone_number, is_active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        hospitalId,
        normalized.value.cid,
        normalized.value.name,
        normalized.value.position,
        normalized.value.phoneNumber,
        true,
        now,
        now,
      ],
    );

    return NextResponse.json(
      {
        contact: {
          id,
          hospitalId,
          hcode,
          ...normalized.value,
          isActive: true,
          createdAt: now,
          updatedAt: now,
        },
      },
      { status: 201 },
    );
  } catch (error) {
    logger.error('admin_hospital_it_contacts_create_failed', { error });
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
