-- Comprobación de la migración 059, para antes y después de aplicarla.
--
-- Solo lee: es un único SELECT. Pégalo entero en el SQL editor de
-- Supabase, compara `valor` con la columna que toque y guarda el
-- resultado de antes para compararlo con el de después.
--
-- La 059 va DESPUÉS de desplegar la app que la acompaña. Con la versión
-- anterior en línea, los mensajes de la bandeja salen por WhatsApp y no
-- se guardan. Este SELECT no puede ver qué versión está desplegada.

SELECT punto, comprobacion, valor, antes, despues
FROM (
  SELECT 1.1 AS punto,
         'Tablas de mensajes que puede escribir authenticated' AS comprobacion,
         (SELECT count(*)::text
          FROM unnest(ARRAY['public.messages', 'public.message_reactions']) t
          WHERE has_any_column_privilege('authenticated', t, 'INSERT, UPDATE')
             OR has_table_privilege('authenticated', t, 'DELETE')) AS valor,
         '2' AS antes, '0' AS despues
  UNION ALL
  SELECT 1.2, 'El servidor sigue escribiendo mensajes y configuración',
         (SELECT bool_and(has_table_privilege('service_role', t, p))::text
          FROM unnest(ARRAY['public.messages', 'public.message_reactions',
                            'public.whatsapp_config', 'public.ai_configs']) t,
               unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']) p),
         'true', 'true'
  UNION ALL
  SELECT 1.3, 'Los miembros siguen leyendo mensajes y reacciones',
         (SELECT bool_and(has_table_privilege('authenticated', t, 'SELECT'))::text
          FROM unnest(ARRAY['public.messages', 'public.message_reactions']) t),
         'true', 'true'
  UNION ALL
  SELECT 2.1, 'Tablas de configuración que puede escribir authenticated',
         (SELECT count(*)::text
          FROM unnest(ARRAY['public.whatsapp_config', 'public.ai_configs']) t
          WHERE has_any_column_privilege('authenticated', t, 'INSERT, UPDATE')
             OR has_table_privilege('authenticated', t, 'DELETE')),
         '2', '0'
  UNION ALL
  SELECT 3.1, 'Columnas que authenticated no puede leer',
         (SELECT coalesce(string_agg(c.relname || '.' || a.attname, ', '
                                     ORDER BY c.relname, a.attnum), 'ninguna')
          FROM pg_attribute a
          JOIN pg_class c ON c.oid = a.attrelid
          WHERE c.oid IN ('public.whatsapp_config'::regclass,
                          'public.ai_configs'::regclass,
                          'public.webhook_endpoints'::regclass,
                          'public.api_keys'::regclass)
            AND a.attnum > 0 AND NOT a.attisdropped
            AND NOT has_column_privilege('authenticated', a.attrelid, a.attnum, 'SELECT')),
         'ninguna',
         'ai_configs.api_key, ai_configs.embeddings_api_key, api_keys.key_hash, webhook_endpoints.secret, whatsapp_config.access_token, whatsapp_config.verify_token'
  UNION ALL
  SELECT 3.2, 'De esas tablas, las que puede leer anon',
         (SELECT count(*)::text
          FROM unnest(ARRAY['public.whatsapp_config', 'public.ai_configs',
                            'public.webhook_endpoints', 'public.api_keys']) t
          WHERE has_any_column_privilege('anon', t, 'SELECT')),
         '4', '0'
  UNION ALL
  SELECT 4.1, 'Reglas de archivos que piden agente',
         (SELECT count(*)::text FROM pg_policies
          WHERE schemaname = 'storage' AND tablename = 'objects'
            AND cmd IN ('INSERT', 'UPDATE', 'DELETE')
            AND coalesce(with_check, qual) ~ '(chat-media|flow-media|quote-assets)'
            AND coalesce(with_check, qual) ~ 'is_account_member\(.*''agent'''),
         '0', '7'
  UNION ALL
  SELECT 4.2, 'Reglas de archivos que piden admin',
         (SELECT count(*)::text FROM pg_policies
          WHERE schemaname = 'storage' AND tablename = 'objects'
            AND cmd IN ('INSERT', 'UPDATE', 'DELETE')
            AND coalesce(with_check, qual) ~ 'quote-assets'
            AND coalesce(with_check, qual) ~ 'is_account_member\(.*''admin'''),
         '0', '2'
  UNION ALL
  SELECT 4.3, 'Reglas de archivos que dejan escribir a cualquier miembro',
         (SELECT count(*)::text FROM pg_policies
          WHERE schemaname = 'storage' AND tablename = 'objects'
            AND cmd IN ('INSERT', 'UPDATE', 'DELETE', 'ALL')
            AND coalesce(with_check, qual) !~ 'avatars'
            AND coalesce(with_check, qual) !~ 'is_account_member'),
         '9', '0'
  UNION ALL
  SELECT 4.4, 'Archivos fuera de la carpeta de su cuenta (revisar)',
         (SELECT count(*)::text FROM storage.objects
          WHERE bucket_id IN ('chat-media', 'flow-media', 'quote-assets')
            AND name NOT LIKE 'account-%'),
         '0', '0'
  UNION ALL
  SELECT 5.1, 'Columnas de accounts que puede editar authenticated',
         (SELECT string_agg(attname, ', ' ORDER BY attnum)
          FROM pg_attribute
          WHERE attrelid = 'public.accounts'::regclass
            AND attnum > 0 AND NOT attisdropped
            AND has_column_privilege('authenticated', attrelid, attnum, 'UPDATE')),
         'id, name, owner_user_id, created_at, updated_at, default_currency',
         'name, default_currency'
  UNION ALL
  SELECT 9.1, 'Mensajes, reacciones, configuraciones, llaves y webhooks (nada se pierde)',
         (SELECT concat_ws(' / ',
            (SELECT count(*) FROM public.messages),
            (SELECT count(*) FROM public.message_reactions),
            (SELECT count(*) FROM public.whatsapp_config),
            (SELECT count(*) FROM public.ai_configs),
            (SELECT count(*) FROM public.api_keys),
            (SELECT count(*) FROM public.webhook_endpoints))),
         'el de hoy', 'igual o más mensajes'
) c
ORDER BY punto;
