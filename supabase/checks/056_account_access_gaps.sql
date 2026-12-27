-- Comprobación de la migración 056, para antes y después de aplicarla.
--
-- Solo lee: es un único SELECT. Pégalo entero en el SQL editor de
-- Supabase, compara `valor` con la columna que toque y guarda el
-- resultado de antes para compararlo con el de después.
--
-- Las filas con «revisar» no las arregla la 056. Si no dan 0 antes de
-- aplicarla, alguien pudo haber usado ya el hueco: míralas a mano.

WITH compartidas(t) AS (
  VALUES ('contacts'), ('conversations'), ('contact_notes'), ('tags'),
         ('custom_fields'), ('whatsapp_config'), ('message_templates'),
         ('quick_replies'), ('pipelines'), ('deals'), ('broadcasts'),
         ('automations'), ('automation_logs'),
         ('automation_pending_executions'), ('flows'), ('flow_runs')
),
fk_usuarios AS (
  SELECT c.conrelid::regclass::text AS t, c.confdeltype
  FROM pg_constraint c
  WHERE c.contype = 'f'
    AND c.connamespace = 'public'::regnamespace
    AND c.confrelid = 'auth.users'::regclass
)
SELECT punto, comprobacion, valor, antes, despues
FROM (
  SELECT 1.1 AS punto,
         'Políticas que dejan insertar perfiles' AS comprobacion,
         (SELECT count(*)::text FROM pg_policies
          WHERE schemaname = 'public' AND tablename = 'profiles'
            AND permissive = 'PERMISSIVE' AND cmd IN ('INSERT', 'ALL')) AS valor,
         '1' AS antes, '0' AS despues
  UNION ALL
  SELECT 1.2, 'Privilegio INSERT en profiles (anon / authenticated)',
         has_table_privilege('anon', 'public.profiles', 'INSERT')::text
           || ' / ' ||
         has_table_privilege('authenticated', 'public.profiles', 'INSERT')::text,
         'true / true', 'false / false'
  UNION ALL
  SELECT 1.3, 'Trigger de registro activo',
         (SELECT count(*)::text FROM pg_trigger
          WHERE tgrelid = 'auth.users'::regclass
            AND tgname = 'on_auth_user_created' AND tgenabled = 'O'),
         '1', '1'
  UNION ALL
  SELECT 1.4, 'Usuarios sin perfil (revisar)',
         (SELECT count(*)::text FROM auth.users u
          WHERE NOT EXISTS (
            SELECT 1 FROM public.profiles p WHERE p.user_id = u.id)),
         '0', '0'
  UNION ALL
  -- Quien cedió la propiedad de su cuenta también sale aquí.
  SELECT 1.5, 'Miembros que no son dueños ni entraron por invitación (revisar)',
         (SELECT count(*)::text
          FROM public.profiles p
          JOIN public.accounts a ON a.id = p.account_id
          WHERE a.owner_user_id <> p.user_id
            AND NOT EXISTS (
              SELECT 1 FROM public.account_invitations i
              WHERE i.account_id = p.account_id
                AND i.accepted_by_user_id = p.user_id)),
         '0', '0'
  UNION ALL
  SELECT 2.1, 'redeem_invitation rechaza cuentas con más miembros',
         (SELECT (prosrc LIKE '%Your account has other members%')::text
          FROM pg_proc
          WHERE oid = 'public.redeem_invitation(text)'::regprocedure),
         'false', 'true'
  UNION ALL
  SELECT 2.2, 'Quién puede llamarla (anon / authenticated)',
         has_function_privilege('anon', 'public.redeem_invitation(text)', 'EXECUTE')::text
           || ' / ' ||
         has_function_privilege('authenticated', 'public.redeem_invitation(text)', 'EXECUTE')::text,
         'false / true', 'false / true'
  UNION ALL
  SELECT 2.3, 'Cuentas sin ningún miembro (revisar)',
         (SELECT count(*)::text FROM public.accounts a
          WHERE NOT EXISTS (
            SELECT 1 FROM public.profiles p WHERE p.account_id = a.id)),
         '0', '0'
  UNION ALL
  SELECT 3.1, 'Trigger que protege accounts.owner_user_id',
         (SELECT count(*)::text FROM pg_trigger
          WHERE tgrelid = 'public.accounts'::regclass
            AND tgname = 'enforce_account_owner_column' AND tgenabled = 'O'),
         '0', '1'
  UNION ALL
  SELECT 3.2, 'Cuentas cuyo dueño no coincide con el rol owner (revisar)',
         (SELECT count(*)::text FROM public.accounts a
          WHERE (SELECT array_agg(p.user_id) FROM public.profiles p
                 WHERE p.account_id = a.id AND p.account_role = 'owner')
                IS DISTINCT FROM ARRAY[a.owner_user_id]),
         '0', '0'
  UNION ALL
  SELECT 4.1, 'deals.conversation_id al borrar la conversación',
         (SELECT string_agg(CASE confdeltype
                   WHEN 'a' THEN 'NO ACTION' WHEN 'n' THEN 'SET NULL'
                   ELSE confdeltype::text END, ', ')
          FROM pg_constraint
          WHERE contype = 'f' AND conrelid = 'public.deals'::regclass
            AND confrelid = 'public.conversations'::regclass),
         'NO ACTION', 'SET NULL'
  UNION ALL
  SELECT 5.1, 'Tablas compartidas que se borran con el usuario',
         (SELECT count(*)::text FROM fk_usuarios JOIN compartidas USING (t)
          WHERE confdeltype = 'c'),
         '16', '0'
  UNION ALL
  SELECT 5.2, 'Tablas compartidas que impiden borrar al usuario',
         (SELECT count(*)::text FROM fk_usuarios JOIN compartidas USING (t)
          WHERE confdeltype = 'r'),
         '0', '16'
  UNION ALL
  SELECT 5.3, 'Lo que sí se borra con el usuario',
         (SELECT string_agg(t, ', ' ORDER BY t) FROM fk_usuarios
          WHERE confdeltype = 'c'
            AND t NOT IN (SELECT c.t FROM compartidas c)),
         'member_presence, notifications, profiles, push_subscriptions',
         'member_presence, notifications, profiles, push_subscriptions'
  UNION ALL
  SELECT 6.1, 'Privilegio UPDATE en account_invitations (anon / authenticated)',
         has_table_privilege('anon', 'public.account_invitations', 'UPDATE')::text
           || ' / ' ||
         has_table_privilege('authenticated', 'public.account_invitations', 'UPDATE')::text,
         'true / true', 'false / false'
  UNION ALL
  SELECT 6.2, 'Triggers que firman y anulan invitaciones',
         (SELECT count(*)::text FROM pg_trigger
          WHERE tgenabled = 'O'
            AND (tgrelid, tgname) IN (
              ('public.account_invitations'::regclass, 'sign_account_invitation'),
              ('public.profiles'::regclass, 'void_invitations_of_former_admin'))),
         '0', '2'
  UNION ALL
  -- Con la 056 ya no sirven, pero siguen en la lista: revócalas en
  -- Ajustes > Miembros.
  SELECT 6.3, 'Invitaciones pendientes de quien ya no es admin (revisar)',
         (SELECT count(*)::text FROM public.account_invitations i
          WHERE i.accepted_at IS NULL AND i.expires_at > now()
            AND NOT EXISTS (
              SELECT 1 FROM public.profiles p
              WHERE p.user_id = i.created_by_user_id
                AND p.account_id = i.account_id
                AND p.account_role IN ('owner', 'admin'))),
         '0', '0'
  UNION ALL
  SELECT 7.1, 'Filas: contactos / conversaciones / mensajes / deals',
         (SELECT count(*) FROM public.contacts)::text || ' / ' ||
         (SELECT count(*) FROM public.conversations)::text || ' / ' ||
         (SELECT count(*) FROM public.messages)::text || ' / ' ||
         (SELECT count(*) FROM public.deals)::text,
         'anótalo', 'igual, más lo que haya entrado'
) x
ORDER BY punto;
