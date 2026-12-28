import type { VercelRequest, VercelResponse } from '@vercel/node';
import { requireAuth } from '../../lib/auth';
import { supabaseAdmin } from '../../lib/supabaseAdmin';

export default requireAuth(async (req: VercelRequest, res: VercelResponse, session) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Méthode non autorisée' });

  const planId = typeof req.body?.planId === 'string' ? req.body.planId : '';
  if (!planId) return res.status(400).json({ error: 'planId requis' });

  // Le prix vient de la base, jamais du navigateur
  const { data: plan } = await supabaseAdmin
    .from('subscription_plans')
    .select('id, name, price')
    .eq('id', planId)
    .eq('active', true)
    .maybeSingle();
  if (!plan) return res.status(400).json({ error: 'Forfait introuvable.' });
  const price = Number(plan.price);

  const { data: profile } = await supabaseAdmin
    .from('profiles')
    .select('solde')
    .eq('user_id', session.userId)
    .maybeSingle();
  const solde = profile?.solde || 0;

  // Solde insuffisant : le client basculera vers le paiement LeekPay
  if (solde < price) {
    return res.status(200).json({ paid: false, price, planName: plan.name });
  }

  const { data: upd, error } = await supabaseAdmin
    .from('profiles')
    .update({ solde: solde - price })
    .eq('user_id', session.userId)
    .eq('solde', solde)
    .select('solde');
  if (error) return res.status(400).json({ error: error.message });
  if (!upd || upd.length === 0) return res.status(409).json({ error: 'Solde modifié, réessaie.' });

  await supabaseAdmin.from('subscription_requests').insert({
    user_id: session.userId,
    plan_id: plan.id,
    plan_name: plan.name,
    price,
    status: 'payé',
  });

  return res.status(200).json({ paid: true, planName: plan.name });
});
