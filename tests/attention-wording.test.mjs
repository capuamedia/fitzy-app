// node --no-warnings --test tests/attention-wording.test.mjs
// Every reason the payments code can put on the ops attention list has its
// own wording. An unlisted one falls back to "Check it in Stripe", which for
// some reasons (a fee that is not yet a debt) is the wrong instruction.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { R } from './d1.mjs';

test('every attention reason has ops wording', () => {
  const payments = readFileSync(R + '/functions/_shared/payments.js', 'utf8');
  const wiring = readFileSync(R + '/functions/_shared/order-payments.js', 'utf8');
  const start = payments.indexOf('export async function paymentsNeedingAttention');
  assert.ok(start > 0);
  const end = payments.indexOf('\nexport ', start + 10);
  const body = payments.slice(start, end);
  const reasons = new Set([...body.matchAll(/'([a-z]+(?:_[a-z]+)+)'/g)].map((m) => m[1]));
  const table = wiring.slice(wiring.indexOf('const REASONS = {'), wiring.indexOf('function explain'));
  const known = new Set([...table.matchAll(/^\s+([a-z_]+): \[/gm)].map((m) => m[1]));
  // Words in that function that are statuses or column values, not reasons.
  const notReasons = new Set(['not_charged', 'not_required', 'settled_outside', 'requires_action', 'past_due', 'en_route', 'no_access', 'cancellation_fee']);
  const missing = [...reasons].filter((r) => !known.has(r) && !notReasons.has(r));
  for (const r of ['late_fee_undecided', 'subscription_ending', 'cancel_unconfirmed', 'resume_unconfirmed']) assert.ok(known.has(r), r);
  assert.deepEqual(missing.filter((r) => /unpaid|undecided|unconfirmed|ending|failed|blocked|due$|mismatch|reopened|overpaid|unexpected|not_ended|not_called_off|after_payment|no_answer|amount$/.test(r)), []);
});
