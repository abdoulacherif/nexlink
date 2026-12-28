import type { VercelRequest, VercelResponse } from '@vercel/node';
import type { Readable } from 'node:stream';
import crypto from 'crypto';
import { getSession } from '../lib/auth';
import { supabaseAdmin } from '../lib/supabaseAdmin';

export const config = {
  api: { bodyParser: false },
};

const SITE = 'https://kontaks.vercel.app';

// Source de vérité : le navigateur ne décide ni du prix ni des crédits.
const CREDIT_PACKS: Record<number, number> = {
  50: 200,
  150: 350,
  400: 500,
  1500: 1000,
  2500: 2000,
  5000: 3500,
};

async function getRawBody(readable: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of readable) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

type Order = { amount: number; description: string; metadata: Record<string, any>; returnPath: string };

// Construit la commande côté serveur à partir de l'identifiant seulement.
async function buildOrder(body: any): Promise<Order | { error: string; status: number }> {
  const kind = body?.kind;

  if (kind === 'credits') {
    const credits = Number(body.credits);
    const price = CREDIT_PACKS[credits];
    if (!price) return { error: 'Pack inconnu.', status: 400 };
    return {
      amount: price,
      description: `${credits} crédits Kontak`,
      metadata: { kind: 'credits', credits },
      returnPath: 'abonnement',
    };
  }

  if (kind === 'subscription') {
    const planId = typeof body.planId === 'string' ? body.planId : '';
    const { data: plan } = await supabaseAdmin
      .from('subscription_plans')
      .select('id, name, price')
      .eq('id', planId)
      .eq('active', true)
      .maybeSingle();
    if (!plan) return { error: 'Forfait introuvable.', status: 400 };
    return {
      amount: Number(plan.price),
      description: `Abonnement Kontak — ${plan.name}`,
      metadata: { kind: 'subscription', plan_id: plan.id, plan_name: plan.name },
      returnPath: 'abonnement',
    };
  }

  if (kind === 'cagnotte') {
    const campaignId = typeof body.campaignId === 'string' ? body.campaignId : '';
    const { data: c } = await supabaseAdmin
      .from('cagnotte_campaigns')
      .select('id, name, entry_price, credits_reward, status')
      .eq('id', campaignId)
      .maybeSingle();
    if (!c || c.status !== 'open') return { error: 'Cagnotte indisponible.', status: 400 };
    return {
      amount: Number(c.entry_price),
      description: `Cagnotte Kontak — ${c.name}`,
      metadata: { kind: 'cagnotte', campaign_id: c.id, credits_reward: Number(c.credits_reward) || 0 },
      returnPath: 'cagnotte',
    };
  }

  return { error: 'Type de paiement inconnu.', status: 400 };
}

async function addCredits(userId: string, amount: number) {
  const { data: profile } = await supabaseAdmin
    .from('profiles')
    .select('credits')
    .eq('user_id', userId)
    .maybeSingle();
  await supabaseAdmin
    .from('profiles')
    .update({ credits: (profile?.credits || 0) + amount })
    .eq('user_id', userId);
}

// Applique le paiement à partir de la ligne enregistrée côté serveur
// (jamais à partir des données envoyées par LeekPay ou le navigateur).
async function applyPayment(payment: any) {
  const m = payment.metadata || {};

  if (m.kind === 'credits') {
    await addCredits(payment.user_id, Number(m.credits) || 0);
  }

  if (m.kind === 'subscription') {
    await supabaseAdmin.from('subscription_requests').insert({
      user_id: payment.user_id,
      plan_id: m.plan_id,
      plan_name: m.plan_name,
      price: payment.amount,
      status: 'payé',
    });
  }

  if (m.kind === 'cagnotte') {
    await addCredits(payment.user_id, Number(m.credits_reward) || 0);
    await supabaseAdmin.from('cagnotte_entries').insert({
      campaign_id: m.campaign_id,
      user_id: payment.user_id,
    });
  }
}

// Réclame le paiement une seule fois (pending -> confirmé), puis l'applique.
// Si le montant payé est inférieur au montant attendu, le paiement est refusé.
async function claimAndApply(payment: any, paidAmount: number | null): Promise<'applied' | 'already' | 'amount'> {
  if (paidAmount !== null && paidAmount < Number(payment.amount)) {
    await supabaseAdmin.from('payments').update({ status: 'montant_invalide' }).eq('id', payment.id);
    return 'amount';
  }

  const { data: claimed } = await supabaseAdmin
    .from('payments')
    .update({ status: 'confirmé' })
    .eq('id', payment.id)
    .eq('status', 'pending')
    .select('id');
  if (!claimed || claimed.length === 0) return 'already';

  try {
    await applyPayment(payment);
    return 'applied';
  } catch (err) {
    // Erreur après réclamation : statut dédié pour vérification manuelle
    await supabaseAdmin.from('payments').update({ status: 'erreur' }).eq('id', payment.id);
    console.error('Erreur application paiement', payment.id, err);
    return 'already';
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  // ---------- GET : le client demande si son dernier paiement est passé ----------
  if (req.method === 'GET') {
    const session = getSession(req);
    if (!session) return res.status(401).json({ error: 'Non authentifié' });

    const { data: payment } = await supabaseAdmin
      .from('payments')
      .select('*')
      .eq('user_id', session.userId)
      .eq('status', 'pending')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (!payment) return res.status(200).json({ status: null });

    try {
      const resp = await fetch(`https://leekpay.fr/api/v1/checkout/${payment.checkout_id}`, {
        headers: { Authorization: `Bearer ${process.env.LEEKPAY_SECRET_KEY}` },
      });
      const data = await resp.json();
      const remoteStatus = data?.data?.status;
      const rawAmount = data?.data?.amount;
      const paidAmount = rawAmount === undefined || rawAmount === null ? null : Number(rawAmount);

      if (remoteStatus === 'paid') {
        const result = await claimAndApply(payment, paidAmount);
        return res.status(200).json({ status: result === 'amount' ? 'failed' : 'paid' });
      }
      if (['failed', 'cancelled', 'expired'].includes(remoteStatus)) {
        await supabaseAdmin.from('payments').update({ status: remoteStatus }).eq('id', payment.id);
        return res.status(200).json({ status: remoteStatus });
      }
      return res.status(200).json({ status: 'pending' });
    } catch {
      return res.status(200).json({ status: 'pending' });
    }
  }

  if (req.method !== 'POST') return res.status(405).json({ error: 'Méthode non autorisée' });

  const rawBody = await getRawBody(req);
  const signature = req.headers['x-leekpay-signature'] as string | undefined;

  // ---------- POST avec signature : webhook LeekPay ----------
  if (signature) {
    const expected = crypto
      .createHmac('sha256', process.env.LEEKPAY_PUBLIC_KEY || '')
      .update(rawBody)
      .digest('hex');

    let valid = false;
    try {
      const sigBuf = Buffer.from(signature, 'hex');
      const expBuf = Buffer.from(expected, 'hex');
      valid = sigBuf.length === expBuf.length && crypto.timingSafeEqual(sigBuf, expBuf);
    } catch {
      valid = false;
    }
    if (!valid) return res.status(401).json({ error: 'Signature invalide' });

    let payload: any;
    try {
      payload = JSON.parse(rawBody.toString('utf8'));
    } catch {
      return res.status(400).json({ error: 'JSON invalide' });
    }

    const { event, data } = payload || {};
    if (event !== 'payment.completed' || !data || data.status !== 'paid') {
      return res.status(200).json({ ok: true, ignored: true });
    }

    // Retrouve la commande enregistrée à la création : on ignore les métadonnées du webhook
    const { data: payment } = await supabaseAdmin
      .from('payments')
      .select('*')
      .eq('checkout_id', data.checkout_id)
      .maybeSingle();
    if (!payment) return res.status(200).json({ ok: true, ignored: true });

    await claimAndApply(payment, data.amount === undefined ? null : Number(data.amount));
    return res.status(200).json({ ok: true });
  }

  // ---------- POST sans signature : création d'un paiement depuis le site ----------
  const session = getSession(req);
  if (!session) return res.status(401).json({ error: 'Non authentifié' });

  let body: any;
  try {
    body = JSON.parse(rawBody.toString('utf8') || '{}');
  } catch {
    return res.status(400).json({ error: 'JSON invalide' });
  }

  const order = await buildOrder(body);
  if ('error' in order) return res.status(order.status).json({ error: order.error });

  const metadata = { ...order.metadata, user_id: session.userId };

  try {
    const resp = await fetch('https://leekpay.fr/api/v1/checkout', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.LEEKPAY_SECRET_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        amount: order.amount,
        currency: 'XOF',
        description: order.description,
        return_url: `${SITE}/${order.returnPath}?paid=1`,
        cancel_url: `${SITE}/${order.returnPath}`,
        customer_email: session.email || undefined,
        metadata,
      }),
    });

    const data = await resp.json();
    if (!resp.ok || !data.success) {
      return res.status(400).json({ error: (data && data.message) || 'Erreur lors de la création du paiement' });
    }

    await supabaseAdmin.from('payments').insert({
      user_id: session.userId,
      checkout_id: data.data.id,
      kind: order.metadata.kind,
      amount: order.amount,
      metadata,
      status: 'pending',
    });

    return res.status(200).json({
      payment_url: data.data.payment_url,
      checkout_id: data.data.id,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Erreur serveur' });
  }
}
