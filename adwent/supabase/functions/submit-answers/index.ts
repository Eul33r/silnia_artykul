import { createClient } from 'npm:@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function jsonResponse(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return jsonResponse({ error: 'Method not allowed' }, 405);

  const authHeader = req.headers.get('Authorization');
  if (!authHeader?.startsWith('Bearer ')) return jsonResponse({ error: 'Unauthorized' }, 401);

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: 'Nieprawidłowy format odpowiedzi.' }, 400);
  }
  if (!body || typeof body !== 'object' || !('task_id' in body) || !('answers' in body) ||
      typeof body.task_id !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.task_id) ||
      !Array.isArray(body.answers) || body.answers.length < 1 || body.answers.length > 3 ||
      body.answers.some((answer: unknown) => typeof answer !== 'number' || !Number.isFinite(answer))) {
    return jsonResponse({ error: 'Podaj od jednej do trzech odpowiedzi liczbowych.' }, 400);
  }

  try {
    const url = Deno.env.get('SUPABASE_URL');
    const secretKeys = Deno.env.get('SUPABASE_SECRET_KEYS');
    const serviceKey = secretKeys ? JSON.parse(secretKeys).default : Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!url || !serviceKey) throw new Error('Missing Supabase environment variables');

    const supabase = createClient(url, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
    const { data: { user }, error: authError } = await supabase.auth.getUser(authHeader.slice(7));
    if (authError || !user) return jsonResponse({ error: 'Sesja wygasła. Zaloguj się ponownie.' }, 401);

    const { data, error } = await supabase.rpc('submit_advent_answers', {
      p_user_id: user.id,
      p_task_id: body.task_id,
      p_answers: body.answers,
    });
    if (error) {
      console.error('submit_advent_answers:', error);
      return jsonResponse({ error: 'Nie udało się sprawdzić odpowiedzi. Zadanie może być niedostępne lub zmienione.' }, 400);
    }
    return jsonResponse(data);
  } catch (error) {
    console.error('submit-answers:', error);
    return jsonResponse({ error: 'Wystąpił błąd serwera podczas sprawdzania odpowiedzi.' }, 500);
  }
});
