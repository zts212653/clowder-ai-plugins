import assert from 'node:assert/strict';
import test from 'node:test';
import { governanceDispatchSchema } from './governance.js';

test('F163 accepts typed health and verification requests', () => {
  assert.ok(governanceDispatchSchema.safeParse({ operation: 'f163.health_report', input: {} }).success);
  assert.ok(governanceDispatchSchema.safeParse({
    operation: 'f163.verification.action',
    input: { anchor: 'F188', action: 'confirm', actor: 'viewer' },
  }).success);
});

test('F163 rejects client-supplied scope and unconfirmed orphan repair', () => {
  assert.equal(governanceDispatchSchema.safeParse({ operation: 'f163.health_report', input: { ownerUserId: 'other' } }).success, false);
  assert.equal(governanceDispatchSchema.safeParse({ operation: 'f163.orphan_edges.apply', input: { confirm: false } }).success, false);
});
