import type { VercelRequest, VercelResponse } from '@vercel/node';
import { supabaseAdmin } from '../../lib/supabaseAdmin';
import { sendConfirmationEmail } from '../../lib/mailer';
import { applyCors } from '../../lib/cors';

function genReferralCode(): string {
  return Math.random().toString(36).slice(2, 8).toUpperCase();
}

const SITE_URL = process.env.SITE_URL || 'https://kontaks.vercel.app';

function sanitize(str: string): string {
  return str.replace(/</g, '&lt;').replace(/>/g, '&gt;').trim();
}

// Réponse identique que l'email existe ou non (pas d'énumération d'emails)
const NEUTRAL = { ok: true, pendingConfirmation: true };

// Renvoie le lien uniquement si le compte existe ET n'est pas encore confirmé
async function resendIfPending(userId: string, email: string, name: string) {
  try {
    const { data } = await supabaseAdmin.auth.admin.getUserById(userId);
    if (!data.user || data.user.email_confirmed_at) return;

    const { data: link, error } = await supabaseAdmin.auth.admin.generateLink({
      type: 'magiclink',
      email,
      options: { redirectTo: `${SITE_URL}/confirmation` },
    });
    if (error || !link.properties?.action_link) {
      console.error('[signup] renvoi: lien non généré', error);
      return;
    }
    await sendConfirmationEmail(sanitize(name), email, link.properties.action_link);
  } catch (err) {
    console.error('[signup] renvoi mail échoué:', err);
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (applyCors(req, res)) return;
  if (req.method !== 'POST') return res.status(405).json({ error: 'Méthode non autorisée' });

  const { name, phone, email, password, country, city, business, sector, referredBy } = req.body || {};

  if (!name || !phone || !email || !password || !country || !city || !business || !sector) {
    return res.status(400).json({ error: 'Merci de remplir tous les champs.' });
  }

  const cleanEmail = String(email).trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    return res.status(400).json({ error: "Format d'email invalide." });
  }

  const cleanPhone = String(phone).replace(/\D/g, '');
  if (cleanPhone.length < 8 || cleanPhone.length > 15) {
    return res.status(400).json({ error: 'Numéro WhatsApp invalide.' });
  }

  if (String(password).length < 8) {
    return res.status(400).json({ error: 'Le mot de passe doit contenir au moins 8 caractères.' });
  }

  // 1. Email déjà utilisé : renvoi éventuel, réponse neutre
  const { data: existing } = await supabaseAdmin
    .from('profiles')
    .select('user_id')
    .eq('email', cleanEmail)
    .maybeSingle();

  if (existing) {
    await resendIfPending(existing.user_id, cleanEmail, String(name));
    return res.status(200).json(NEUTRAL);
  }

  // 2. Nouveau compte (non confirmé) + lien de confirmation
  const { data, error: linkError } = await supabaseAdmin.auth.admin.generateLink({
    type: 'signup',
    email: cleanEmail,
    password: String(password),
    options: { redirectTo: `${SITE_URL}/confirmation` },
  });

  if (linkError && /password/i.test(linkError.message)) {
    return res.status(400).json({ error: linkError.message });
  }
  if (linkError || !data.user) {
    // Auth déjà présent sans fiche, ou erreur : réponse neutre, erreur tracée
    console.error('[signup] generateLink:', linkError);
    return res.status(200).json(NEUTRAL);
  }

  const userId = data.user.id;
  const actionLink = data.properties?.action_link;
  if (!actionLink) {
    await supabaseAdmin.auth.admin.deleteUser(userId);
    return res.status(500).json({ error: 'Erreur serveur. Réessaie.' });
  }

  const { error: insertError } = await supabaseAdmin.from('profiles').insert({
    user_id: userId,
    nom: sanitize(String(name)),
    whatsapp: cleanPhone,
    email: cleanEmail,
    pays: sanitize(String(country)),
    ville: sanitize(String(city)),
    business: sanitize(String(business)),
    secteur: sanitize(String(sector)),
    referral_code: genReferralCode(),
    referred_by: referredBy ? sanitize(String(referredBy)) : null,
  });

  if (insertError) {
    console.error('[signup] insert profil:', insertError);
    await supabaseAdmin.auth.admin.deleteUser(userId);
    return res.status(400).json({ error: 'Impossible de créer le compte. Réessaie.' });
  }

  // 3. Envoi du mail : attendu. Si l'envoi échoue, le compte est annulé
  //    pour que l'utilisateur puisse réessayer, et il voit le message.
  try {
    await sendConfirmationEmail(sanitize(String(name)), cleanEmail, actionLink);
  } catch (err) {
    console.error('[signup] envoi mail de confirmation échoué:', err);
    await supabaseAdmin.from('profiles').delete().eq('user_id', userId);
    await supabaseAdmin.auth.admin.deleteUser(userId);
    return res.status(503).json({
      error: "Impossible d'envoyer l'email de confirmation. Réessaie dans quelques minutes.",
    });
  }

  // 4. Parrainage : crédit du parrain après un envoi réussi
  if (referredBy) {
    Promise.resolve(
      supabaseAdmin.rpc('reward_referrer', {
        p_referral_code: sanitize(String(referredBy)),
        p_new_user_email: cleanEmail,
      })
    ).then(() => {}, (err) => console.error('[signup] reward_referrer:', err));
  }

  return res.status(200).json({ ok: true, pendingConfirmation: true });
}
