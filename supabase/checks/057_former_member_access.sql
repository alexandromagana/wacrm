-- Comprobación de la migración 057, para antes y después de aplicarla.
--
-- Solo lee: es un único SELECT. Pégalo entero en el SQL editor de
-- Supabase, compara `valor` con la columna que toque y guarda el
-- resultado de antes para compararlo con el de después.
--
-- Las filas con «revisar» no las arregla la 057, que solo actúa cuando
-- alguien pierde el rol o sale de la cuenta a partir de ahora. Si no dan
-- 0, son restos de alguien que ya salió: míralas a mano.

SELECT punto, comprobacion, valor, antes, despues
FROM (
  SELECT 1.1 AS punto,
         'Triggers que revocan llaves y apagan webhooks' AS comprobacion,
         (SELECT count(*)::text FROM pg_trigger
          WHERE tgenabled = 'O'
            AND (tgrelid, tgname) IN (
              ('public.profiles'::regclass, 'stop_access_of_former_admin'),
              ('public.api_keys'::regclass, 'stop_access_without_author'),
              ('public.webhook_endpoints'::regclass, 'stop_access_without_author'))) AS valor,
         '0' AS antes, '3' AS despues
  UNION ALL
  SELECT 1.2, 'Llaves activas de quien no es dueño ni admin (revisar)',
         (SELECT count(*)::text FROM public.api_keys k
          WHERE k.revoked_at IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM public.profiles p
              WHERE p.user_id = k.created_by
                AND p.account_id = k.account_id
                AND p.account_role IN ('owner', 'admin'))),
         '0', '0'
  UNION ALL
  SELECT 1.3, 'Webhooks activos de quien no es dueño ni admin (revisar)',
         (SELECT count(*)::text FROM public.webhook_endpoints w
          WHERE w.is_active
            AND NOT EXISTS (
              SELECT 1 FROM public.profiles p
              WHERE p.user_id = w.created_by
                AND p.account_id = w.account_id
                AND p.account_role IN ('owner', 'admin'))),
         '0', '0'
  UNION ALL
  SELECT 2.1, 'Triggers que firman las llaves e impiden reactivarlas',
         (SELECT count(*)::text FROM pg_trigger
          WHERE tgenabled = 'O'
            AND tgrelid = 'public.api_keys'::regclass
            AND tgname IN ('sign_api_key', 'keep_api_key_revoked')),
         '0', '2'
  UNION ALL
  SELECT 2.2, 'Columnas de api_keys que puede editar authenticated',
         (SELECT CASE WHEN count(*) = (
                        SELECT count(*) FROM pg_attribute
                        WHERE attrelid = 'public.api_keys'::regclass
                          AND attnum > 0 AND NOT attisdropped)
                      THEN 'todas' ELSE string_agg(attname, ', ') END
          FROM pg_attribute
          WHERE attrelid = 'public.api_keys'::regclass
            AND attnum > 0 AND NOT attisdropped
            AND has_column_privilege('authenticated', attrelid, attnum, 'UPDATE')),
         'todas', 'revoked_at'
  UNION ALL
  SELECT 2.3, 'INSERT / UPDATE en webhook_endpoints (authenticated)',
         has_table_privilege('authenticated', 'public.webhook_endpoints', 'INSERT')::text
           || ' / ' ||
         has_table_privilege('authenticated', 'public.webhook_endpoints', 'UPDATE')::text,
         'true / true', 'false / false'
  UNION ALL
  SELECT 3.1, 'Columnas de account_invitations que authenticated no puede leer',
         (SELECT coalesce(string_agg(attname, ', '), 'ninguna')
          FROM pg_attribute
          WHERE attrelid = 'public.account_invitations'::regclass
            AND attnum > 0 AND NOT attisdropped
            AND NOT has_column_privilege('authenticated', attrelid, attnum, 'SELECT')),
         'ninguna', 'token_hash'
  UNION ALL
  SELECT 4.1, 'Trigger que suelta el trabajo de quien sale',
         (SELECT count(*)::text FROM pg_trigger
          WHERE tgenabled = 'O'
            AND tgrelid = 'public.profiles'::regclass
            AND tgname = 'release_work_of_former_member'),
         '0', '1'
  UNION ALL
  SELECT 4.2, 'Chats / negocios / relevos / avisos de quien no es miembro (revisar)',
         (SELECT count(*)::text FROM public.conversations c
          WHERE c.assigned_agent_id IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM public.profiles p
              WHERE p.user_id = c.assigned_agent_id AND p.account_id = c.account_id))
           || ' / ' ||
         (SELECT count(*)::text FROM public.deals d
          WHERE d.assigned_to IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM public.profiles p
              WHERE p.id = d.assigned_to AND p.account_id = d.account_id))
           || ' / ' ||
         (SELECT count(*)::text FROM public.ai_configs a
          WHERE a.handoff_agent_id IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM public.profiles p
              WHERE p.user_id = a.handoff_agent_id AND p.account_id = a.account_id))
           || ' / ' ||
         (SELECT count(*)::text FROM public.notifications n
          WHERE NOT EXISTS (
              SELECT 1 FROM public.profiles p
              WHERE p.user_id = n.user_id AND p.account_id = n.account_id)),
         '0 / 0 / 0 / 0', '0 / 0 / 0 / 0'
  UNION ALL
  SELECT 5.1, 'Llaves activas / webhooks activos / chats asignados / avisos',
         (SELECT count(*) FROM public.api_keys WHERE revoked_at IS NULL)::text || ' / ' ||
         (SELECT count(*) FROM public.webhook_endpoints WHERE is_active)::text || ' / ' ||
         (SELECT count(*) FROM public.conversations WHERE assigned_agent_id IS NOT NULL)::text || ' / ' ||
         (SELECT count(*) FROM public.notifications)::text,
         'anótalo', 'igual, más lo que haya entrado'
) x
ORDER BY punto;
