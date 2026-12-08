import { getDb } from '../_lib/db.js';
import { authenticatedBusinessUser } from '../_lib/business-auth.js';
import { moderatePublicComment } from '../_lib/public-moderation.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const reasons = new Set(['harassment', 'personal_info', 'spam', 'other']);

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (!['GET', 'POST'].includes(req.method)) return res.status(405).end();
  const ventId = req.method === 'GET' ? req.query?.ventId : req.body?.ventId;
  if (typeof ventId !== 'string' || !uuid.test(ventId)) return res.status(400).json({ error: 'Invalid vent.' });
  try {
    const db = getDb();
    const { rows: [vent] } = await db.query(
      `SELECT id,merchant_id FROM conversations WHERE id=$1
        AND public_consent_at IS NOT NULL AND public_excerpt IS NOT NULL`, [ventId]
    );
    if (!vent) return res.status(404).json({ error: 'Vent not found.' });
    const user = req.headers?.authorization ? await authenticatedBusinessUser(req) : null;
    if (req.method === 'GET') {
      const [likes, comments, liked, owner] = await Promise.all([
        db.query('SELECT count(*)::int AS count FROM public_vent_likes WHERE vent_id=$1', [ventId]),
        db.query(`SELECT pc.id,pc.parent_id,pc.body,pc.created_at,
             CASE WHEN m.status='CLAIMED' AND m.owner_auth_user_id=pc.user_id THEN m.name ELSE NULL END AS business_name
           FROM public_vent_comments pc
           LEFT JOIN merchants m ON m.id=pc.merchant_id
           WHERE pc.vent_id=$1 AND pc.status='visible'
           ORDER BY pc.created_at ASC LIMIT 100`, [ventId]),
        user ? db.query('SELECT 1 FROM public_vent_likes WHERE vent_id=$1 AND user_id=$2', [ventId, user.id]) : { rows: [] },
        user ? db.query("SELECT 1 FROM merchants WHERE id=$1 AND owner_auth_user_id=$2 AND status='CLAIMED'", [vent.merchant_id, user.id]) : { rows: [] },
      ]);
      return res.status(200).json({ likes: likes.rows[0].count, liked: liked.rows.length > 0,
        comments: comments.rows.map(c => ({ id:c.id, parent_id:c.parent_id, body:c.body, created_at:c.created_at,
          author:c.business_name || 'Community member', verifiedBusiness:!!c.business_name })),
        signedIn: !!user, canReply: owner.rows.length > 0 });
    }
    if (!user) return res.status(401).json({ error: 'Confirm your email and sign in to participate.' });
    const { action } = req.body || {};
    if (action === 'like' || action === 'unlike') {
      if (action === 'like') {
        const { rows: [usage] } = await db.query('SELECT count(*)::int AS count FROM public_vent_likes WHERE user_id=$1 AND created_at>now()-interval \'1 day\'', [user.id]);
        if (usage.count >= 50) return res.status(429).json({ error: 'Daily like limit reached.' });
        await db.query('INSERT INTO public_vent_likes(vent_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [ventId, user.id]);
      } else await db.query('DELETE FROM public_vent_likes WHERE vent_id=$1 AND user_id=$2', [ventId, user.id]);
      return res.status(200).json({ ok: true });
    }
    if (action === 'comment' || action === 'reply') {
      const body = typeof req.body.body === 'string' ? req.body.body.trim() : '';
      if (body.length < 3 || body.length > 1000) return res.status(400).json({ error: 'Write 3 to 1,000 characters.' });
      const { rows: [usage] } = await db.query('SELECT count(*)::int AS count FROM public_vent_comments WHERE user_id=$1 AND created_at>now()-interval \'1 day\'', [user.id]);
      if (usage.count >= 5) return res.status(429).json({ error: 'Daily comment limit reached.' });
      let merchantId = null;
      if (action === 'reply') {
        const { rows: [owned] } = await db.query("SELECT id FROM merchants WHERE id=$1 AND owner_auth_user_id=$2 AND status='CLAIMED'", [vent.merchant_id, user.id]);
        if (!owned) return res.status(403).json({ error: 'Only the verified business owner can reply as this business.' });
        merchantId = owned.id;
      }
      const parentId = req.body.parentId || null;
      if (parentId) {
        if (typeof parentId !== 'string' || !uuid.test(parentId)) return res.status(400).json({ error: 'Invalid reply target.' });
        const { rows: [parent] } = await db.query("SELECT id FROM public_vent_comments WHERE id=$1 AND vent_id=$2 AND status='visible'", [parentId, ventId]);
        if (!parent) return res.status(404).json({ error: 'Reply target unavailable.' });
      }
      const status = await moderatePublicComment(body);
      await db.query('INSERT INTO public_vent_comments(vent_id,parent_id,user_id,merchant_id,body,status) VALUES($1,$2,$3,$4,$5,$6)', [ventId, parentId, user.id, merchantId, body, status]);
      return res.status(201).json({ status, message: status === 'visible' ? 'Comment posted.' : 'Comment held for review; it is not public.' });
    }
    if (action === 'report') {
      const { commentId, reason } = req.body;
      if (typeof commentId !== 'string' || !uuid.test(commentId) || !reasons.has(reason)) return res.status(400).json({ error: 'Choose a report reason.' });
      const { rows: [comment] } = await db.query("SELECT user_id FROM public_vent_comments WHERE id=$1 AND vent_id=$2 AND status='visible'", [commentId, ventId]);
      if (!comment) return res.status(404).json({ error: 'Comment unavailable.' });
      if (comment.user_id === user.id) return res.status(400).json({ error: 'You cannot report your own comment.' });
      const { rows: [usage] } = await db.query('SELECT count(*)::int AS count FROM public_vent_reports WHERE user_id=$1 AND created_at>now()-interval \'1 day\'', [user.id]);
      if (usage.count >= 20) return res.status(429).json({ error: 'Daily report limit reached.' });
      await db.query('INSERT INTO public_vent_reports(comment_id,user_id,reason) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [commentId, user.id, reason]);
      await db.query("UPDATE public_vent_comments SET status='held' WHERE id=$1 AND status='visible' AND (SELECT count(*) FROM public_vent_reports WHERE comment_id=$1)>=3", [commentId]);
      return res.status(200).json({ ok: true });
    }
    return res.status(400).json({ error: 'Unknown action.' });
  } catch (error) {
    console.error('Public vent interactions failed:', error);
    return res.status(500).json({ error: 'Interaction unavailable. Please try again.' });
  }
}
