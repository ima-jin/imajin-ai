import { expect, it } from 'vitest';
import { DEFAULT_POOL_MAX, MAX_POOL_MAX, poolMax } from '../src/pool';

it('defaults each independent process to one connection', () => {
  expect(DEFAULT_POOL_MAX).toBe(1);
  expect(MAX_POOL_MAX).toBe(5);
  expect(poolMax({})).toBe(DEFAULT_POOL_MAX);
});

it.each(['1', '2', '3', '4', '5'])('accepts an explicit pool max of %s', value => {
  expect(poolMax({ DB_POOL_MAX: value })).toBe(Number(value));
});

it.each(['', '0', '-1', '6', '10', '1.5', 'NaN', 'Infinity', '1e0', ' 1', '01', '999999999999999999999'])(
  'rejects invalid pool max %j rather than silently widening the budget',
  value => expect(() => poolMax({ DB_POOL_MAX: value })).toThrow('DB_POOL_MAX'),
);
