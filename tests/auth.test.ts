import { describe, expect, it } from 'vitest';
import { hashPassword, passwordNeedsRehash, verifyPassword } from '../src/wiki/auth';
import { config } from '../src/wiki/config';

describe('password hashing', () => {
  it('hashes with the configured iteration count and verifies', async () => {
    const stored = await hashPassword('correct horse battery');
    expect(stored.split('$')[1]).toBe(String(config.passwordIterations));
    expect(await verifyPassword('correct horse battery', stored)).toBe(true);
    expect(await verifyPassword('wrong', stored)).toBe(false);
    expect(passwordNeedsRehash(stored)).toBe(false);
  });

  it('still verifies hashes made with another iteration count, and flags them for re-hashing', async () => {
    const saved = config.passwordIterations;
    config.passwordIterations = 100_000;
    const old = await hashPassword('correct horse battery');
    config.passwordIterations = saved;
    expect(await verifyPassword('correct horse battery', old)).toBe(true);
    expect(passwordNeedsRehash(old)).toBe(true);
  });
});
