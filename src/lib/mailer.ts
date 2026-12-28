import "server-only";
import nodemailer from "nodemailer";

const transport = nodemailer.createTransport({
  host: process.env.SMTP_HOST || "127.0.0.1",
  port: Number(process.env.SMTP_PORT || 25),
  secure: false,
  tls: { rejectUnauthorized: false },
});

export async function sendMail(to: string, subject: string, html: string, text?: string): Promise<void> {
  await transport.sendMail({
    from: process.env.MAIL_FROM || "Szyfr <no-reply@kingops.eu>",
    to,
    subject,
    text: text || html.replace(/<[^>]+>/g, " "),
    html,
  });
}

export function verifyEmailTemplate(username: string, link: string): string {
  return `
  <div style="font-family:system-ui,Segoe UI,Roboto,sans-serif;max-width:480px;margin:auto;color:#18181b">
    <h2 style="color:#0f766e">Szyfr — potwierdź e-mail</h2>
    <p>Cześć ${username}, potwierdź adres e-mail, aby aktywować konto:</p>
    <p><a href="${link}" style="display:inline-block;background:#0f766e;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none">Potwierdź e-mail</a></p>
    <p style="color:#71717a;font-size:13px">Jeśli to nie Ty, zignoruj tę wiadomość. Link wygaśnie za 24 godziny.</p>
  </div>`;
}
