import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { submitLocalContact } from '../api/contactDelivery';
import type { ContactSubmissionInput } from '../api/mailBridge';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'racforge-receipt-test-'));
const file = path.join(directory, 'contactInquiries.json');
const input: ContactSubmissionInput = {
  firstName: 'Synthetic', lastName: 'Test', email: 'test@example.invalid',
  phoneNumber: '0000000000', subject: 'Synthetic enquiry',
  message: 'Local test only', portal: 'contact', isBdmApplication: false
};
try {
  const legacy = { firstName: 'Legacy', createdAt: '2020-01-01T00:00:00Z' };
  fs.writeFileSync(file, JSON.stringify([legacy]), { mode: 0o600 });
  let release!: () => void;
  const block = new Promise<void>(resolve => { release = resolve; });
  const attempts: string[] = [];
  const first = submitLocalContact(input, directory, async leg => {
    attempts.push(leg);
    if (leg === 'admin') await block;
    else throw new Error('Simulated ambiguous result');
  });
  const concurrent = await submitLocalContact(input, directory, async () => {
    assert.fail('Concurrent duplicate must not dispatch');
  });
  assert.equal(concurrent.duplicate, true);
  assert.equal(concurrent.emailSent, false);
  release();
  const original = await first;
  assert.equal(original.receiptId, concurrent.receiptId);
  assert.equal(original.adminEmailSent, true);
  assert.equal(original.userEmailSent, false);
  const repeated = await submitLocalContact(input, directory, async () => {
    assert.fail('Retry must not dispatch again');
  });
  assert.equal(repeated.receiptId, original.receiptId);
  assert.equal(repeated.duplicate, true);
  assert.deepEqual(attempts, ['admin', 'user']);
  const records = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(records.length, 2);
  assert.deepEqual(records[0], legacy);
  assert.deepEqual(records[1].delivery, { admin: 'accepted', user: 'uncertain' });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  const next = await submitLocalContact({ ...input, subject: 'A different enquiry' }, directory, async () => {});
  assert.equal(next.duplicate, false);
  assert.equal(next.emailSent, true);
  assert.notEqual(next.receiptId, original.receiptId);

  fs.writeFileSync(file, 'invalid-json\n');
  await assert.rejects(submitLocalContact(input, directory, async () => {
    assert.fail('Corrupt store must never dispatch');
  }));
  assert.equal(fs.readFileSync(file, 'utf8'), 'invalid-json\n');
  console.log('CONTACT_RECEIPT_IDEMPOTENCY_PASSED');
} finally {
  fs.rmSync(directory, { recursive: true, force: true });
}
