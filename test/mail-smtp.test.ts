import { createServer, type Server } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSmtpMailer } from '../src/mail.js';

/**
 * The SMTP mailer against a small mail server that keeps what it receives:
 * a message with HTML and an attachment leaves as one email with both.
 */

let server: Server;
let port = 0;
const received: string[] = [];

beforeAll(async () => {
  server = createServer((socket) => {
    let data = false;
    let buffer = '';
    let message = '';
    socket.write('220 test ESMTP\r\n');
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      for (let at = buffer.indexOf('\r\n'); at >= 0; at = buffer.indexOf('\r\n')) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        if (data) {
          if (line === '.') {
            data = false;
            received.push(message);
            message = '';
            socket.write('250 queued\r\n');
          } else message += `${line}\n`;
          continue;
        }
        const verb = line.slice(0, 4).toUpperCase();
        if (verb === 'EHLO' || verb === 'HELO') socket.write('250-test\r\n250 8BITMIME\r\n');
        else if (verb === 'DATA') {
          data = true;
          socket.write('354 go on\r\n');
        } else if (verb === 'QUIT') socket.end('221 bye\r\n');
        else socket.write('250 ok\r\n');
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as { port: number }).port;
});
afterAll(() => {
  server?.close();
});

describe('the SMTP mailer', () => {
  it('sends the text, the HTML and the attachments in one email', async () => {
    const mailer = createSmtpMailer({ smtpUrl: `smtp://127.0.0.1:${port}?ignoreTLS=true`, from: 'Dashboards <dashboards@example.com>' });
    await mailer.send({
      to: 'ana@example.com',
      subject: 'Sales · Last 7 days',
      text: 'Sales: 210',
      html: '<p>Sales: <strong>210</strong></p>',
      attachments: [{ filename: 'sales.csv', content: 'campaign;sales\nA;1\n', contentType: 'text/csv; charset=utf-8' }],
    });
    expect(received).toHaveLength(1);
    const raw = received[0]!;
    expect(raw).toMatch(/^To: ana@example\.com$/m);
    expect(raw).toMatch(/multipart\/mixed/);
    expect(raw).toMatch(/text\/plain/);
    expect(raw).toMatch(/text\/html/);
    expect(raw).toMatch(/filename=sales\.csv/);
  });
});
