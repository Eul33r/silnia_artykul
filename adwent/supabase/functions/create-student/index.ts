// deno-lint-ignore-file
import { createClient } from 'npm:@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers':
    'authorization, apikey, content-type, x-client-info',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function jsonResponse(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders,
      'Content-Type': 'application/json',
    },
  });
}

function normalizeDiscordNickname(value: unknown): string | null {
  if (typeof value !== 'string') return null;

  const nickname = value.trim().normalize('NFC');
  const length = Array.from(nickname).length;
  if (!length || length > 32 || /[\u0000-\u001f\u007f]/.test(nickname)) return null;
  return nickname;
}

async function getSyntheticEmail(nickname: string): Promise<string> {
  const canonicalNickname = nickname.toLowerCase();
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(canonicalNickname),
  );
  const token = Array.from(new Uint8Array(digest).slice(0, 20))
    .map(byte => byte.toString(16).padStart(2, '0'))
    .join('');

  return `discord-${token}@login.adwent.invalid`;
}

function isValidPassword(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 8 && value.length <= 72;
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405);
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const secretKeys = Deno.env.get('SUPABASE_SECRET_KEYS');
    const serviceKey = secretKeys
      ? JSON.parse(secretKeys).default
      : Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');

    if (!supabaseUrl || !serviceKey) {
      throw new Error('Missing Supabase environment variables');
    }

    const supabase = createClient(supabaseUrl, serviceKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    });

    const authHeader = req.headers.get('Authorization');
    if (!authHeader?.startsWith('Bearer ')) {
      return jsonResponse({ error: 'Unauthorized' }, 401);
    }

    const token = authHeader.substring(7);
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser(token);

    if (authError || !user) {
      return jsonResponse({ error: 'Invalid session' }, 401);
    }

    const { data: profile, error: profileError } = await supabase
      .from('profiles')
      .select('role')
      .eq('id', user.id)
      .single();

    if (profileError || !profile) {
      return jsonResponse({ error: 'Profile not found' }, 404);
    }
    if (profile.role !== 'teacher') {
      return jsonResponse({ error: 'Only teachers can manage student accounts' }, 403);
    }

    let payload: Record<string, unknown>;
    try {
      const body: unknown = await req.json();
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return jsonResponse({ error: 'Invalid request body' }, 400);
      }
      payload = body as Record<string, unknown>;
    } catch {
      return jsonResponse({ error: 'Invalid request body' }, 400);
    }

    if (payload.action === 'reset_password') {
      const userId = payload.user_id;
      if (typeof userId !== 'string' ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(userId) ||
          !isValidPassword(payload.password)) {
        return jsonResponse({ error: 'Invalid student or password' }, 400);
      }

      const { data: student, error: studentError } = await supabase
        .from('profiles')
        .select('role')
        .eq('id', userId)
        .maybeSingle();

      if (studentError) throw studentError;
      if (!student) return jsonResponse({ error: 'Student not found' }, 404);
      if (student.role !== 'student') {
        return jsonResponse({ error: 'Password reset is available only for students' }, 400);
      }

      const { data: authUserData, error: authUserError } =
        await supabase.auth.admin.getUserById(userId);
      if (authUserError) throw authUserError;

      const { error: updateError } = await supabase.auth.admin.updateUserById(
        userId,
        { password: payload.password },
      );
      if (updateError) throw updateError;

      return jsonResponse({
        success: true,
        login_identifier: authUserData.user.user_metadata.discord_nickname ||
          authUserData.user.email,
      });
    }

    const nickname = normalizeDiscordNickname(payload.discord_nickname);
    if (!nickname || typeof payload.display_name !== 'string' ||
        !payload.display_name.trim() || payload.display_name.length > 120 ||
        !isValidPassword(payload.password) ||
        (payload.class_name !== undefined &&
          (typeof payload.class_name !== 'string' || payload.class_name.length > 40))) {
      return jsonResponse({
        error: 'Podaj poprawny nick Discord, imię i nazwisko oraz hasło (min. 8 znaków).',
      }, 400);
    }

    // Supabase password login requires email; this reserved alias is never emailed.
    const email = await getSyntheticEmail(nickname);
    const { data: authData, error: createError } =
      await supabase.auth.admin.createUser({
        email,
        password: payload.password,
        email_confirm: true,
        user_metadata: {
          discord_nickname: nickname,
          display_name: payload.display_name.trim(),
          class_name: typeof payload.class_name === 'string' ? payload.class_name.trim() : '',
          role: 'student',
        },
      });

    if (createError) {
      console.error('User creation error:', createError);
      if (createError.code === 'email_exists' ||
          createError.code === 'user_already_exists') {
        return jsonResponse({ error: 'Ten nick Discord jest już przypisany do konta.' }, 409);
      }
      return jsonResponse({ error: 'Nie udało się utworzyć konta ucznia.' }, 400);
    }

    if (!authData?.user) {
      return jsonResponse({ error: 'User creation failed' }, 500);
    }

    return jsonResponse({
      success: true,
      user_id: authData.user.id,
      discord_nickname: nickname,
    });
  } catch (error) {
    console.error('create-student error:', error);
    return jsonResponse({ error: 'Internal server error' }, 500);
  }
});
