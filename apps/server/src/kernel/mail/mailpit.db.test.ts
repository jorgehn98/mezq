import { afterAll, describe, expect, it } from 'vitest';
import { mailpitUrl } from '../testing/db.ts';
import { mailpitMailer } from './mailpit.ts';

const sent: string[] = [];
afterAll(async () => {
  if (sent.length > 0) {
    await fetch(new URL('/api/v1/messages', mailpitUrl), { method: 'DELETE', body: JSON.stringify({ IDs: sent }) });
  }
});

describe('mailpitMailer against the local stack', () => {
  it('delivers the message to Mailpit as sent', async () => {
    const mailer = mailpitMailer({ url: mailpitUrl, from: { email: 'no-reply@mezq.test', name: 'Mezq' } });
    const subject = `Prueba ${crypto.randomUUID()}`;
    const { ids } = await mailer.send({
      to: [{ email: 'ana@example.test', name: 'Ana' }],
      subject,
      text: 'cuerpo de prueba',
      html: '<p>cuerpo de prueba</p>',
    });
    sent.push(...ids);
    const stored = (await (await fetch(new URL(`/api/v1/message/${ids[0]}`, mailpitUrl))).json()) as {
      From: { Address: string };
      To: { Address: string; Name: string }[];
      Subject: string;
      Text: string;
    };
    expect(stored.From.Address).toBe('no-reply@mezq.test');
    expect(stored.To).toEqual([{ Address: 'ana@example.test', Name: 'Ana' }]);
    expect(stored.Subject).toBe(subject);
    expect(stored.Text.trim()).toBe('cuerpo de prueba');
  });
});
