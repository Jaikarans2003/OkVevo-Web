import { selfcheck, selfcheckNegative } from '../src/lib/fal/verifyWebhook.ts';

selfcheck();
await selfcheckNegative();

// Route ordering: signature verification MUST run before the reply is saved.
// The webhook never charges or copies files; the timer and wait route do (W3b).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const route = readFileSync(
  path.join(import.meta.dirname, '..', 'src', 'app', 'api', 'webhooks', 'fal', 'route.ts'),
  'utf8'
);
const verifyIdx = route.indexOf('vendors.fal.readWebhook(');
const saveIdx = route.indexOf('saveWebhookResult({');
assert.ok(verifyIdx >= 0 && saveIdx > verifyIdx, 'webhook must verify before saving');
assert.ok(
  route.indexOf('!event.ok') > verifyIdx && route.indexOf('!event.ok') < saveIdx,
  'unsigned webhooks must be rejected before save'
);
assert.ok(!/settleFalJob|finishJob|copyVendorOutputToStorage/.test(route), 'the webhook never charges or copies files');
const adapter = readFileSync(
  path.join(import.meta.dirname, '..', 'src', 'lib', 'media', 'vendors', 'fal.ts'),
  'utf8'
);
const read = adapter.slice(adapter.indexOf('async readWebhook('));
assert.ok(read.indexOf('verifyFalWebhook(') >= 0, 'readWebhook must verify the signature');
assert.ok(
  read.indexOf('if (!auth.ok)') > read.indexOf('verifyFalWebhook(') &&
    read.indexOf('if (!auth.ok)') < read.indexOf('JSON.parse('),
  'readWebhook must refuse unsigned deliveries before reading them'
);
const save = readFileSync(path.join(import.meta.dirname, '..', 'src', 'lib', 'media', 'webhookSave.ts'), 'utf8');
assert.ok(save.includes('idempotency_key') && save.includes('vendor_request_id'), 'webhook must match its attempt before saving');

console.log('check-fal-webhook: ok');
