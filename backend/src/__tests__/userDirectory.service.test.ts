/**
 * UserDirectoryService tests (F22).
 */

import { PasswordTokenService } from '../services/PasswordTokenService';
import { UserDirectoryService } from '../services/UserDirectoryService';
import { ADMIN_ACTOR } from './helpers/permissions';

const makePool = () => {
  const execute = jest.fn();
  const conn = {
    execute: jest.fn(),
    beginTransaction: jest.fn().mockResolvedValue(undefined),
    commit: jest.fn().mockResolvedValue(undefined),
    rollback: jest.fn().mockResolvedValue(undefined),
    release: jest.fn(),
  };
  return {
    pool: { execute, query: jest.fn().mockResolvedValue([[], null]), getConnection: jest.fn().mockResolvedValue(conn) } as never,
    execute,
    conn,
  };
};

describe('UserDirectoryService.getProfile', () => {
  it('returns null when the user does not exist', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null]);
    const service = new UserDirectoryService(pool);
    expect(await service.getProfile(99)).toBeNull();
  });

  it('hydrates the user with their custom fields', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([
        [
          {
            id: 1,
            email: 'a@x.com',
            first_name: 'Anna',
            last_name: 'Demo',
            role: 'employee',
            employee_id: 'E-001',
            phone: '+39 000',
            position: 'Nurse',
          },
        ],
        null,
      ])
      .mockResolvedValueOnce([[{ name: 'Employee' }], null])
      .mockResolvedValueOnce([
        [
          { field_key: 'birthday', field_value: '1990-01-01', is_public: 1 },
          { field_key: 'allergies', field_value: 'penicillin', is_public: 0 },
        ],
        null,
      ]);
    const service = new UserDirectoryService(pool);
    const profile = await service.getProfile(1);
    expect(profile?.fields).toHaveLength(2);
    expect(profile?.fields[0]).toMatchObject({ key: 'birthday', isPublic: true });
    expect(profile?.fields[1]).toMatchObject({ key: 'allergies', isPublic: false });
  });
});

describe('UserDirectoryService.setFields', () => {
  it('saves no field when one of them fails', async () => {
    const { pool, conn } = makePool();
    const failure = new Error('connection lost');
    conn.execute.mockResolvedValueOnce([{ affectedRows: 1 }, null]).mockRejectedValueOnce(failure);
    const service = new UserDirectoryService(pool);
    await expect(
      service.setFields(
        7,
        [{ key: 'badge', value: 'A1', isPublic: true }, { key: 'locker', value: '42', isPublic: false }],
        ADMIN_ACTOR
      )
    ).rejects.toBe(failure);
    expect(conn.rollback).toHaveBeenCalledTimes(1);
    expect(conn.commit).not.toHaveBeenCalled();
  });

  it('upserts every field in a single transaction', async () => {
    const { pool, conn } = makePool();
    conn.execute.mockResolvedValue([{ affectedRows: 1 }, null]);
    const service = new UserDirectoryService(pool);
    await service.setFields(7, [
      { key: 'birthday', value: '1990-01-01', isPublic: true },
      { key: 'badge', value: '#42', isPublic: false },
    ], ADMIN_ACTOR);
    expect(conn.commit).toHaveBeenCalled();
    expect(conn.execute).toHaveBeenCalledTimes(2);
  });
});

describe('UserDirectoryService.exportVcf', () => {
  it('builds a .vcf with one VCARD per user with public fields included', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([
        [
          {
            id: 1,
            email: 'a@x.com',
            first_name: 'Anna',
            last_name: 'Demo',
            role: 'employee',
            employee_id: 'E-001',
            phone: '+39 000',
            position: 'Nurse',
          },
        ],
        null,
      ])
      .mockResolvedValueOnce([[{ name: 'Employee' }], null])
      .mockResolvedValueOnce([
        [{ field_key: 'birthday', field_value: '1990-01-01', is_public: 1 }],
        null,
      ]);
    const service = new UserDirectoryService(pool);
    const vcf = await service.exportVcf([1]);
    expect(vcf).toContain('FN:Anna Demo');
    expect(vcf).toContain('X-EMPLOYEE-ID:E-001');
    expect(vcf).toContain('X-BIRTHDAY:1990-01-01');
  });

  it('omits private fields from the vCard', async () => {
    const { pool, execute } = makePool();
    execute
      .mockResolvedValueOnce([
        [
          {
            id: 1,
            email: 'a@x.com',
            first_name: 'Anna',
            last_name: 'Demo',
            role: 'employee',
            employee_id: null,
            phone: null,
            position: null,
          },
        ],
        null,
      ])
      .mockResolvedValueOnce([[{ name: 'Employee' }], null])
      .mockResolvedValueOnce([
        [{ field_key: 'allergies', field_value: 'penicillin', is_public: 0 }],
        null,
      ]);
    const service = new UserDirectoryService(pool);
    const vcf = await service.exportVcf([1]);
    expect(vcf).not.toContain('penicillin');
  });
});

describe('UserDirectoryService.importVcf', () => {
  it('inserts a new user from a vCard, splitting given/family from FN if needed', async () => {
    const { pool, conn } = makePool();
    conn.execute
      .mockResolvedValueOnce([[], null]) // duplicate-email check
      .mockResolvedValueOnce([{ insertId: 5 }, null]); // INSERT user
    const service = new UserDirectoryService(pool);
    const out = await service.importVcf(
      'BEGIN:VCARD\r\nVERSION:4.0\r\nFN:Bruno Demo\r\nEMAIL:bruno@example.local\r\nEND:VCARD\r\n',
      { orgUnitId: 4, defaultPasswordHash: 'hash', createdBy: 1, actor: ADMIN_ACTOR }
    );
    expect(out.inserted).toBe(1);
    expect(out.skipped).toEqual([]);
  });

  it('stores the extra fields of a card as private', async () => {
    const { pool, conn } = makePool();
    conn.execute.mockResolvedValueOnce([[], null]).mockResolvedValueOnce([{ insertId: 5 }, null]);
    await new UserDirectoryService(pool).importVcf(
      'BEGIN:VCARD\r\nVERSION:4.0\r\nFN:Bruno Demo\r\nEMAIL:bruno@example.local\r\nX-ALLERGIES:penicillin\r\nEND:VCARD\r\n',
      { orgUnitId: 4, defaultPasswordHash: 'hash', createdBy: 1, actor: ADMIN_ACTOR }
    );
    expect(conn.execute).toHaveBeenCalledWith(expect.stringContaining('VALUES (?, ?, ?, 0)'), [5, 'allergies', 'penicillin']);
  });

  it('skips cards whose email already exists', async () => {
    const { pool, conn } = makePool();
    conn.execute.mockResolvedValueOnce([[{ id: 99 }], null]);
    const service = new UserDirectoryService(pool);
    const out = await service.importVcf(
      'BEGIN:VCARD\r\nVERSION:4.0\r\nFN:X Y\r\nEMAIL:dup@x.com\r\nEND:VCARD\r\n',
      { orgUnitId: 4, defaultPasswordHash: 'h', createdBy: 1, actor: ADMIN_ACTOR }
    );
    expect(out.inserted).toBe(0);
    expect(out.skipped[0]).toMatchObject({ email: 'dup@x.com', reason: 'email already exists' });
  });

  it('skips cards with no email', async () => {
    const { pool } = makePool();
    const service = new UserDirectoryService(pool);
    const out = await service.importVcf(
      'BEGIN:VCARD\r\nVERSION:4.0\r\nFN:No Email\r\nEND:VCARD\r\n',
      { orgUnitId: 4, defaultPasswordHash: 'h', createdBy: 1, actor: ADMIN_ACTOR }
    );
    expect(out.inserted).toBe(0);
    expect(out.skipped[0].reason).toBe('missing email');
  });

  it('invites the people it creates when asked to, returning the link', async () => {
    const sendLink = jest.spyOn(PasswordTokenService.prototype, 'sendLink').mockResolvedValue('https://app.example/l');
    const { pool, conn } = makePool();
    conn.execute.mockResolvedValueOnce([[], null]).mockResolvedValueOnce([{ insertId: 5 }, null]);
    const out = await new UserDirectoryService(pool).importVcf(
      'BEGIN:VCARD\r\nVERSION:4.0\r\nFN:Bruno Demo\r\nEMAIL:bruno@example.local\r\nEND:VCARD\r\n',
      { orgUnitId: 4, defaultPasswordHash: 'hash', sendInvitations: true, createdBy: 1, actor: ADMIN_ACTOR }
    );
    expect(sendLink).toHaveBeenCalledWith(5, 'invitation', conn);
    expect(out.invitationLinks).toEqual([{ email: 'bruno@example.local', link: 'https://app.example/l' }]);
  });
});

describe('UserDirectoryService.previewImportVcf', () => {
  it.each([
    ['an overlong name', `FN:Long Name\r\nN:Name;${'L'.repeat(101)}`, /^firstName: /],
    ['a name of one word', 'FN:Mono', /^lastName: /],
    ['an overlong phone number', `FN:A B\r\nTEL:${'5'.repeat(21)}`, /^phone: /],
    ['an overlong custom field', `FN:A B\r\nX-NOTE:${'n'.repeat(2001)}`, /value: /],
  ])('skips a card with %s, as the import does', async (_label, lines, reason) => {
    const { pool, execute, conn } = makePool();
    execute.mockResolvedValueOnce([[], null]);
    const service = new UserDirectoryService(pool);
    const vcf = `BEGIN:VCARD\r\n${lines}\r\nEMAIL:a@x.com\r\nEND:VCARD\r\n`;
    const preview = await service.previewImportVcf(vcf, ADMIN_ACTOR);
    expect(preview.rows).toEqual([expect.objectContaining({ outcome: 'skip', reason: expect.stringMatching(reason) })]);
    const { inserted, skipped } = await service.importVcf(vcf, { orgUnitId: 4, defaultPasswordHash: 'h', createdBy: 1, actor: ADMIN_ACTOR });
    expect({ inserted, skipped }).toEqual({ inserted: 0, skipped: [{ email: 'a@x.com', reason: preview.rows[0].reason }] });
    expect(conn.execute).not.toHaveBeenCalled();
  });

  it('reports create for a new email, skip for one already in the database, and writes nothing', async () => {
    const { pool, execute, conn } = makePool();
    execute.mockResolvedValueOnce([[{ email: 'dup@x.com' }], null]); // bulk existing-email lookup
    const service = new UserDirectoryService(pool);
    const out = await service.previewImportVcf(
      'BEGIN:VCARD\r\nVERSION:4.0\r\nFN:Bruno Demo\r\nEMAIL:bruno@example.local\r\nEND:VCARD\r\n' +
        'BEGIN:VCARD\r\nVERSION:4.0\r\nFN:X Y\r\nEMAIL:dup@x.com\r\nEND:VCARD\r\n',
      ADMIN_ACTOR
    );
    expect(out.rows).toEqual([
      { email: 'bruno@example.local', name: 'Bruno Demo', outcome: 'create' },
      { email: 'dup@x.com', name: 'X Y', outcome: 'skip', reason: 'email already exists' },
    ]);
    expect(conn.beginTransaction).not.toHaveBeenCalled();
  });

  it('reports skip for a card with no email, without querying the database', async () => {
    const { pool, execute } = makePool();
    const service = new UserDirectoryService(pool);
    const out = await service.previewImportVcf('BEGIN:VCARD\r\nVERSION:4.0\r\nFN:No Email\r\nEND:VCARD\r\n', ADMIN_ACTOR);
    expect(out.rows).toEqual([{ email: '', name: 'No Email', outcome: 'skip', reason: 'missing email' }]);
    expect(execute).not.toHaveBeenCalled();
  });

  it('treats a second occurrence of the same email within the file as a duplicate, matching what the real import would do', async () => {
    const { pool, execute } = makePool();
    execute.mockResolvedValueOnce([[], null]); // neither email exists yet
    const service = new UserDirectoryService(pool);
    const out = await service.previewImportVcf(
      'BEGIN:VCARD\r\nVERSION:4.0\r\nFN:First One\r\nEMAIL:same@x.com\r\nEND:VCARD\r\n' +
        'BEGIN:VCARD\r\nVERSION:4.0\r\nFN:Second One\r\nEMAIL:same@x.com\r\nEND:VCARD\r\n',
      ADMIN_ACTOR
    );
    expect(out.rows).toEqual([
      { email: 'same@x.com', name: 'First One', outcome: 'create' },
      { email: 'same@x.com', name: 'Second One', outcome: 'skip', reason: 'email already exists' },
    ]);
  });
});
