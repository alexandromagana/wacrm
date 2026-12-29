import { supabaseAdmin } from '@/lib/flows/admin-client';

/**
 * The account's `whatsapp_config` row, access token included.
 *
 * Read with the service role because the token never leaves the server: a
 * signed-in user can't select `access_token` or `verify_token` (migration
 * 059). Row level security doesn't run here, so `accountId` has to come from
 * the caller's own profile, never from the request.
 */
export function readWhatsAppConfig(accountId: string) {
  return supabaseAdmin()
    .from('whatsapp_config')
    .select('*')
    .eq('account_id', accountId)
    .maybeSingle();
}
