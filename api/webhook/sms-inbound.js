// api/webhook/sms-inbound.js
// Twilio calls this every time a customer texts your VentText number.
// Configure this URL in Twilio Console -> Phone Numbers -> your number -> "A message comes in"
//   https://venttext.com/api/webhook/sms-inbound
//
// Flow: verify signature -> find/create customer -> identify merchant (Option B,
// shared number + embedded code) -> thread the conversation -> run the pipeline
// (rate limit + severity) -> store -> push realtime event -> reply to customer.

import twilio from 'twilio';
import { moderatePublicComment } from '../_lib/public-moderation.js';
import { getDb } from '../_lib/db.js';
import { sendSms } from '../_lib/twilio.js';
import { resolveMerchant, parseBusinessRequest, parseVent } from '../_lib/merchants.js';
import { checkRateLimit, scoreSeverity } from '../_lib/pipeline.js';
import { newMessageEvent } from '../_lib/realtime.js';
import { notifyMerchantIfSubscribed } from '../_lib/merchant-notifications.js';
import { processReceipt, parseReceiptConfirmation, confirmReceipt } from '../_lib/receipt-flow.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end();

  // 1. Verify the request genuinely came from Twilio.
  const isValid = twilio.validateRequest(
    process.env.TWILIO_AUTH_TOKEN,
    req.headers['x-twilio-signature'],
    `${process.env.PUBLIC_BASE_URL}/api/webhook/sms-inbound`,
    req.body
  );
  if (!isValid) return res.status(403).send('Invalid signature');

  const { From: fromNumber, Body: inboundBody, MessageSid: sid, NumMedia } = req.body;
  const body = String(inboundBody || '');
  const mediaUrl = Number(NumMedia) > 0 ? req.body.MediaUrl0 : null;

  const db = getDb();

  try {
    // Twilio retries must not re-run receipt OCR or send a second prompt.
    const duplicate = await db.query(
      "SELECT id FROM messages WHERE twilio_sid=$1 AND direction='inbound' LIMIT 1", [sid]
    );
    if (duplicate.rows.length) return res.status(200).set('Content-Type', 'text/xml').send('<Response></Response>');
    // A business confirms the number it entered on the signup form by replying
    // from that number. STOP withdraws its notification consent.
    if (/^STOP\s*$/i.test(body.trim())) {
      await db.query(
        `UPDATE merchants SET sms_confirmed_at = NULL, sms_opted_out_at = now()
          WHERE sms_phone = $1 AND sms_consent_at IS NOT NULL`, [fromNumber]
      );
      return res.status(200).set('Content-Type', 'text/xml').send('<Response></Response>');
    }
    if (/^START\s*$/i.test(body.trim())) {
      const restarted = await db.query(
        `UPDATE merchants SET sms_opted_out_at = NULL, sms_confirmed_at = now()
          WHERE sms_phone = $1 AND sms_consent_at IS NOT NULL AND sms_opted_out_at IS NOT NULL
          RETURNING id`, [fromNumber]
      );
      for (const merchant of restarted.rows) {
        try { await notifyMerchantIfSubscribed(db, merchant.id); }
        catch (error) { console.error('Merchant notice failed:', error); }
      }
      return res.status(200).set('Content-Type', 'text/xml').send('<Response></Response>');
    }
    const confirmation = body.trim().match(/^YES\s+(VT[A-F0-9]{16})$/i);
    if (confirmation) {
      const updated = await db.query(
        `UPDATE merchants SET sms_confirmed_at = now(), sms_opted_out_at = NULL
          WHERE sms_phone = $1 AND merchant_code = $2 AND sms_consent_at IS NOT NULL
          RETURNING id`, [fromNumber, confirmation[1].toUpperCase()]
      );
      if (updated.rows.length) {
        await sendSms(fromNumber, 'VentText: Your business message notifications are on. Reply STOP to opt out.');
        try { await notifyMerchantIfSubscribed(db, updated.rows[0].id); }
        catch (error) { console.error('Merchant notice failed:', error); }
      }
      return res.status(200).set('Content-Type', 'text/xml').send('<Response></Response>');
    }

    // 2. Find or create the customer.
    let customer = await db.query('SELECT * FROM customers WHERE phone = $1', [fromNumber]);
    if (customer.rows.length === 0) {
      customer = await db.query(
        'INSERT INTO customers (phone) VALUES ($1) RETURNING *',
        [fromNumber]
      );
    }
    const customerId = customer.rows[0].id;

    // Publishing is a separate, explicit choice made from the same phone.
    // Nothing in a private SMS thread or a receipt is published by default.
    const visibility = body.trim().match(/^(POST|REMOVE|RESOLVED)\s+([a-f0-9]{8})$/i);
    if (visibility) {
      const target = await db.query(
        `SELECT c.id, c.status, m.body AS first_vent FROM conversations c
           JOIN LATERAL (
             SELECT body FROM messages WHERE conversation_id=c.id AND direction='inbound'
               AND body ~* '^\\s*VENT(-ES)?:' ORDER BY created_at LIMIT 1
           ) m ON true
          WHERE c.customer_id=$1 AND left(c.id::text,8)=$2 LIMIT 2`,
        [customerId, visibility[2].toLowerCase()]
      );
      let reply = 'That vent code was not found for this phone.';
      if (target.rows.length === 1) {
        const { id, status, first_vent } = target.rows[0];
        const parsed = parseVent(first_vent);
        const spanish = parsed?.lang === 'es';
        const logged = await db.query(
          `INSERT INTO messages (conversation_id,direction,sender,body,twilio_sid)
           VALUES ($1,'inbound','customer',$2,$3) ON CONFLICT DO NOTHING RETURNING id`,
          [id, body, sid]
        );
        if (!logged.rows.length) return res.status(200).set('Content-Type', 'text/xml').send('<Response></Response>');
        const action = visibility[1].toUpperCase();
        if (action === 'RESOLVED') {
          await db.query("UPDATE conversations SET status='RESOLVED', resolved_at=COALESCE(resolved_at,now()), public_consent_at=NULL, public_excerpt=NULL WHERE id=$1", [id]);
          reply = spanish ? 'Marcamos tu queja como resuelta y la quitamos del tablón. Tu conversación privada sigue guardada.' : 'Marked resolved and removed from the local feed. Your private conversation is still saved.';
        } else if (action === 'REMOVE') {
          await db.query('UPDATE conversations SET public_consent_at=NULL, public_excerpt=NULL WHERE id=$1', [id]);
          reply = spanish ? 'Se quitó del tablón local. Tu conversación privada sigue guardada.' : 'Removed from the public local feed. Your private conversation is still saved.';
        } else if (status === 'RESOLVED') {
          reply = spanish ? 'Esta queja ya está resuelta y no se puede publicar.' : 'This vent is resolved and cannot be posted again.';
        } else if (parsed && isSafePublicText(parsed.complaint) &&
            await moderatePublicComment(parsed.complaint.slice(0, 300), fetch, { requireAI: true }) === 'visible') {
          const published = await db.query(
            `UPDATE conversations SET public_consent_at=now(), public_excerpt=$2
             WHERE id=$1 AND zip_code=$3 AND status <> 'RESOLVED'`, [id, parsed.complaint.slice(0, 300), parsed.zip]
          );
          reply = !published.rowCount ? (spanish ? 'No se publicó la queja.' : 'The vent was not published.') : spanish
            ? `Tu queja aparece en el tablón local de ${parsed.zip}, sin tu número ni recibo. Responde REMOVE ${visibility[2].toUpperCase()} para ocultarla. Si el negocio resolvió el problema, responde RESOLVED ${visibility[2].toUpperCase()}.`
            : `Your vent is now visible in the ${parsed.zip} local feed without your phone number or receipt. Text REMOVE ${visibility[2].toUpperCase()} to hide it. If the business fixed the issue, text RESOLVED ${visibility[2].toUpperCase()}.`;
        } else {
          reply = spanish ? 'No pudimos aprobar el texto para publicación. Tu queja sigue privada.' : 'The text could not be cleared for publication. Your vent remains private.';
        }
      }
      await sendSms(fromNumber, reply);
      return res.status(200).set('Content-Type', 'text/xml').send('<Response></Response>');
    }

    const receiptConfirmation = parseReceiptConfirmation(body);
    if (receiptConfirmation) {
      const result = await confirmReceipt(db, { customerId, confirmation: receiptConfirmation, body, messageSid: sid });
      if (result.notify && result.merchantId) {
        try { await notifyMerchantIfSubscribed(db, result.merchantId); }
        catch (error) { console.error('Receipt merchant notice failed:', error); }
      }
      if (result.reply) await sendReceiptReply(db, fromNumber, result.reply, result.conversationId);
      return res.status(200).set('Content-Type', 'text/xml').send('<Response></Response>');
    }

    // 3. Identify which merchant this is for (Option B). A merchant code on the
    //    first message resolves (or auto-seeds) the merchant.
    let resolved = null;
    const structured = /^\s*(?:BUSINESS|VENT(?:-ES)?):/i.test(body);
    let lookupProblem = null;
    try {
      if (structured) {
        if (!(parseBusinessRequest(body) || parseVent(body))) lookupProblem = 'format';
        else {
          // Only BUSINESS requests consume paid Google lookups. General texts
          // must not exhaust this budget before a customer provides details.
          const recent = await db.query(
            `SELECT count(*)::int AS count FROM messages m
               JOIN conversations c ON c.id = m.conversation_id
               JOIN customers cu ON cu.id = c.customer_id
              WHERE cu.phone = $1 AND m.direction = 'inbound'
                AND m.body ~* '^\\s*(BUSINESS|VENT(-ES)?):'
                AND m.created_at > now() - interval '1 hour'`, [fromNumber]
          );
          if (recent.rows[0].count >= 3) lookupProblem = 'rate_limit';
          else resolved = await resolveMerchant(db, body);
        }
      } else {
        resolved = await resolveMerchant(db, body);
      }
    } catch (error) {
      console.error('Merchant lookup failed:', error);
      if (structured) lookupProblem = 'unavailable';
    }
    const merchant = resolved ? resolved.merchant : null;

    // 4. Pick the conversation to append to.
    const { conversationId, merchantId, promptForCode } =
      await selectConversation(db, customerId, merchant, structured && !merchant);

    if (resolved?.vent) {
      await db.query(
        `UPDATE conversations SET category=$2, zip_code=$3 WHERE id=$1`,
        [conversationId, resolved.vent.category, resolved.vent.zip]
      );
    }

    // 5. Store the inbound message.
    const complaintText = resolved && resolved.rest ? resolved.rest.replace(/^ES:\s*/i, '') : body;
    const inserted = await db.query(
      `INSERT INTO messages (conversation_id, direction, sender, body, media_url, twilio_sid)
       VALUES ($1, 'inbound', 'customer', $2, $3, $4) ON CONFLICT DO NOTHING
       RETURNING id, created_at`,
      [conversationId, body || (mediaUrl ? 'Receipt photo' : ''), mediaUrl, sid]
    );
    if (!inserted.rows.length) return res.status(200).set('Content-Type', 'text/xml').send('<Response></Response>');

    // 6. Pipeline: severity scoring + rate limiting.
    const severity = scoreSeverity(complaintText);
    await db.query(
      `UPDATE conversations
          SET severity_score = GREATEST(COALESCE(severity_score, 0), $2)
        WHERE id = $1`,
      [conversationId, severity]
    );
    const { limited } = await checkRateLimit(db, conversationId);
    let receiptReply = null;
    if (mediaUrl && !limited) {
      await db.query("UPDATE conversations SET receipt_source='photo' WHERE id=$1", [conversationId]);
      if (!merchantId) {
        receiptReply = await processReceipt(db, {
          customerId, messageId: inserted.rows[0].id, mediaUrl,
          messageSid: sid, contentType: req.body.MediaContentType0,
        });
      } else {
        receiptReply = 'Your receipt photo is saved with this business conversation for review. Reading a photo does not verify the purchase.';
      }
    }

    // 7. Real-time push so a subscribed merchant dashboard updates live.
    if (merchantId) {
      await newMessageEvent(merchantId, conversationId, {
        id: inserted.rows[0].id,
        direction: 'inbound',
        sender: 'customer',
        body,
        media_url: mediaUrl,
        severity_score: severity,
        created_at: inserted.rows[0].created_at,
      });
      try { await notifyMerchantIfSubscribed(db, merchantId); }
      catch (error) { console.error('Merchant notice failed:', error); }
    }

    // 8. Reply to the customer (unless rate-limited, to avoid a reply storm).
    if (!limited) {
      if (receiptReply) await sendReceiptReply(db, fromNumber, receiptReply, conversationId);
      else {
        const spanish = resolved?.vent?.lang === 'es' || /^\s*VENT-ES:/i.test(body) || /^ES:\s*/i.test(resolved?.rest || '');
        const ack = ackMessage({ promptForCode, merchant, body, lookupProblem, spanish });
        const token = conversationId.slice(0,8).toUpperCase();
        const share = resolved?.vent
          ? spanish
            ? ` Tu queja es privada por defecto. Para mostrarla en el tablón de ${resolved.vent.zip}, responde POST ${token}. Para ocultarla, responde REMOVE ${token}.`
            : ` Private by default. To show this complaint in the ${resolved.vent.zip} local feed, text POST ${token}. Text REMOVE ${token} to hide it.`
          : '';
        await sendSms(fromNumber, ack + share);
      }
    }

    // 9. Twilio expects a response; empty TwiML is fine since we replied via the API.
    res.set('Content-Type', 'text/xml');
    return res.status(200).send('<Response></Response>');
  } catch (err) {
    console.error('Inbound webhook error:', err);
    return res.status(500).send('Internal error');
  }
}

function isSafePublicText(text) {
  // Do not publish contact info, account numbers, links, or exact addresses.
  return text.length >= 10 && !/(?:@|https?:\/\/|www\.|\b\d{3}[-.\s]?\d{3}[-.\s]?\d{4}\b|\b\d{5,}\b|\b\d{1,5}\s+\w+\s+(?:st|street|ave|avenue|rd|road|blvd)\b)/i.test(text);
}

async function sendReceiptReply(db, phone, body, conversationId) {
  const sent = await sendSms(phone, body);
  if (conversationId) await db.query(
    `INSERT INTO messages (conversation_id,direction,sender,body,twilio_sid)
     VALUES ($1,'outbound','system',$2,$3)`, [conversationId, body, sent.sid]
  );
}

/**
 * Decide which conversation an inbound message belongs to.
 * - Known merchant: continue an open (customer, merchant) thread, or adopt an
 *   unassigned open thread (the customer was just prompted for a code), else start one.
 * - No merchant identified: keep an unassigned thread so a stray text cannot
 *   be sent to a previously contacted business. Prompt for business details.
 */
async function selectConversation(db, customerId, merchant, forceUnassigned = false) {
  if (merchant) {
    // Existing open thread for this exact (customer, merchant) pair?
    const open = await db.query(
      `SELECT id FROM conversations
        WHERE customer_id = $1 AND merchant_id = $2 AND status != 'RESOLVED'
        ORDER BY created_at DESC LIMIT 1`,
      [customerId, merchant.id]
    );
    if (open.rows.length > 0) {
      return { conversationId: open.rows[0].id, merchantId: merchant.id, promptForCode: false };
    }

    // Adopt a still-unassigned open thread (customer replied with the code after a prompt).
    const unassigned = await db.query(
      `SELECT id FROM conversations
        WHERE customer_id = $1 AND merchant_id IS NULL AND status != 'RESOLVED'
        ORDER BY created_at DESC LIMIT 1`,
      [customerId]
    );
    if (unassigned.rows.length > 0) {
      await db.query(
        `UPDATE conversations
            SET merchant_id = $2,
                response_deadline = now() + ($3 || ' hours')::interval
          WHERE id = $1`,
        [unassigned.rows[0].id, merchant.id, merchant.response_window_hours ?? 48]
      );
      return { conversationId: unassigned.rows[0].id, merchantId: merchant.id, promptForCode: false };
    }

    // Start a fresh thread for this merchant.
    const created = await db.query(
      `INSERT INTO conversations (customer_id, merchant_id, status, response_deadline)
       VALUES ($1, $2, 'NEW', now() + ($3 || ' hours')::interval)
       RETURNING id`,
      [customerId, merchant.id, merchant.response_window_hours ?? 48]
    );
    return { conversationId: created.rows[0].id, merchantId: merchant.id, promptForCode: false };
  }

  // No merchant identified. Never infer a business from an earlier conversation.
  if (forceUnassigned) {
    const created = await db.query(
      `INSERT INTO conversations (customer_id, status) VALUES ($1, 'NEW') RETURNING id`,
      [customerId]
    );
    return { conversationId: created.rows[0].id, merchantId: null, promptForCode: true };
  }
  const anyOpen = await db.query(
    `SELECT id FROM conversations
      WHERE customer_id = $1 AND merchant_id IS NULL AND status != 'RESOLVED'
      ORDER BY created_at DESC LIMIT 1`,
    [customerId]
  );
  if (anyOpen.rows.length > 0) {
    return {
      conversationId: anyOpen.rows[0].id,
      merchantId: null,
      promptForCode: true,
    };
  }

  const created = await db.query(
    `INSERT INTO conversations (customer_id, status) VALUES ($1, 'NEW') RETURNING id`,
    [customerId]
  );
  return { conversationId: created.rows[0].id, merchantId: null, promptForCode: true };
}

function ackMessage({ promptForCode, merchant, body, lookupProblem, spanish }) {
  if (spanish) {
    if (promptForCode) {
      if (lookupProblem === 'rate_limit') return 'Guardamos tu mensaje. Espera antes de intentar otra búsqueda.';
      return 'Guardamos tu mensaje. Responde así: VENT-ES: Servicios públicos | Nombre del negocio | 93720 | Qué ocurrió. No necesita ficha en Google.';
    }
    if (merchant?.status !== 'CLAIMED') return 'Recibimos tu queja. El negocio podrá responder después de registrarse y verificar su perfil.';
    return 'Recibimos tu queja. El negocio puede responder desde su panel.';
  }
  if (promptForCode) {
    if (/^\s*VENT(?:-ES)?:/i.test(body)) {
      if (lookupProblem === 'rate_limit') return 'We saved your text. Please wait before trying another business lookup.';
      return 'We saved your text. Reply like this: VENT: Utility | Company name | 93720 | What happened. A Google listing is not required.';
    }
    if (/^\s*BUSINESS:/i.test(body)) {
      if (lookupProblem === 'unavailable') return 'We saved your text, but business lookup is temporarily unavailable. If you have the checkout business code, reply with it.';
      if (lookupProblem === 'rate_limit') return 'We saved your text. Please wait before trying another business lookup, or reply with the checkout business code.';
      if (lookupProblem === 'format') return 'We saved your text. Please reply like this: BUSINESS: Rosa\'s | Fresno, CA | Bad service at Blackstone and Shaw.';
      return 'We saved your text but could not confidently identify that business location. Check the exact name and city, or reply with the checkout business code.';
    }
    return 'We saved your text but need the business to route it. Reply VENT: Category | Business name | ZIP | what happened.';
  }
  if (merchant && merchant.status !== 'CLAIMED') {
    return "Got it — we've logged your message. The business can respond after it joins and verifies its profile.";
  }
  return "Got it — we're on it. We'll follow up shortly.";
}
