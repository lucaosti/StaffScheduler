import { decrypt, encrypt } from '../utils/encryption';

const key = Buffer.alloc(32, 1);

describe('encryption', () => {
  it('gives back the text it encrypted', () => {
    expect(decrypt(encrypt('s3cret-è', key), key)).toBe('s3cret-è');
  });

  it('hides the text and never repeats a result', () => {
    const stored = encrypt('s3cret', key);
    expect(Buffer.from(stored, 'base64').toString('latin1')).not.toContain('s3cret');
    expect(encrypt('s3cret', key)).not.toBe(stored);
  });

  it('refuses another key and a changed value', () => {
    const stored = encrypt('s3cret', key);
    expect(() => decrypt(stored, Buffer.alloc(32, 2))).toThrow();
    const changed = Buffer.from(stored, 'base64');
    changed[changed.length - 1] ^= 1;
    expect(() => decrypt(changed.toString('base64'), key)).toThrow();
  });
});
