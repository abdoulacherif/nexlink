import nodemailer from 'nodemailer';

const transporter = nodemailer.createTransport({
  service: 'gmail',
  auth: {
    user: process.env.GMAIL_USER,
    pass: process.env.GMAIL_APP_PASSWORD,
  },
});

export async function sendWelcomeEmail(name: string, email: string) {
  await transporter.sendMail({
    from: `Kontak <${process.env.GMAIL_USER}>`,
    to: email,
    subject: 'Bienvenue sur Kontak !',
    html: `<p>Bonjour ${name},</p><p>Ton compte Kontak a bien été créé. Bienvenue dans le réseau !</p>`,
  });
}

export async function sendConfirmationEmail(name: string, email: string, link: string) {
  await transporter.sendMail({
    from: `Kontak <${process.env.GMAIL_USER}>`,
    to: email,
    subject: 'Confirme ton adresse email — Kontak',
    html: `<p>Bonjour ${name},</p><p>Clique sur le lien ci-dessous pour confirmer ton adresse email et activer ton compte Kontak :</p><p><a href="${link}">Confirmer mon compte</a></p><p>Si tu n'es pas à l'origine de cette inscription, ignore cet email.</p>`,
  });
}

export async function sendAdminNotifEmail(name: string, email: string, phone: string) {
  await transporter.sendMail({
    from: `Kontak <${process.env.GMAIL_USER}>`,
    to: process.env.GMAIL_USER,
    subject: 'Nouveau membre inscrit',
    html: `<p>Nom: ${name}</p><p>Email: ${email}</p><p>WhatsApp: ${phone}</p>`,
  });
}

// Envoi groupé. L'expéditeur technique reste l'adresse Kontak ; le nom de
// l'utilisateur apparaît dans l'expéditeur et "Répondre à" pointe vers son email.
export async function sendBulkMail(
  subject: string,
  htmlBody: string,
  recipients: string[],
  sender?: { name: string; email: string }
) {
  const chunkSize = 40;
  const fromName = sender ? `${sender.name} (via Kontak)` : 'Kontak';
  for (let i = 0; i < recipients.length; i += chunkSize) {
    const chunk = recipients.slice(i, i + chunkSize);
    await transporter.sendMail({
      from: `${fromName} <${process.env.GMAIL_USER}>`,
      replyTo: sender?.email || undefined,
      to: process.env.GMAIL_USER,
      bcc: chunk,
      subject,
      html: htmlBody,
    });
  }
}
