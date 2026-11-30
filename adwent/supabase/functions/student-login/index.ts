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

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join(
    '',
  );
}

async function getDiscordLogin(
  nickname: string,
): Promise<{ email: string; identity: string }> {
  const canonicalNickname = nickname.trim().normalize('NFC').toLowerCase();
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(canonicalNickname),
  );
  const token = toHex(new Uint8Array(digest).slice(0, 20));
  return {
    email: `discord-${token}@login.adwent.invalid`,
    identity: `discord:${token}`,
  };
}

async function resolveLogin(
  identifier: string,
): Promise<{ email: string; identity: string } | null> {
  const value = identifier.trim().normalize('NFC');
  if (!value || value.length > 254) return null;

  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(value)) {
    const email = value.toLowerCase();
    const alias = /^discord-([0-9a-f]{40})@login\.adwent\.invalid$/i.exec(
      email,
    );
    return {
      email,
      identity: alias ? `discord:${alias[1].toLowerCase()}` : `email:${email}`,
    };
  }

  if (Array.from(value).length > 32 || /[\u0000-\u001f\u007f]/.test(value)) {
    return null;
  }
  return await getDiscordLogin(value);
}

async function hmacHex(key: CryptoKey, value: string): Promise<string> {
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(value),
  );
  return toHex(new Uint8Array(signature));
}

function rpcRow(data: unknown): Record<string, unknown> | null {
  const row = Array.isArray(data) ? data[0] : data;
  return row && typeof row === 'object' ? row as Record<string, unknown> : null;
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
    const publicKey = req.headers.get('apikey');

    if (!supabaseUrl || !serviceKey || !publicKey) {
      throw new Error('Missing Supabase environment variables or API key');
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

    if (
      typeof payload.identifier !== 'string' ||
      typeof payload.password !== 'string' ||
      payload.password.length < 1 || payload.password.length > 1024
    ) {
      return jsonResponse({ error: 'Podaj login i hasło.' }, 400);
    }

    const login = await resolveLogin(payload.identifier);
    if (!login) {
      return jsonResponse({
        error: 'Niepoprawny login lub hasło.',
        code: 'invalid_credentials',
      }, 401);
    }

    const forwardedFor = req.headers.get('x-forwarded-for');
    const clientIp =
      (forwardedFor?.split(',')[0] || req.headers.get('cf-connecting-ip') || '')
        .trim();
    if (!clientIp || clientIp.length > 128) {
      console.error('Login request did not include a usable client IP header.');
      return jsonResponse(
        { error: 'Logowanie jest chwilowo niedostępne.' },
        503,
      );
    }

    const hmacKey = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(serviceKey),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    const [identityKey, ipKey] = await Promise.all([
      hmacHex(hmacKey, `identity:${login.identity}`),
      hmacHex(hmacKey, `ip:${clientIp}`),
    ]);

    const serviceClient = createClient(supabaseUrl, serviceKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    });
    const { data: lockoutData, error: lockoutError } = await serviceClient.rpc(
      'check_login_lockout',
      { p_identity_key: identityKey, p_ip_key: ipKey },
    );
    if (lockoutError) throw lockoutError;

    const lockout = rpcRow(lockoutData);
    if (!lockout || typeof lockout.blocked !== 'boolean') {
      throw new Error('Unexpected lockout check response');
    }
    if (lockout.blocked) {
      return jsonResponse({
        error: 'Zbyt wiele nieudanych prób. Spróbuj ponownie za 15 minut.',
        code: 'login_locked',
        retry_after_seconds: Number(lockout.retry_after_seconds) || 0,
      }, 429);
    }

    const authClient = createClient(supabaseUrl, publicKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    });
    const { data: authData, error: authError } = await authClient.auth
      .signInWithPassword({
        email: login.email,
        password: payload.password,
      });

    if (authError) {
      if (
        authError.status === 429 || authError.code === 'over_request_rate_limit'
      ) {
        return jsonResponse({
          error:
            'Zbyt wiele prób logowania. Odczekaj chwilę i spróbuj ponownie.',
          code: 'auth_rate_limited',
        }, 429);
      }

      if (
        authError.status === 400 || authError.status === 401 ||
        authError.code === 'invalid_credentials'
      ) {
        const { data: failureData, error: failureError } = await serviceClient
          .rpc(
            'record_failed_login',
            { p_identity_key: identityKey, p_ip_key: ipKey },
          );
        if (failureError) throw failureError;

        const failure = rpcRow(failureData);
        if (!failure || typeof failure.blocked !== 'boolean') {
          throw new Error('Unexpected failed-login response');
        }
        if (failure.blocked) {
          return jsonResponse({
            error: 'Zbyt wiele nieudanych prób. Spróbuj ponownie za 15 minut.',
            code: 'login_locked',
            retry_after_seconds: Number(failure.retry_after_seconds) || 0,
          }, 429);
        }

        return jsonResponse({
          error: 'Niepoprawny login lub hasło.',
          code: 'invalid_credentials',
        }, 401);
      }

      console.error('Supabase Auth login request failed:', authError);
      return jsonResponse(
        { error: 'Logowanie jest chwilowo niedostępne.' },
        503,
      );
    }

    if (!authData.session?.access_token || !authData.session.refresh_token) {
      throw new Error('Supabase Auth did not return a session');
    }

    const { error: clearError } = await serviceClient.rpc(
      'clear_login_lockout',
      {
        p_identity_key: identityKey,
        p_ip_key: ipKey,
      },
    );
    if (clearError) throw clearError;

    return jsonResponse({
      success: true,
      session: {
        access_token: authData.session.access_token,
        refresh_token: authData.session.refresh_token,
      },
    });
  } catch (error) {
    console.error('student-login error:', error);
    return jsonResponse({ error: 'Logowanie jest chwilowo niedostępne.' }, 500);
  }
});
