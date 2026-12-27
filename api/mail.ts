import type { VercelRequest, VercelResponse } from '@vercel/node';
import { requireAuth } from '../lib/auth';
import { supabaseAdmin } from '../lib/supabaseAdmin';
import { sendBulkMail } from '../lib/mailer';

const MAX_RECIPIENTS = 200;
const MAX_MANUEL = 50;
const MAX_CAMPAIGNS_PER_HOUR = 5;
const MAX_SUBJECT = 150;
const MAX_BODY = 5000;
const EMAIL_RE = /^[^\s@,<>"';]+@[^\s@,<>"';]+\.[^\s@,<>"';]+$/;

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export default requireAuth(async (req, res, session) => {
  if (req.method === 'GET') {
    // Aucun email n'est renvoyé ici : seulement de quoi choisir les membres.
    const { data: members } = await supabaseAdmin
      .from('profiles')
      .select('user_id, nom, business, secteur, ville')
      .not('email', 'is', null)
      .order('created_at', { ascending: false })
      .limit(1000);

    const { data: campaigns } = await supabaseAdmin
      .from('mail_campaigns')
      .select('id, subject, method, recipients_count, created_at')
      .eq('user_id', session.userId)
      .order('created_at', { ascending: false })
      .limit(50);

    const { data: me } = await supabaseAdmin
      .from('profiles')
      .select('credits')
      .eq('user_id', session.userId)
      .maybeSingle();

    return res.status(200).json({
      members: members || [],
      campaigns: campaigns || [],
      credits: me?.credits ?? 0,
    });
  }

  if (req.method === 'POST') {
    const { subject, body, memberIds, manualEmails, method } = req.body || {};

    if (method !== 'manuel' && method !== 'automatique') {
      return res.status(400).json({ error: 'Méthode invalide.' });
    }
    if (typeof subject !== 'string' || !subject.trim() || subject.length > MAX_SUBJECT || /[\r\n]/.test(subject)) {
      return res.status(400).json({ error: `L'objet doit faire entre 1 et ${MAX_SUBJECT} caractères, sur une seule ligne.` });
    }
    if (typeof body !== 'string' || !body.trim() || body.length > MAX_BODY) {
      return res.status(400).json({ error: `Le message doit faire entre 1 et ${MAX_BODY} caractères.` });
    }

    const ids: string[] = Array.isArray(memberIds)
      ? memberIds.filter((x: any) => typeof x === 'string' && x.length > 0 && x.length < 100)
      : [];
    const manual: string[] = Array.isArray(manualEmails)
      ? manualEmails.map((e: any) => String(e).trim().toLowerCase()).filter(Boolean)
      : [];

    if (manual.some((e) => !EMAIL_RE.test(e))) {
      return res.status(400).json({ error: 'Une adresse email saisie est invalide.' });
    }

    // Les emails des membres sont retrouvés ici, côté serveur.
    let memberEmails: string[] = [];
    if (ids.length > 0) {
      const { data: rows } = await supabaseAdmin
        .from('profiles')
        .select('email')
        .in('user_id', ids)
        .not('email', 'is', null);
      memberEmails = (rows || []).map((r: any) => String(r.email).toLowerCase());
    }

    const recipients: string[] = Array.from(new Set([...memberEmails, ...manual]));

    if (recipients.length === 0) {
      return res.status(400).json({ error: 'Choisis au moins un destinataire.' });
    }
    if (recipients.length > MAX_RECIPIENTS) {
      return res.status(400).json({ error: `Maximum ${MAX_RECIPIENTS} destinataires par campagne.` });
    }
    if (method === 'manuel' && recipients.length > MAX_MANUEL) {
      return res.status(400).json({ error: `En mode manuel, maximum ${MAX_MANUEL} destinataires.` });
    }

    // Limite de fréquence
    const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const { count: recent } = await supabaseAdmin
      .from('mail_campaigns')
      .select('*', { count: 'exact', head: true })
      .eq('user_id', session.userId)
      .gte('created_at', since);
    if ((recent ?? 0) >= MAX_CAMPAIGNS_PER_HOUR) {
      return res.status(429).json({ error: 'Trop de campagnes en une heure. Réessaie plus tard.' });
    }

    // 2 crédits par email, vérifiés côté serveur
    const cost = recipients.length * 2;
    const { data: profile, error: profErr } = await supabaseAdmin
      .from('profiles')
      .select('credits')
      .eq('user_id', session.userId)
      .maybeSingle();
    if (profErr || !profile) return res.status(400).json({ error: 'Profil introuvable.' });

    const credits = profile.credits || 0;
    if (credits < cost) {
      return res.status(402).json({
        error: `Crédits insuffisants : il te faut ${cost} crédits (2 par email), il t'en reste ${credits}.`,
        credits,
        needed: cost,
      });
    }

    const { data: senderProfile } = await supabaseAdmin
      .from('profiles')
      .select('nom, email')
      .eq('user_id', session.userId)
      .maybeSingle();
    const sender = senderProfile
      ? { name: senderProfile.nom, email: senderProfile.email }
      : undefined;

    // Le message est envoyé comme texte : le HTML est neutralisé.
    const safeHtml = escapeHtml(body).replace(/\r?\n/g, '<br>');

    if (method === 'automatique') {
      try {
        await sendBulkMail(subject.trim(), safeHtml, recipients, sender);
      } catch (err: any) {
        return res.status(500).json({ error: err.message || "Erreur lors de l'envoi automatique." });
      }
    }

    const { error: deductErr } = await supabaseAdmin
      .from('profiles')
      .update({ credits: credits - cost })
      .eq('user_id', session.userId);
    if (deductErr) return res.status(400).json({ error: deductErr.message });

    await supabaseAdmin.from('mail_campaigns').insert({
      user_id: session.userId,
      subject: subject.trim(),
      body,
      recipients_count: recipients.length,
      method,
    });

    return res.status(200).json({
      ok: true,
      method,
      creditsSpent: cost,
      creditsRemaining: credits - cost,
      // Renvoyé seulement en mode manuel, pour ouvrir l'application mail.
      ...(method === 'manuel' ? { recipients } : {}),
    });
  }

  return res.status(405).json({ error: 'Méthode non autorisée' });
});
