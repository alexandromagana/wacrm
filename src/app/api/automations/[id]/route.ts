import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { supabaseAdmin } from '@/lib/automations/admin-client'
import {
  loadStepsTree,
  replaceSteps,
  type BuilderStepInput,
} from '@/lib/automations/steps-tree'
import {
  validateStepsForActivation,
  validateTriggerForActivation,
} from '@/lib/automations/validate'

/**
 * The caller's account, or the response that turns them away.
 *
 * Every lookup below filters by it. They used to filter by the author's
 * user id: a teammate got a 404 for an automation sitting in their own
 * list, a delete that matched nothing still answered "ok", and a member
 * removed from the account kept control of whatever they had built.
 */
async function callerAccount(
  min: 'viewer' | 'agent',
): Promise<{ accountId: string } | { denied: NextResponse }> {
  try {
    const { accountId } = await requireRole(min)
    return { accountId }
  } catch (err) {
    return { denied: toErrorResponse(err) }
  }
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params
  const caller = await callerAccount('viewer')
  if ('denied' in caller) return caller.denied

  const admin = supabaseAdmin()
  const { data: automation, error } = await admin
    .from('automations')
    .select('*')
    .eq('id', id)
    .eq('account_id', caller.accountId)
    .maybeSingle()

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  if (!automation) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  const steps = await loadStepsTree(id)
  return NextResponse.json({ automation, steps })
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params

  // Editing an automation is a write — the RLS automations_update policy
  // requires `agent`, but this route mutates via the service-role client
  // which bypasses RLS, so enforce the role here.
  const caller = await callerAccount('agent')
  if ('denied' in caller) return caller.denied

  const body = await request.json().catch(() => null)
  if (!body) return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })

  const admin = supabaseAdmin()

  // Ownership check before we touch anything. Load the fields we need
  // to compute the post-patch "effective" state for validation.
  const { data: existing } = await admin
    .from('automations')
    .select('id, is_active, trigger_type, trigger_config')
    .eq('id', id)
    .eq('account_id', caller.accountId)
    .maybeSingle()
  if (!existing) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  }

  const update: Record<string, unknown> = {}
  for (const k of [
    'name',
    'description',
    'template_group',
    'trigger_type',
    'trigger_config',
    'is_active',
  ] as const) {
    if (k in body) update[k] = body[k]
  }

  // Re-filing is not an edit. `template_group` is display-only metadata
  // — it cannot make a valid automation invalid — so a PATCH carrying
  // nothing else skips the activation check below. Without this, moving
  // an *active* automation to another group would run it through
  // validation and could be rejected over unrelated config drift, i.e.
  // renaming a folder could fail on the contents of the folder.
  // `body.steps` is deliberately part of the test: steps are replaced
  // further down, outside `update`, so a patch carrying both would
  // otherwise rewrite the step tree with validation switched off.
  const onlyRefiling =
    'template_group' in update &&
    Object.keys(update).length === 1 &&
    !Array.isArray(body.steps)

  // If this PATCH leaves the automation active (either explicitly
  // activating it OR editing an already-active one), validate the
  // merged configuration first. Activation is the natural gate — drafts
  // are still allowed to be incomplete.
  const willBeActive =
    typeof update.is_active === 'boolean' ? update.is_active : existing.is_active
  if (willBeActive && !onlyRefiling) {
    const mergedTriggerType = (update.trigger_type ?? existing.trigger_type) as string
    const mergedTriggerConfig = update.trigger_config ?? existing.trigger_config
    const mergedSteps = Array.isArray(body.steps)
      ? (body.steps as { step_type: string; step_config: Record<string, unknown> }[])
      : await loadStepsTree(id)
    const issues = [
      ...validateTriggerForActivation(mergedTriggerType, mergedTriggerConfig),
      ...validateStepsForActivation(mergedSteps),
    ]
    if (issues.length > 0) {
      return NextResponse.json(
        {
          error: 'Cannot keep automation active with invalid configuration',
          issues,
        },
        { status: 400 },
      )
    }
  }

  if (Object.keys(update).length > 0) {
    const { error: updErr } = await admin
      .from('automations')
      .update(update)
      .eq('id', id)
    if (updErr) return NextResponse.json({ error: updErr.message }, { status: 500 })
  }

  // Turning an automation off has to drain what it already queued, not
  // just stop new runs. Anything parked at a `wait` step lives in
  // automation_pending_executions and would otherwise keep firing for as
  // long as the longest wait — which is how a switched-off automation
  // kept sending templates a full day later. The engine refuses to
  // resume an inactive automation too; this is the eager half, so the
  // queue reflects the toggle immediately instead of one row at a time.
  if (update.is_active === false) {
    const { error: drainErr } = await admin
      .from('automation_pending_executions')
      .update({ status: 'failed' })
      .eq('automation_id', id)
      .eq('status', 'pending')
    // Non-fatal: the automation *is* off, and the engine-side guard
    // still catches every one of these rows when the cron reaches them.
    if (drainErr) {
      console.error('[automations] failed to drain pending queue on deactivate:', drainErr)
    }
  }

  if (Array.isArray(body.steps)) {
    const err = await replaceSteps(id, body.steps as BuilderStepInput[])
    if (err) return NextResponse.json({ error: err }, { status: 500 })
  }

  return NextResponse.json({ ok: true })
}

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params

  // Deleting an automation is a write — enforce `agent` (the service-role
  // client below bypasses the agent-gated automations_delete RLS).
  const caller = await callerAccount('agent')
  if ('denied' in caller) return caller.denied

  const { data: deleted, error } = await supabaseAdmin()
    .from('automations')
    .delete()
    .eq('id', id)
    .eq('account_id', caller.accountId)
    .select('id')
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  if (!deleted || deleted.length === 0) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  }
  return NextResponse.json({ ok: true })
}
