import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
import { config } from './config.js';

let client;
let clientRegion;

export function normalizeEmail(value) {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  if (email.length > 254 || /[\s\x00-\x1f\x7f]/u.test(email) ||
      !/^[^@]+@[^@.]+(?:\.[^@.]+)+$/.test(email)) return null;
  return email;
}

export function verificationAvailable() {
  if (!normalizeEmail(config.SES_FROM_EMAIL)) return false;
  try {
    const url = new URL(config.APP_BASE_URL);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password &&
      (!config.IS_PROD || url.protocol === 'https:');
  } catch { return false; }
}

// Default SDK credential resolution supports the scoped EC2 instance profile.
// Lazy construction prevents any credential lookup until an admitted send.
export const mailer = {
  async send({ to, link, subject, text }) {
    if (!verificationAvailable()) throw new Error('VERIFICATION_EMAIL_UNAVAILABLE');
    const controller = new AbortController();
    let timer;
    try {
      if (!client || clientRegion !== config.SES_REGION) {
        client?.destroy();
        clientRegion = config.SES_REGION;
        client = new SESv2Client({ region: clientRegion, maxAttempts: 1 });
      }
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error('VERIFICATION_EMAIL_SEND_FAILED'));
        }, 10_000);
      });
      await Promise.race([client.send(new SendEmailCommand({
        FromEmailAddress: normalizeEmail(config.SES_FROM_EMAIL),
        Destination: { ToAddresses: [to] },
        Content: { Simple: {
          Subject: { Data: subject || 'Confirm your Emberstage email', Charset: 'UTF-8' },
          Body: { Text: { Data: text || `Sign in to your Emberstage account, then confirm your email:\n\n${link}\n\nThis link expires in 24 hours. If you did not create this account, ignore this email.`, Charset: 'UTF-8' } }
        } }
      }), { abortSignal: controller.signal }), timeout]);
    } catch {
      // Never propagate provider responses, credentials, or link-bearing errors.
      throw new Error('VERIFICATION_EMAIL_SEND_FAILED');
    } finally { clearTimeout(timer); }
  }
};
