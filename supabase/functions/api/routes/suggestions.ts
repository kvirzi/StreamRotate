// Port of backend/src/routes/suggestions.ts. Same model, prompts, limits and
// error responses. (Per-user rate limiting is a later, separate change.)
import { Hono } from 'hono';
import type { AppEnv } from '../lib/types.ts';

interface Suggestion { title: string; why: string; service: string; genre: string }

const router = new Hono<AppEnv>();

async function getUserShowsContext(c: any): Promise<string> {
  const client = c.var.deps.userClient(c.var.accessToken);
  const userId = c.var.userId;
  const { data: shows } = await client.from('shows').select('title, status, services(name)').eq('user_id', userId);
  const { data: services } = await client.from('services').select('name').eq('user_id', userId).eq('active', true);
  const { data: dislikes } = await client.from('show_dislikes').select('title').eq('user_id', userId);

  const showList = (shows || [])
    .map((s: { title: any; status: any; services: any }) =>
      `${s.title} (${s.status}) on ${(Array.isArray(s.services) ? s.services[0]?.name : s.services?.name) || 'unknown'}`)
    .join(', ');
  const serviceList = (services || []).map((s: { name: string }) => s.name).join(', ');
  const dislikeList = (dislikes || []).map((d: { title: string }) => d.title).join(', ');

  return `User's streaming services: ${serviceList || 'none'}. Current watchlist: ${showList || 'empty'}.${dislikeList ? ` Shows the user has tried and disliked (do NOT suggest these or similar shows): ${dislikeList}.` : ''}`;
}

// POST /api/suggestions
router.post('/', async (c) => {
  try {
    const context = await getUserShowsContext(c);
    const message = await c.var.deps.anthropic.messages.create({
      model: 'claude-haiku-4-5',
      max_tokens: 1024,
      messages: [{
        role: 'user',
        content: `${context}

Based on this user's streaming services and current watchlist, suggest 6 TV shows they might enjoy. Consider variety in genre and service. Do NOT suggest shows already in their watchlist.

Return ONLY a JSON array with exactly 6 objects, no other text:
[{"title": "Show Name", "why": "Brief reason why they'd like it (1-2 sentences)", "service": "Streaming Service Name", "genre": "Genre"}]`,
      }],
    });

    const content = message.content[0];
    if (content.type !== 'text') return c.json({ error: 'Unexpected response from AI' }, 500);
    const jsonMatch = content.text.match(/\[[\s\S]*\]/);
    if (!jsonMatch) {
      console.error(`SUGGESTIONS_PARSE_FAIL stop=${message.stop_reason} text=${JSON.stringify(content.text.slice(0, 300))}`);
      return c.json({ error: 'Could not parse AI response' }, 500);
    }
    const suggestions: Suggestion[] = JSON.parse(jsonMatch[0]);
    return c.json(suggestions);
  } catch (err) {
    const e = err as { status?: number; error?: { type?: string }; name?: string; message?: string };
    console.error(`SUGGESTIONS_FAIL status=${e?.status} type=${e?.error?.type || e?.name} msg=${e?.message}`);
    console.error('Suggestions error:', err);
    return c.json({ error: 'Failed to generate suggestions' }, 500);
  }
});

// POST /api/suggestions/replace
router.post('/replace', async (c) => {
  const { existing, index } = c.var.body;
  if (!Array.isArray(existing) || typeof index !== 'number') {
    return c.json({ error: 'existing (array) and index (number) are required' }, 400);
  }
  try {
    const context = await getUserShowsContext(c);
    const existingTitles = existing.map((s: Suggestion) => s.title).join(', ');
    const message = await c.var.deps.anthropic.messages.create({
      model: 'claude-haiku-4-5',
      max_tokens: 256,
      messages: [{
        role: 'user',
        content: `${context}

I already have these suggestions: ${existingTitles}

Suggest 1 NEW TV show different from all of the above and the user's existing watchlist.

Return ONLY a JSON object, no other text:
{"title": "Show Name", "why": "Brief reason why they'd like it (1-2 sentences)", "service": "Streaming Service Name", "genre": "Genre"}`,
      }],
    });
    const content = message.content[0];
    if (content.type !== 'text') return c.json({ error: 'Unexpected response from AI' }, 500);
    const jsonMatch = content.text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      console.error(`SUGGESTIONS_PARSE_FAIL stop=${message.stop_reason} text=${JSON.stringify(content.text.slice(0, 300))}`);
      return c.json({ error: 'Could not parse AI response' }, 500);
    }
    const suggestion: Suggestion = JSON.parse(jsonMatch[0]);
    return c.json({ suggestion, index });
  } catch (err) {
    console.error('Replace suggestion error:', err);
    return c.json({ error: 'Failed to generate suggestion' }, 500);
  }
});

// POST /api/suggestions/dislike
router.post('/dislike', async (c) => {
  const { title } = c.var.body;
  if (!title) return c.json({ error: 'title is required' }, 400);
  try {
    const client = c.var.deps.userClient(c.var.accessToken);
    // Upsert so duplicate dislikes don't pile up (errors ignored, as before).
    await client.from('show_dislikes').upsert({ user_id: c.var.userId, title }, { onConflict: 'user_id,title' });
    return c.json({ ok: true });
  } catch (err) {
    console.error('Dislike error:', err);
    return c.json({ error: 'Failed to save dislike' }, 500);
  }
});

export default router;
