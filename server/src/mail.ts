/**
 * Sends the sign-in code by email through the Hostinger Mail API. Configured
 * with MAIL_API_TOKEN and MAIL_MAILBOX_ID. Without them (local development)
 * the code is printed to the server log instead.
 */
const TOKEN = process.env.MAIL_API_TOKEN;
const MAILBOX = process.env.MAIL_MAILBOX_ID;

export const mailConfigured = Boolean(TOKEN && MAILBOX);

export async function sendCode(email: string, code: string): Promise<void> {
  if (!mailConfigured) {
    console.log(`[dev] sign-in code for ${email}: ${code}`);
    return;
  }
  const res = await fetch(`https://api.mail.hostinger.com/api/v1/mailboxes/${MAILBOX}/send`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      to: [email],
      displayName: 'X1 Badminton',
      subject: `${code} is your X1 Badminton sign-in code`,
      text: `Your X1 Badminton sign-in code is ${code}\n\nIt is valid for 10 minutes. If you did not ask for it, you can ignore this email.`,
      html: `<p>Your X1 Badminton sign-in code is</p><p style="font-size:28px;font-weight:700;letter-spacing:4px">${code}</p><p>It is valid for 10 minutes. If you did not ask for it, you can ignore this email.</p>`,
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`mail service answered ${res.status}`);
}
