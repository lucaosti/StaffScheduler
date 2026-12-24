import { settleWithin, within } from '../utils/timeout';

const never = new Promise<string>(() => undefined);
const late = () => new Error('too late');

describe('within', () => {
  it('passes on what the promise comes to in time', async () => {
    await expect(within(Promise.resolve('done'), 1_000, late)).resolves.toBe('done');
    await expect(within(Promise.reject(new Error('refused')), 1_000, late)).rejects.toThrow('refused');
  });

  it('rejects with the given error once the time is up', async () => {
    await expect(within(never, 5, late)).rejects.toThrow('too late');
  });
});

describe('settleWithin', () => {
  it('gives the fallback when the promise is late or fails, its value otherwise', async () => {
    await expect(settleWithin(Promise.resolve('done'), 1_000, 'fallback')).resolves.toBe('done');
    await expect(settleWithin(Promise.reject(new Error('refused')), 1_000, 'fallback')).resolves.toBe('fallback');
    await expect(settleWithin(never, 5, 'fallback')).resolves.toBe('fallback');
  });
});
