/**
 * GET /api/ops/payments-attention — money that needs a person.
 *
 * Empty and `enabled: false` until payments are on. Before then every
 * booking is unpaid as far as the ledger knows, and the list would be noise.
 */

import { json, requireOwner } from '../../_shared/lib.js';
import { attentionList } from '../../_shared/order-payments.js';

export async function onRequestGet({ request, env }) {
  const who = await requireOwner(request, env.DB);
  if (who instanceof Response) return who;
  const items = await attentionList(env);
  return json({ enabled: items !== null, items: items ?? [] });
}
