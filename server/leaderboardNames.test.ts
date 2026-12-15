import { expect, it } from 'vitest';
import { allocateLeaderboardAlias } from './leaderboardNames';

it('allocates two distinct adjectives and a noun and retries case-insensitive collisions', () => {
  const values = [0,0,0,1,1,1];
  const checked: string[] = [];
  const result = allocateLeaderboardAlias(name => {
    checked.push(name);
    return checked.length === 1;
  }, () => values.shift()!);
  expect(checked).toEqual(['amber azure acorn','azure bright alder']);
  expect(result).toBe('Azure Bright Alder');
});
