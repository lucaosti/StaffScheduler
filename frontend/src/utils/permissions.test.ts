import { can } from './permissions';

describe('can', () => {
  it('accepts any one of the codes', () => {
    expect(can({ permissions: ['delegation.self'] }, 'delegation.manage', 'delegation.self')).toBe(true);
    expect(can({ permissions: ['report.read'] }, 'delegation.manage', 'delegation.self')).toBe(false);
  });

  it('refuses while the permissions are unknown', () => {
    expect(can(null, 'report.read')).toBe(false);
    expect(can({}, 'report.read')).toBe(false);
    expect(can({ permissions: [] }, 'report.read')).toBe(false);
  });
});
