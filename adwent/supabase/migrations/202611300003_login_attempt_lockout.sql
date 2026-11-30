CREATE TABLE private.login_attempt_lockouts (
    identity_key TEXT NOT NULL,
    ip_key TEXT NOT NULL,
    failed_attempts SMALLINT NOT NULL
        CHECK (failed_attempts BETWEEN 1 AND 3),
    window_started_at TIMESTAMPTZ NOT NULL,
    locked_until TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (identity_key, ip_key)
);

CREATE INDEX login_attempt_lockouts_updated_at_idx
    ON private.login_attempt_lockouts (updated_at);

ALTER TABLE private.login_attempt_lockouts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.login_attempt_lockouts FROM PUBLIC, anon, authenticated;

CREATE FUNCTION public.check_login_lockout(
    p_identity_key TEXT,
    p_ip_key TEXT
)
RETURNS TABLE (blocked BOOLEAN, retry_after_seconds INTEGER)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_locked_until TIMESTAMPTZ;
    v_now TIMESTAMPTZ := clock_timestamp();
BEGIN
    SELECT l.locked_until
    INTO v_locked_until
    FROM private.login_attempt_lockouts AS l
    WHERE l.identity_key = p_identity_key
      AND l.ip_key = p_ip_key;

    IF v_locked_until IS NOT NULL AND v_locked_until > v_now THEN
        RETURN QUERY
        SELECT TRUE,
            GREATEST(1, CEIL(EXTRACT(EPOCH FROM (v_locked_until - v_now)))::INTEGER);
    ELSE
        RETURN QUERY SELECT FALSE, 0;
    END IF;
END;
$$;

CREATE FUNCTION public.record_failed_login(
    p_identity_key TEXT,
    p_ip_key TEXT
)
RETURNS TABLE (blocked BOOLEAN, retry_after_seconds INTEGER)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_now TIMESTAMPTZ := clock_timestamp();
    v_failed_attempts SMALLINT;
    v_locked_until TIMESTAMPTZ;
BEGIN
    DELETE FROM private.login_attempt_lockouts
    WHERE updated_at < v_now - INTERVAL '1 day';

    INSERT INTO private.login_attempt_lockouts AS existing (
        identity_key,
        ip_key,
        failed_attempts,
        window_started_at,
        locked_until,
        updated_at
    )
    VALUES (p_identity_key, p_ip_key, 1, v_now, NULL, v_now)
    ON CONFLICT (identity_key, ip_key) DO UPDATE
    SET failed_attempts = CASE
            WHEN existing.locked_until IS NOT NULL AND existing.locked_until > v_now
                THEN existing.failed_attempts
            WHEN existing.locked_until IS NOT NULL
              OR existing.window_started_at <= v_now - INTERVAL '10 minutes'
                THEN 1
            ELSE existing.failed_attempts + 1
        END,
        window_started_at = CASE
            WHEN existing.locked_until IS NOT NULL AND existing.locked_until > v_now
                THEN existing.window_started_at
            WHEN existing.locked_until IS NOT NULL
              OR existing.window_started_at <= v_now - INTERVAL '10 minutes'
                THEN v_now
            ELSE existing.window_started_at
        END,
        locked_until = CASE
            WHEN existing.locked_until IS NOT NULL AND existing.locked_until > v_now
                THEN existing.locked_until
            WHEN existing.locked_until IS NOT NULL
              OR existing.window_started_at <= v_now - INTERVAL '10 minutes'
                THEN NULL
            WHEN existing.failed_attempts + 1 >= 3
                THEN v_now + INTERVAL '15 minutes'
            ELSE NULL
        END,
        updated_at = v_now
    RETURNING failed_attempts, locked_until
    INTO v_failed_attempts, v_locked_until;

    RETURN QUERY
    SELECT
        v_locked_until IS NOT NULL AND v_locked_until > v_now,
        CASE
            WHEN v_locked_until IS NOT NULL AND v_locked_until > v_now
                THEN GREATEST(1, CEIL(EXTRACT(EPOCH FROM (v_locked_until - v_now)))::INTEGER)
            ELSE 0
        END;
END;
$$;

CREATE FUNCTION public.clear_login_lockout(
    p_identity_key TEXT,
    p_ip_key TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    DELETE FROM private.login_attempt_lockouts
    WHERE identity_key = p_identity_key
      AND ip_key = p_ip_key;
END;
$$;

REVOKE ALL ON FUNCTION public.check_login_lockout(TEXT, TEXT)
    FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.record_failed_login(TEXT, TEXT)
    FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.clear_login_lockout(TEXT, TEXT)
    FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.check_login_lockout(TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.record_failed_login(TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.clear_login_lockout(TEXT, TEXT) TO service_role;
