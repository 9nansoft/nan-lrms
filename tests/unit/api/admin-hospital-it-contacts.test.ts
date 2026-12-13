// Unit tests for admin Hospital IT contacts CRUD & test-send API routes.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';
import { createTestDb } from '../../helpers/testDb';
import { SeedOrchestrator } from '@/db/seeds/index';
import type { DatabaseAdapter } from '@/db/adapter';

let db: DatabaseAdapter;
let allowAdmin = true;

vi.mock('@/db/connection', () => ({
  getDatabase: async () => db,
  getDriverType: () => 'postgresql',
}));
vi.mock('@/lib/ensure-init', () => ({ ensureInit: async () => {} }));
vi.mock('@/lib/hospital-it-contacts-schema', () => ({
  ensureHospitalItContactsSchema: async () => {},
}));
vi.mock('@/lib/admin-guard', () => ({
  requireAdmin: async () =>
    allowAdmin
      ? { user: { role: 'ADMIN', userCid: '1100500000001' } }
      : NextResponse.json({ error: 'forbidden' }, { status: 403 }),
}));

const mockSendFreeForm = vi.fn();
vi.mock('@/services/moph-alert-v31', () => ({
  sendMophFreeFormAlert: (...args: unknown[]) => mockSendFreeForm(...args),
}));

import { GET, POST } from '@/app/api/admin/hospitals/[hcode]/it-contacts/route';
import { PUT, DELETE } from '@/app/api/admin/hospitals/[hcode]/it-contacts/[contactId]/route';
import { POST as TEST_POST } from '@/app/api/admin/hospitals/[hcode]/it-contacts/[contactId]/test/route';

const HCODE = '10670';

function req(method: string, url: string, body?: unknown): NextRequest {
  return new NextRequest(url, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
}

describe('/api/admin/hospitals/[hcode]/it-contacts', () => {
  beforeEach(async () => {
    allowAdmin = true;
    db = await createTestDb();
    await new SeedOrchestrator().run(db);
    process.env.MOPH_TRANSPORT = 'v3.1';
    process.env.MOPH_ALERT_CLIENT_KEY = 'ck-test';
    process.env.MOPH_ALERT_SECRET_KEY = 'sk-test';
    mockSendFreeForm.mockResolvedValue({ messageId: 'test-msg-1', success: true, reason: null });
  });

  afterEach(() => {
    vi.clearAllMocks();
    for (const k of ['MOPH_TRANSPORT', 'MOPH_ALERT_CLIENT_KEY', 'MOPH_ALERT_SECRET_KEY']) {
      delete process.env[k];
    }
  });

  it('rejects non-admin callers with 403', async () => {
    allowAdmin = false;
    const res = await GET(req('GET', `http://test/api/admin/hospitals/${HCODE}/it-contacts`), {
      params: Promise.resolve({ hcode: HCODE }),
    });
    expect(res.status).toBe(403);
  });

  it('validates 13-digit CID and name on POST', async () => {
    const badCid = await POST(
      req('POST', `http://test/api/admin/hospitals/${HCODE}/it-contacts`, {
        cid: '1234',
        name: 'นายไอที',
      }),
      { params: Promise.resolve({ hcode: HCODE }) },
    );
    expect(badCid.status).toBe(400);

    const noName = await POST(
      req('POST', `http://test/api/admin/hospitals/${HCODE}/it-contacts`, {
        cid: '1100500012345',
        name: '   ',
      }),
      { params: Promise.resolve({ hcode: HCODE }) },
    );
    expect(noName.status).toBe(400);
  });

  it('supports create, duplicate rejection (409), list, update, test-send, and soft delete', async () => {
    const createdRes = await POST(
      req('POST', `http://test/api/admin/hospitals/${HCODE}/it-contacts`, {
        cid: '1100500012345',
        name: 'นายไอที น่าน',
        position: 'นักวิชาการคอมพิวเตอร์',
        phoneNumber: '081-234-5678',
      }),
      { params: Promise.resolve({ hcode: HCODE }) },
    );
    expect(createdRes.status).toBe(201);
    const createdBody = (await createdRes.json()) as { contact: { id: string; cid: string } };
    const id = createdBody.contact.id;

    // Duplicate CID for the same hospital returns 409
    const dupRes = await POST(
      req('POST', `http://test/api/admin/hospitals/${HCODE}/it-contacts`, {
        cid: '1100500012345',
        name: 'ซ้ำ',
      }),
      { params: Promise.resolve({ hcode: HCODE }) },
    );
    expect(dupRes.status).toBe(409);

    // List returns the created contact
    const listRes = await GET(req('GET', `http://test/api/admin/hospitals/${HCODE}/it-contacts`), {
      params: Promise.resolve({ hcode: HCODE }),
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { contacts: Array<{ id: string; name: string }> };
    expect(listBody.contacts).toHaveLength(1);
    expect(listBody.contacts[0].name).toBe('นายไอที น่าน');

    // Update contact details
    const updateRes = await PUT(
      req('PUT', `http://test/api/admin/hospitals/${HCODE}/it-contacts/${id}`, {
        cid: '1100500012345',
        name: 'นายไอที อัปเดต',
        position: 'หัวหน้าศูนย์คอมพิวเตอร์',
        phoneNumber: '089-000-1111',
      }),
      { params: Promise.resolve({ hcode: HCODE, contactId: id }) },
    );
    expect(updateRes.status).toBe(200);

    // Test-send dispatches one MOPH Alert v3.1 message to that contact's CID
    const testRes = await TEST_POST(
      req('POST', `http://test/api/admin/hospitals/${HCODE}/it-contacts/${id}/test`),
      { params: Promise.resolve({ hcode: HCODE, contactId: id }) },
    );
    expect(testRes.status).toBe(200);
    const testBody = (await testRes.json()) as { ok: boolean; detail: string };
    expect(testBody.ok).toBe(true);
    expect(mockSendFreeForm).toHaveBeenCalledTimes(1);
    expect((mockSendFreeForm.mock.calls[0][0] as { cid: string }).cid).toBe('1100500012345');

    // Soft-delete hides it from active list
    const delRes = await DELETE(
      req('DELETE', `http://test/api/admin/hospitals/${HCODE}/it-contacts/${id}`),
      { params: Promise.resolve({ hcode: HCODE, contactId: id }) },
    );
    expect(delRes.status).toBe(200);

    const afterDel = await GET(req('GET', `http://test/api/admin/hospitals/${HCODE}/it-contacts`), {
      params: Promise.resolve({ hcode: HCODE }),
    });
    const afterBody = (await afterDel.json()) as { contacts: unknown[] };
    expect(afterBody.contacts).toHaveLength(0);
  });
});
