ALTER TABLE public.profiles
    ADD COLUMN discord_nickname TEXT;

CREATE UNIQUE INDEX profiles_discord_nickname_unique
    ON public.profiles (lower(btrim(discord_nickname)))
    WHERE discord_nickname IS NOT NULL;

CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    INSERT INTO public.profiles (
        id,
        display_name,
        class_name,
        role,
        discord_nickname
    )
    VALUES (
        NEW.id,
        COALESCE(NEW.raw_user_meta_data ->> 'display_name', 'Uczeń'),
        NEW.raw_user_meta_data ->> 'class_name',
        'student',
        NULLIF(btrim(NEW.raw_user_meta_data ->> 'discord_nickname'), '')
    );

    RETURN NEW;
END;
$$;
