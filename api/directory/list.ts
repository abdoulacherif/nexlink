import type { VercelRequest, VercelResponse } from '@vercel/node';
import { supabaseAdmin } from '../../lib/supabaseAdmin';
import { getSession } from '../../lib/auth';

const REVEAL_COST = 2;
const MAX_REVEAL = 25;

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method === 'GET') {
    const { type } = req.query;

    // Groupes WhatsApp (business.html) : à sécuriser dans une prochaine étape
    if (type === 'groups') {
      const { theme, q, offset, limit } = req.query;
      const from = parseInt((offset as string) || '0', 10) || 0;
      const size = Math.min(parseInt((limit as string) || '40', 10) || 40, 60);
      let query = supabaseAdmin
        .from('whatsapp_groups')
        .select('name, theme, invite_link', { count: 'exact' })
        .eq('active', true);
      if (theme) query = query.eq('theme', theme as string);
      if (q) {
        const safe = String(q).replace(/[%,]/g, '');
        query = query.or(`name.ilike.%${safe}%,theme.ilike.%${safe}%`);
      }
      query = query.order('position', { ascending: true }).range(from, from + size - 1);
      const { data, error, count } = await query;
      if (error) return res.status(400).json({ error: error.message });
      return res.status(200).json({ groups: data, total: count ?? 0 });
    }

    if (type === 'group-themes') {
      const { data, error } = await supabaseAdmin.from('whatsapp_groups').select('theme').eq('active', true);
      if (error) return res.status(400).json({ error: error.message });
      const themes = Array.from(new Set((data || []).map((g: any) => g.theme).filter(Boolean))).sort();
      return res.status(200).json({ themes });
    }

    if (type === 'cagnottes') {
      const { data, error } = await supabaseAdmin
        .from('cagnotte_campaigns')
        .select('*')
        .eq('status', 'open')
        .order('created_at', { ascending: false });
      if (error) return res.status(400).json({ error: error.message });
      return res.status(200).json({ campaigns: data });
    }

    // Annuaire : AUCUN numéro WhatsApp, AUCUN email, AUCUN user_id.
    // Le numéro n'est révélé que par POST, authentifié et facturé.
    const { sector, q, offset, limit } = req.query;
    const from = parseInt((offset as string) || '0', 10) || 0;
    const size = Math.min(parseInt((limit as string) || '30', 10) || 30, 60);

    let query = supabaseAdmin
      .from('profiles')
      .select('id, nom, ville, pays, business, secteur, created_at', { count: 'exact' });

    if (sector) query = query.eq('secteur', String(sector));
    if (q) {
      const safe = String(q).replace(/[%,]/g, '');
      query = query.or(
        `nom.ilike.%${safe}%,ville.ilike.%${safe}%,pays.ilike.%${safe}%,business.ilike.%${safe}%,secteur.ilike.%${safe}%`
      );
    }
    query = query.order('created_at', { ascending: false }).range(from, from + size - 1);

    const { data, error, count } = await query;
    if (error) return res.status(400).json({ error: error.message });
    return res.status(200).json({ profiles: data, total: count ?? 0 });
  }

  if (req.method === 'POST') {
    const session = getSession(req);
    if (!session) return res.status(401).json({ error: 'Non authentifié' });

    const { action, ids } = req.body || {};
    if (action !== 'reveal') return res.status(400).json({ error: 'Action invalide' });

    const list: string[] = Array.isArray(ids)
      ? Array.from(new Set(ids.filter((x: unknown) => typeof x === 'string' && x.length > 0 && x.length <= 64)))
      : [];
    if (list.length === 0 || list.length > MAX_REVEAL) {
      return res.status(400).json({ error: `Entre 1 et ${MAX_REVEAL} contacts par demande.` });
    }

    // 1. Charger les fiches demandées
    const { data: targets, error: tErr } = await supabaseAdmin
      .from('profiles')
      .select('id, user_id, nom, business, whatsapp, ville, pays, secteur')
      .in('id', list);
    if (tErr) return res.status(400).json({ error: tErr.message });
    if (!targets || targets.length === 0) return res.status(404).json({ error: 'Contact introuvable.' });

    // 2. Coût : sa propre fiche est gratuite
    const billable = targets.filter((t: any) => t.user_id !== session.userId).length;
    const cost = billable * REVEAL_COST;

    let remaining: number | null = null;
    if (cost > 0) {
      const { data: me } = await supabaseAdmin
        .from('profiles')
        .select('credits')
        .eq('user_id', session.userId)
        .maybeSingle();
      const credits = me?.credits || 0;
      if (credits < cost) {
        return res.status(402).json({ error: 'Crédits insuffisants', credits, needed: cost });
      }

      // 3. Débit conditionnel : refusé si le solde a changé entre-temps
      const { data: upd, error: uErr } = await supabaseAdmin
        .from('profiles')
        .update({ credits: credits - cost })
        .eq('user_id', session.userId)
        .eq('credits', credits)
        .select('credits');
      if (uErr) return res.status(400).json({ error: uErr.message });
      if (!upd || upd.length === 0) return res.status(409).json({ error: 'Solde modifié, réessaie.' });
      remaining = credits - cost;
    }

    return res.status(200).json({
      ok: true,
      credits: remaining,
      contacts: targets.map((t: any) => ({
        id: t.id,
        nom: t.nom,
        business: t.business,
        whatsapp: t.whatsapp,
        ville: t.ville,
        pays: t.pays,
        secteur: t.secteur,
      })),
    });
  }

  return res.status(405).json({ error: 'Méthode non autorisée' });
}
