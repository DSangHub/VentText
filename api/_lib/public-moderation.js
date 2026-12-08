// Public comments never inherit private SMS/receipt contents. Conservative
// local screening runs even without an AI key. If the configured AI service
// fails, hold the text for review instead of guessing.
export async function moderatePublicComment(body, fetcher = fetch, { requireAI = false } = {}) {
  if (/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}|(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}|\b(?:\d[ -]*?){8,19}\b|https?:\/\/|www\.|(?:@\w{3,})|\b(?:kill|murder|suicide|rape|terrorist|matar|asesinar|violar|idiot|moron|stupid|bastard|puta|mierda)\b/i.test(body)) return 'held';
  if (!process.env.OPENAI_API_KEY) return requireAI ? 'held' : 'visible';
  try {
    const response = await fetcher('https://us.api.openai.com/v1/moderations', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'omni-moderation-latest', input: body }),
      signal: AbortSignal.timeout(7000),
    });
    if (!response.ok) return 'held';
    const result = await response.json();
    return result.results?.[0]?.flagged === false ? 'visible' : 'held';
  } catch { return 'held'; }
}
