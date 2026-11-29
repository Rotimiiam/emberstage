import test from 'node:test';
import assert from 'node:assert/strict';
import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';

process.env.NODE_ENV = 'test';
process.env.ENCRYPTION_SECRET = 'isolated-ses-mailer-test-secret';
process.env.APP_BASE_URL = 'https://account.example.com';
process.env.SES_FROM_EMAIL = 'noreply@example.com';
process.env.SES_REGION = 'us-east-1';
process.env.AWS_EC2_METADATA_DISABLED = 'true';
const { mailer } = await import('../src/ses-mailer.js');
const link = 'https://account.example.com/app#verify-email=' + 'a'.repeat(64);

test('SES command uses the configured sender, one recipient and no retries', async t => {
  let calls = 0;
  t.mock.method(SESv2Client.prototype, 'send', async function (command, options) {
    calls++;
    assert.ok(command instanceof SendEmailCommand);
    assert.equal(await this.config.maxAttempts(), 1);
    assert.equal(await this.config.region(), 'us-east-1');
    assert.equal(command.input.FromEmailAddress, 'noreply@example.com');
    assert.deepEqual(command.input.Destination, { ToAddresses: ['owner@example.com'] });
    assert.equal(command.input.Content.Simple.Subject.Data, 'Confirm your Emberstage email');
    assert.ok(command.input.Content.Simple.Body.Text.Data.includes(link));
    assert.ok(options.abortSignal instanceof AbortSignal);
    return { MessageId: 'synthetic' };
  });
  await mailer.send({ to: 'owner@example.com', link });
  assert.equal(calls, 1);
});

test('SES failures never expose provider diagnostics or trigger another attempt', async t => {
  let calls = 0;
  t.mock.method(SESv2Client.prototype, 'send', async () => {
    calls++;
    throw new Error('PRIVATE_PROVIDER_PAYLOAD secret=synthetic');
  });
  await assert.rejects(mailer.send({ to: 'owner@example.com', link }), error => {
    assert.equal(error.message, 'VERIFICATION_EMAIL_SEND_FAILED');
    assert.doesNotMatch(error.stack, /PRIVATE_PROVIDER_PAYLOAD|secret=synthetic/);
    return true;
  });
  assert.equal(calls, 1);
});

test('SES send timeout aborts at ten seconds without another attempt', async t => {
  let signal, calls = 0;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(SESv2Client.prototype, 'send', (_command, options) => {
    calls++;
    signal = options.abortSignal;
    return new Promise(() => {});
  });
  const pending = mailer.send({ to: 'owner@example.com', link });
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(10_000);
  await assert.rejects(pending, { message: 'VERIFICATION_EMAIL_SEND_FAILED' });
  assert.equal(signal.aborted, true);
  assert.equal(calls, 1);
});
