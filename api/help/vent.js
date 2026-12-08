const topics = {
  local: 'Explain how to optionally publish a complaint to the local ZIP feed.',
  business: 'Explain how to send a private complaint about a business.',
  other: 'Explain how to send a private complaint about another service provider.',
};
const cache = new Map();
export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') return res.status(405).end();
  const { topic, lang } = req.query || {};
  if (typeof topic !== 'string' || !Object.hasOwn(topics, topic) || !['en','es'].includes(lang)) return res.status(400).json({error:'Invalid help topic.'});
  if (!process.env.OPENAI_API_KEY) return res.status(503).end();
  const key = topic + ':' + lang;
  if (!cache.has(key)) cache.set(key, generate(topic, lang));
  try {
    const answer = await cache.get(key);
    res.setHeader('Cache-Control', 'public, s-maxage=3600');
    return res.status(200).json({answer});
  } catch {
    cache.delete(key);
    return res.status(503).end();
  }
}
async function generate(topic, lang) {
  const response = await fetch('https://us.api.openai.com/v1/responses', {
    method:'POST',
    headers:{Authorization:'Bearer '+process.env.OPENAI_API_KEY,'Content-Type':'application/json'},
    signal:AbortSignal.timeout(8000),
    body:JSON.stringify({
      model:'gpt-4.1-mini', store:false, max_output_tokens:240,
      instructions:'You are VentText help. Return at most four numbered plain-text steps, in '+(lang==='es'?'Spanish':'English')+'. Use only these facts: Choose a category, enter the business or service provider name and the ZIP where it happened, and describe the issue. Continue to text opens an SMS draft; press Send on a phone. No account or receipt is required. Private by default. For optional public posting, use the standard name-and-ZIP form without a checkout code, then reply POST with the code from the confirmation text. Publication depends on moderation. REMOVE hides a public vent; RESOLVED closes and hides it. Both commands require the original phone and code. Use the Other category for a service provider if no category fits. Do not promise a business response. Never ask for personal details.',
      input:topics[topic],
    }),
  });
  if (!response.ok) throw Error('Help service unavailable');
  const data = await response.json();
  const answer = data.output?.flatMap(item=>item.content||[]).filter(item=>item.type==='output_text').map(item=>item.text).join('\n').trim();
  if (data.status !== 'completed' || !answer) throw Error('Help response incomplete');
  return answer;
}
