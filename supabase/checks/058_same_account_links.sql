-- Comprobación de la migración 058, para antes y después de aplicarla.
--
-- Solo lee: es un único SELECT. Pégalo entero en el SQL editor de
-- Supabase, compara `valor` con la columna que toque y guarda el
-- resultado de antes para compararlo con el de después.
--
-- Las filas con «revisar» cuentan enlaces que ya cruzan cuentas y la 058
-- no los arregla. Mientras 1.3 no dé 0 en todo, no se aplica: falla y no
-- cambia nada.

WITH claves(nombre) AS (
  VALUES ('conversations_contact_id_fkey'), ('contact_notes_contact_id_fkey'),
         ('deals_contact_id_fkey'), ('deals_conversation_id_fkey'),
         ('quotes_contact_id_fkey'), ('quotes_project_type_id_fkey'),
         ('quotes_template_id_fkey')
),
fk AS (
  SELECT c.* FROM pg_constraint c JOIN claves k ON k.nombre = c.conname
  WHERE c.contype = 'f' AND c.connamespace = 'public'::regnamespace
)
SELECT punto, comprobacion, valor, antes, despues
FROM (
  SELECT 1.1 AS punto,
         'Claves foráneas que comparan la cuenta' AS comprobacion,
         (SELECT count(*)::text || ' de ' || (SELECT count(*) FROM fk)
          FROM fk WHERE cardinality(conkey) = 2 AND convalidated) AS valor,
         '0 de 7' AS antes, '7 de 7' AS despues
  UNION ALL
  SELECT 1.2, 'Al borrar lo enlazado: se borra / solo se quita el enlace',
         (SELECT count(*) FILTER (WHERE confdeltype = 'c')::text || ' / ' ||
                 count(*) FILTER (WHERE confdeltype = 'n'
                   AND (cardinality(conkey) = 1 OR cardinality(confdelsetcols) = 1))
          FROM fk),
         '2 / 5', '2 / 5'
  UNION ALL
  SELECT 1.3, 'Contacto ajeno en chats / notas / negocios / cotizaciones; chat ajeno en negocios; tipo / plantilla ajenos en cotizaciones (revisar)',
         (SELECT count(*)::text FROM public.conversations x
          JOIN public.contacts y ON y.id = x.contact_id
          WHERE y.account_id <> x.account_id) || ' / ' ||
         (SELECT count(*)::text FROM public.contact_notes x
          JOIN public.contacts y ON y.id = x.contact_id
          WHERE y.account_id <> x.account_id) || ' / ' ||
         (SELECT count(*)::text FROM public.deals x
          JOIN public.contacts y ON y.id = x.contact_id
          WHERE y.account_id <> x.account_id) || ' / ' ||
         (SELECT count(*)::text FROM public.quotes x
          JOIN public.contacts y ON y.id = x.contact_id
          WHERE y.account_id <> x.account_id) || '; ' ||
         (SELECT count(*)::text FROM public.deals x
          JOIN public.conversations y ON y.id = x.conversation_id
          WHERE y.account_id <> x.account_id) || '; ' ||
         (SELECT count(*)::text FROM public.quotes x
          JOIN public.quote_project_types y ON y.id = x.project_type_id
          WHERE y.account_id <> x.account_id) || ' / ' ||
         (SELECT count(*)::text FROM public.quotes x
          JOIN public.quote_templates y ON y.id = x.template_id
          WHERE y.account_id <> x.account_id),
         '0 / 0 / 0 / 0; 0; 0 / 0', '0 / 0 / 0 / 0; 0; 0 / 0'
  UNION ALL
  SELECT 2.1, 'Triggers que comparan los dos lados de un enlace',
         (SELECT count(*)::text FROM pg_trigger
          WHERE tgenabled = 'O' AND tgname = 'require_same_account'),
         '0', '5'
  UNION ALL
  SELECT 2.2, 'Etiquetas / campos / destinatarios de otra cuenta (revisar)',
         (SELECT count(*)::text FROM public.contact_tags x
          JOIN public.contacts c ON c.id = x.contact_id
          JOIN public.tags t ON t.id = x.tag_id
          WHERE t.account_id <> c.account_id) || ' / ' ||
         (SELECT count(*)::text FROM public.contact_custom_values x
          JOIN public.contacts c ON c.id = x.contact_id
          JOIN public.custom_fields f ON f.id = x.custom_field_id
          WHERE f.account_id <> c.account_id) || ' / ' ||
         (SELECT count(*)::text FROM public.broadcast_recipients x
          JOIN public.contacts c ON c.id = x.contact_id
          JOIN public.broadcasts b ON b.id = x.broadcast_id
          WHERE b.account_id <> c.account_id),
         '0 / 0 / 0', '0 / 0 / 0'
  UNION ALL
  SELECT 2.3, 'Respuestas a un mensaje de otro chat (revisar)',
         (SELECT count(*)::text FROM public.messages x
          JOIN public.messages y ON y.id = x.reply_to_message_id
          WHERE y.conversation_id <> x.conversation_id),
         '0', '0'
  UNION ALL
  SELECT 2.4, 'Negocios en un embudo ajeno o en una etapa de otro embudo (revisar)',
         (SELECT count(*)::text FROM public.deals d
          JOIN public.pipelines p ON p.id = d.pipeline_id
          JOIN public.pipeline_stages s ON s.id = d.stage_id
          WHERE p.account_id <> d.account_id OR s.pipeline_id <> d.pipeline_id),
         '0', '0'
  UNION ALL
  SELECT 3.1, 'Triggers que solo dejan asignar a miembros',
         (SELECT count(*)::text FROM pg_trigger
          WHERE tgenabled = 'O' AND tgname = 'keep_assignee_in_account'),
         '0', '2'
  UNION ALL
  SELECT 4.1, 'Filas: contactos / conversaciones / mensajes / negocios / cotizaciones',
         (SELECT count(*) FROM public.contacts)::text || ' / ' ||
         (SELECT count(*) FROM public.conversations)::text || ' / ' ||
         (SELECT count(*) FROM public.messages)::text || ' / ' ||
         (SELECT count(*) FROM public.deals)::text || ' / ' ||
         (SELECT count(*) FROM public.quotes)::text,
         'anótalo', 'igual, más lo que haya entrado'
) x
ORDER BY punto;
