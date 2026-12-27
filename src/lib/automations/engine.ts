import type {
  Automation,
  AutomationLogStepResult,
  AutomationStep,
  AutomationTriggerType,
  ConditionStepConfig,
  KeywordMatchTriggerConfig,
  InteractiveReplyTriggerConfig,
  MoveDealStepConfig,
  DealStageChangedTriggerConfig,
  TagTriggerConfig,
  SendMessageStepConfig,
  SendButtonsStepConfig,
  SendListStepConfig,
  SendTemplateStepConfig,
  SendWebhookStepConfig,
  TagStepConfig,
  UpdateContactFieldStepConfig,
  WaitStepConfig,
  CreateDealStepConfig,
  AssignConversationStepConfig,
} from '@/types'
import { supabaseAdmin } from './admin-client'
import { engineSendText, engineSendTemplate, engineSendInteractive } from './meta-send'
import { validateInteractivePayload } from '@/lib/whatsapp/interactive'
import { isDeliverableUrl } from '@/lib/webhooks/ssrf'

// ------------------------------------------------------------
// Public API
// ------------------------------------------------------------

export interface AutomationContext {
  /** Raw message text, for keyword_match + message_content conditions. */
  message_text?: string
  /** Conversation the event belongs to, if any. */
  conversation_id?: string
  /** Arbitrary variables accumulated during execution. */
  vars?: Record<string, unknown>
  /** The tag id that was added, for tag_added trigger. */
  tag_id?: string
  /** Agent the conversation was assigned to, for conversation_assigned. */
  agent_id?: string
  /** Button / list-row id the customer tapped, for interactive_reply. */
  interactive_reply_id?: string
  /** The deal behind a deal_stage_changed / deal_won / deal_lost event. */
  deal_id?: string
  /** Stage the deal just landed in, for deal_stage_changed. */
  stage_id?: string
  /** Stage it came from, for message interpolation and webhooks. */
  from_stage_id?: string
}

export interface DispatchInput {
  /** Account-level tenancy key. Drives the lookup of which active
   *  automations to fire — `automations.account_id` is the tenant
   *  isolation after migration 017. Replaces the previous `userId`
   *  field; the per-automation user_id is read off each row when
   *  needed (sender identity for outbound messages, log audit). */
  accountId: string
  triggerType: AutomationTriggerType
  contactId?: string | null
  context?: AutomationContext
}

/**
 * Fire all active automations matching the given trigger for an
 * account.
 *
 * Must never throw — callers use fire-and-forget from the webhook.
 * All errors are caught and logged; per-automation failures are
 * recorded into automation_logs with status='failed'.
 */
export async function runAutomationsForTrigger(input: DispatchInput): Promise<void> {
  try {
    const db = supabaseAdmin()

    // Tenant isolation. `contactId` can be caller-supplied (the manual
    // POST /api/automations/engine entrypoint reads it straight from the
    // request body), and every step below runs through the service-role
    // client, which bypasses RLS. So before any step can touch the
    // contact, verify it actually belongs to this account. A foreign or
    // forged id is refused silently — callers are fire-and-forget, and a
    // distinct error would leak whether a given contact UUID exists.
    if (input.contactId) {
      const { data: owned, error: ownErr } = await db
        .from('contacts')
        .select('id')
        .eq('id', input.contactId)
        .eq('account_id', input.accountId)
        .maybeSingle()
      if (ownErr) {
        console.error('[automations] contact ownership check failed:', ownErr)
        return
      }
      if (!owned) {
        console.warn('[automations] contact not in account, refusing dispatch', input.contactId)
        return
      }
    }

    const { data: automations, error } = await db
      .from('automations')
      .select('*')
      .eq('account_id', input.accountId)
      .eq('trigger_type', input.triggerType)
      .eq('is_active', true)

    if (error) {
      console.error('[automations] fetch failed:', error)
      return
    }
    if (!automations || automations.length === 0) return

    for (const automation of automations as Automation[]) {
      if (!triggerMatches(automation, input.context)) continue
      try {
        await executeAutomation(automation, input)
      } catch (err) {
        console.error('[automations] execute failed:', automation.id, err)
      }
    }
  } catch (err) {
    console.error('[automations] dispatch failed:', err)
  }
}

/**
 * Resume a run that was parked at a wait step. Called from the cron
 * endpoint after it grabs a due `automation_pending_executions` row.
 */
export async function resumePendingExecution(pending: {
  id: string
  automation_id: string
  /** Audit-only; the automation row carries account_id for tenancy. */
  user_id: string
  /** Account-scoped lookups read from the automation row, so this
   *  field is just here to mirror the row shape and keep the cron's
   *  pass-through self-documenting. */
  account_id: string
  contact_id: string | null
  log_id: string | null
  parent_step_id: string | null
  branch: 'yes' | 'no' | null
  next_step_position: number
  context: AutomationContext
}): Promise<void> {
  const db = supabaseAdmin()
  const { data: automation, error } = await db
    .from('automations')
    .select('*')
    .eq('id', pending.automation_id)
    .single()

  if (error || !automation) {
    console.error('[automations] resume: missing automation', pending.automation_id, error)
    await markPending(pending.id, 'failed')
    return
  }

  // A parked run is not covered by the is_active filter in
  // runAutomationsForTrigger — that one only gates *new* runs. Without
  // this check, turning an automation off leaves its queue live and it
  // keeps sending for as long as the longest wait step.
  if (!(automation as Automation).is_active) {
    console.warn('[automations] resume: automation inactive, cancelling', pending.automation_id)
    await markPending(pending.id, 'failed')
    return
  }

  // The state that triggered this run may have been undone during the
  // wait — most often the customer replied and the tag was removed.
  if (
    !(await stillSatisfiesTrigger(
      automation as Automation,
      pending.contact_id,
      pending.context ?? {},
    ))
  ) {
    console.warn(
      '[automations] resume: trigger no longer satisfied, cancelling',
      pending.automation_id,
      pending.contact_id,
    )
    await markPending(pending.id, 'failed')
    return
  }

  try {
    await executeStepsFrom({
      automation: automation as Automation,
      contactId: pending.contact_id,
      context: pending.context ?? {},
      parentStepId: pending.parent_step_id,
      branch: pending.branch,
      startPosition: pending.next_step_position,
      logId: pending.log_id,
      triggerEvent: 'resumed_wait',
    })
    await markPending(pending.id, 'done')
  } catch (err) {
    console.error('[automations] resume failed:', err)
    await markPending(pending.id, 'failed')
  }
}

// ------------------------------------------------------------
// Internal execution
// ------------------------------------------------------------

async function executeAutomation(automation: Automation, input: DispatchInput) {
  const db = supabaseAdmin()

  const { data: log, error: logErr } = await db
    .from('automation_logs')
    .insert({
      automation_id: automation.id,
      // Tenancy: matches automation.account_id (NOT NULL post-017).
      account_id: automation.account_id,
      // Audit: keeps the historical "author of this automation"
      // pointer so logs still attribute to the right user even
      // after teammates join the account.
      user_id: automation.user_id,
      contact_id: input.contactId ?? null,
      trigger_event: input.triggerType,
      steps_executed: [],
      status: 'success',
    })
    .select()
    .single()

  if (logErr || !log) {
    console.error('[automations] cannot create log:', logErr)
    return
  }

  await executeStepsFrom({
    automation,
    contactId: input.contactId ?? null,
    context: input.context ?? {},
    parentStepId: null,
    branch: null,
    startPosition: 0,
    logId: log.id,
    triggerEvent: input.triggerType,
  })

  // Atomic counter update via the SQL function from migration 007.
  // Doing this with a client-side read-modify-write raced when the
  // same automation fired for two contacts simultaneously — both
  // would read N and both write N+1, losing one count permanently.
  const { error: rpcErr } = await db.rpc('increment_automation_execution_count', {
    p_automation_id: automation.id,
  })
  if (rpcErr) {
    console.error('[automations] increment counter failed:', rpcErr)
  }
}

interface ExecuteArgs {
  automation: Automation
  contactId: string | null
  context: AutomationContext
  parentStepId: string | null
  branch: 'yes' | 'no' | null
  startPosition: number
  logId: string | null
  triggerEvent: string
}

async function executeStepsFrom(args: ExecuteArgs): Promise<void> {
  const db = supabaseAdmin()

  const baseQuery = db
    .from('automation_steps')
    .select('*')
    .eq('automation_id', args.automation.id)
    .gte('position', args.startPosition)
    .order('position', { ascending: true })

  const scoped =
    args.parentStepId === null
      ? baseQuery.is('parent_step_id', null)
      : baseQuery.eq('parent_step_id', args.parentStepId).eq('branch', args.branch ?? 'yes')

  const { data: steps, error: stepsErr } = await scoped

  if (stepsErr) {
    await finalizeLog(args.logId, 'failed', stepsErr.message)
    return
  }
  if (!steps || steps.length === 0) {
    if (args.parentStepId === null && args.logId) {
      await appendResults(args.logId, [], 'success', null)
    }
    return
  }

  const results: AutomationLogStepResult[] = []
  let status: 'success' | 'partial' | 'failed' = 'success'
  let errorMessage: string | null = null

  for (const step of steps as AutomationStep[]) {
    // `wait` is the suspension point: enqueue and stop processing this
    // scope. The cron endpoint will pick it up later.
    if (step.step_type === 'wait') {
      const cfg = step.step_config as WaitStepConfig
      const ms = waitMs(cfg)
      await db.from('automation_pending_executions').insert({
        automation_id: args.automation.id,
        // Tenancy: account_id required NOT NULL post-017.
        account_id: args.automation.account_id,
        user_id: args.automation.user_id,
        contact_id: args.contactId,
        log_id: args.logId,
        parent_step_id: args.parentStepId,
        branch: args.branch,
        next_step_position: step.position + 1,
        context: args.context,
        run_at: new Date(Date.now() + ms).toISOString(),
        status: 'pending',
      })
      results.push({
        step_id: step.id,
        step_type: step.step_type,
        status: 'success',
        detail: `waiting ${cfg.amount} ${cfg.unit}`,
      })
      status = 'partial'
      await appendResults(args.logId, results, status, errorMessage)
      return
    }

    try {
      if (step.step_type === 'condition') {
        const cfg = step.step_config as ConditionStepConfig
        const taken = await evaluateCondition(cfg, args)
        results.push({
          step_id: step.id,
          step_type: 'condition',
          status: 'success',
          detail: `branch=${taken ? 'yes' : 'no'}`,
        })
        // Recurse into the chosen branch at position 0 (children use their
        // own ordering within the branch scope).
        await executeStepsFrom({
          ...args,
          parentStepId: step.id,
          branch: taken ? 'yes' : 'no',
          startPosition: 0,
          logId: args.logId,
        })
        continue
      }

      const detail = await runStep(step, args)
      results.push({
        step_id: step.id,
        step_type: step.step_type,
        status: 'success',
        detail,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      results.push({
        step_id: step.id,
        step_type: step.step_type,
        status: 'failed',
        detail: msg,
      })
      status = 'failed'
      errorMessage = msg
      break
    }
  }

  if (args.parentStepId === null) {
    await appendResults(args.logId, results, status, errorMessage)
  } else {
    // Nested branch — the outer scope decides the final status, except
    // for a failure: the outer scope only sees that the condition itself
    // evaluated, so it reported "success" for a message never sent.
    await appendResults(
      args.logId,
      results,
      status === 'failed' ? 'failed' : null,
      errorMessage,
    )
  }
}

async function runStep(step: AutomationStep, args: ExecuteArgs): Promise<string> {
  const db = supabaseAdmin()

  switch (step.step_type) {
    case 'send_message': {
      const cfg = step.step_config as SendMessageStepConfig
      if (!args.contactId) throw new Error('send_message needs a contact')
      const text = interpolate(
        cfg.text,
        args,
        await loadInterpolationContact(args, [cfg.text]),
      )
      if (!text.trim()) throw new Error('send_message has empty text')
      const conversationId = await resolveConversationId(args)
      const { whatsapp_message_id } = await engineSendText({
        accountId: args.automation.account_id,
        userId: args.automation.user_id,
        conversationId,
        contactId: args.contactId,
        text,
      })
      return `sent via Meta (${whatsapp_message_id})`
    }

    case 'send_buttons':
    case 'send_list': {
      const payload = step.step_config as SendButtonsStepConfig | SendListStepConfig
      if (!args.contactId) throw new Error(`${step.step_type} needs a contact`)
      // Validate against Meta's limits before the network call so a bad
      // payload surfaces as a clear failed-step detail rather than a raw
      // Meta 400 mid-conversation.
      const check = validateInteractivePayload(payload)
      if (!check.ok) throw new Error(check.error)
      const conversationId = await resolveConversationId(args)
      const { whatsapp_message_id } = await engineSendInteractive({
        accountId: args.automation.account_id,
        userId: args.automation.user_id,
        conversationId,
        contactId: args.contactId,
        payload,
      })
      return `interactive sent via Meta (${whatsapp_message_id})`
    }

    case 'send_template': {
      const cfg = step.step_config as SendTemplateStepConfig
      if (!args.contactId) throw new Error('send_template needs a contact')
      if (!cfg.template_name) throw new Error('send_template needs template_name')
      // No conversation is fine here. A template is the one message Meta
      // delivers to someone who never wrote (a Facebook lead, say), so
      // the sender opens the conversation once Meta accepts it.
      const conversationId = await findConversationId(args)
      // Meta templates use positional {{1}}, {{2}}, … placeholders, so
      // we MUST emit params in strict numeric order. Lexicographic sort
      // of "1", "2", …, "10" yields "1", "10", "2", … which silently
      // scrambles every template with ≥10 variables.
      const params = cfg.variables
        ? Object.keys(cfg.variables)
            .sort((a, b) => {
              const na = Number(a)
              const nb = Number(b)
              const aNum = Number.isFinite(na)
              const bNum = Number.isFinite(nb)
              if (aNum && bNum) return na - nb
              if (aNum) return -1
              if (bNum) return 1
              return a.localeCompare(b)
            })
            .map((k) => String(cfg.variables![k]))
        : []
      const tplContact = await loadInterpolationContact(args, params)
      const resolvedParams = params.map((p) => interpolate(p, args, tplContact))
      // Meta rejects an empty parameter, which would fail the whole
      // send. Surface it as a clear step failure instead of a cryptic
      // provider error — the fix is a `|fallback` in the config.
      const emptyAt = resolvedParams.findIndex((p) => !p.trim())
      if (emptyAt !== -1) {
        throw new Error(
          `send_template: variable {{${emptyAt + 1}}} resolved empty. Add a fallback, e.g. {{contact.first_name|cliente}}`,
        )
      }
      const { whatsapp_message_id } = await engineSendTemplate({
        accountId: args.automation.account_id,
        userId: args.automation.user_id,
        conversationId,
        contactId: args.contactId,
        templateName: cfg.template_name,
        language: cfg.language,
        params: resolvedParams,
      })
      return `template sent via Meta (${whatsapp_message_id})`
    }

    case 'add_tag': {
      // contact_tags has no account_id column; cross-tenant protection for
      // the attacker-supplied contactId comes from the ownership guard in
      // runAutomationsForTrigger.
      const cfg = step.step_config as TagStepConfig
      if (!args.contactId || !cfg.tag_id) throw new Error('add_tag needs contact + tag_id')
      const { data: inserted } = await db
        .from('contact_tags')
        .upsert(
          { contact_id: args.contactId, tag_id: cfg.tag_id },
          { onConflict: 'contact_id,tag_id', ignoreDuplicates: true },
        )
        .select('id')
      // Chain tag-driven automations, but only when the tag is genuinely
      // new on the contact — re-adding is a no-op and must not re-fire.
      // (That "new only" rule is also what bounds add_tag → tag_added
      // recursion: a cycle re-adds an existing tag and stops.)
      if (inserted && inserted.length > 0) {
        await runAutomationsForTrigger({
          accountId: args.automation.account_id,
          triggerType: 'tag_added',
          contactId: args.contactId,
          context: { tag_id: cfg.tag_id },
        })
      }
      return `tag ${cfg.tag_id} added`
    }

    case 'remove_tag': {
      // See add_tag: tenant scoping relies on the runAutomationsForTrigger
      // ownership guard, since contact_tags carries no account_id.
      const cfg = step.step_config as TagStepConfig
      if (!args.contactId || !cfg.tag_id) throw new Error('remove_tag needs contact + tag_id')
      const { data: deleted } = await db
        .from('contact_tags')
        .delete()
        .eq('contact_id', args.contactId)
        .eq('tag_id', cfg.tag_id)
        .select('id')
      // Same "genuinely changed only" rule as add_tag: removing an
      // already-absent tag is a no-op and must not fire, which is also
      // what bounds remove_tag → tag_removed recursion.
      if (deleted && deleted.length > 0) {
        await runAutomationsForTrigger({
          accountId: args.automation.account_id,
          triggerType: 'tag_removed',
          contactId: args.contactId,
          context: { tag_id: cfg.tag_id },
        })
      }
      return `tag ${cfg.tag_id} removed`
    }

    case 'assign_conversation': {
      const cfg = step.step_config as AssignConversationStepConfig
      if (!args.contactId) throw new Error('assign_conversation needs a contact')
      let agentId = cfg.agent_id
      if (cfg.mode === 'round_robin') {
        // Pick any member of the account. The existing implementation
        // only ever returned the automation's author; preserving that
        // shape until a real round-robin algorithm replaces it.
        const { data: profiles } = await db
          .from('profiles')
          .select('user_id')
          .eq('account_id', args.automation.account_id)
          .limit(1)
        agentId = profiles?.[0]?.user_id
      }
      if (!agentId) return 'no agent resolved'
      await db
        .from('conversations')
        .update({ assigned_agent_id: agentId })
        .eq('account_id', args.automation.account_id)
        .eq('contact_id', args.contactId)
      return `assigned to ${agentId}`
    }

    case 'update_contact_field': {
      const cfg = step.step_config as UpdateContactFieldStepConfig
      if (!args.contactId) throw new Error('update_contact_field needs a contact')
      // Resolve workflow variables ({{ vars.* }}, {{ message.text }}) so custom
      // values can be populated dynamically from the triggering context.
      const value = interpolate(cfg.value, args)

      // Custom fields are encoded as `custom:<custom_field_id>`; anything else
      // is a built-in contact column.
      if (cfg.field.startsWith('custom:')) {
        const customFieldId = cfg.field.slice('custom:'.length)
        if (!customFieldId) {
          return `field ${cfg.field} not writable from automations`
        }
        // Defense in depth: the service-role client bypasses RLS, so confirm
        // the field definition belongs to this account before writing.
        const { data: field } = await db
          .from('custom_fields')
          .select('id')
          .eq('id', customFieldId)
          .eq('account_id', args.automation.account_id)
          .maybeSingle()
        if (!field) {
          return `field ${cfg.field} not writable from automations`
        }
        // Upsert on the table's UNIQUE(contact_id, custom_field_id) so repeated
        // runs overwrite rather than duplicate. Tenancy is enforced above and,
        // for the contact side, by the entry-point ownership guard.
        await db
          .from('contact_custom_values')
          .upsert(
            { contact_id: args.contactId, custom_field_id: customFieldId, value },
            { onConflict: 'contact_id,custom_field_id' },
          )
        return `custom field updated`
      }

      const allowed = new Set(['name', 'email', 'company'])
      if (!allowed.has(cfg.field)) {
        return `field ${cfg.field} not writable from automations`
      }
      // Defense in depth: scope the service-role write to the account so
      // a future caller that skips the entry-point ownership guard still
      // cannot write across tenants.
      await db
        .from('contacts')
        .update({ [cfg.field]: value, updated_at: new Date().toISOString() })
        .eq('id', args.contactId)
        .eq('account_id', args.automation.account_id)
      return `${cfg.field} updated`
    }

    case 'create_deal': {
      const cfg = step.step_config as CreateDealStepConfig
      if (!cfg.pipeline_id || !cfg.stage_id) throw new Error('create_deal needs pipeline + stage')
      // Match the account's configured default currency rather than
      // the static `deals.currency` DB default — keeps automation-
      // created deals consistent with the one-currency-per-account
      // rule (issue #218). Fall back to USD if the row is somehow
      // missing the value (pre-021 forks).
      const { data: acct } = await db
        .from('accounts')
        .select('default_currency')
        .eq('id', args.automation.account_id)
        .maybeSingle()
      await db.from('deals').insert({
        // Tenancy + audit, same split as automation_logs above.
        account_id: args.automation.account_id,
        user_id: args.automation.user_id,
        pipeline_id: cfg.pipeline_id,
        stage_id: cfg.stage_id,
        contact_id: args.contactId,
        title: interpolate(cfg.title, args),
        value: cfg.value ?? 0,
        currency: acct?.default_currency ?? 'USD',
        status: 'open',
      })
      return 'deal created'
    }

    case 'move_deal': {
      const cfg = step.step_config as MoveDealStepConfig
      if (!args.contactId || !cfg.stage_id) {
        throw new Error('move_deal needs contact + stage_id')
      }
      // Resolve the destination stage, then verify through its pipeline
      // that it belongs to this account — the service-role client
      // bypasses RLS, and a forged stage_id must not move deals across
      // tenants (or into a foreign board).
      const { data: stage, error: stageErr } = await db
        .from('pipeline_stages')
        .select('id, pipeline_id')
        .eq('id', cfg.stage_id)
        .maybeSingle()
      if (stageErr) throw new Error(`stage lookup failed: ${stageErr.message}`)
      if (!stage) throw new Error('move_deal: stage not found')
      const { data: pipeline, error: pipeErr } = await db
        .from('pipelines')
        .select('id')
        .eq('id', stage.pipeline_id)
        .eq('account_id', args.automation.account_id)
        .maybeSingle()
      if (pipeErr) throw new Error(`pipeline lookup failed: ${pipeErr.message}`)
      if (!pipeline) throw new Error('move_deal: stage not in this account')

      // The contact's newest open deal in that pipeline is the one that
      // moves. No open deal is a soft no-op, not a failure — automations
      // routinely fire for contacts that never got a deal (e.g. the
      // quote-tag sequence on a contact created before the pipeline
      // automation existed).
      const { data: deal, error: dealErr } = await db
        .from('deals')
        .select('id, stage_id')
        .eq('account_id', args.automation.account_id)
        .eq('contact_id', args.contactId)
        .eq('pipeline_id', stage.pipeline_id)
        .eq('status', 'open')
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle()
      if (dealErr) throw new Error(`deal lookup failed: ${dealErr.message}`)
      if (!deal) return 'no open deal to move'
      if (deal.stage_id === cfg.stage_id) return 'deal already in stage'

      const { error: moveErr } = await db
        .from('deals')
        .update({ stage_id: cfg.stage_id })
        .eq('id', deal.id)
        .eq('account_id', args.automation.account_id)
      if (moveErr) throw new Error(`deal move failed: ${moveErr.message}`)
      // A straight DB update: it does NOT fire `deal_stage_changed`, and
      // moving onto a won stage wins the deal via the deals trigger
      // (migration 052) without firing `deal_won` either.
      return `deal ${deal.id} moved to stage ${cfg.stage_id}`
    }

    case 'send_webhook': {
      const cfg = step.step_config as SendWebhookStepConfig
      if (!cfg.url) throw new Error('send_webhook needs url')
      // SSRF guard: the URL and headers are account-controlled and the
      // server makes the request, so refuse any destination that resolves
      // to a private / loopback / link-local / reserved address. Mirrors
      // the webhook_endpoints delivery path (see lib/webhooks/deliver.ts).
      if (!(await isDeliverableUrl(cfg.url))) {
        throw new Error('send_webhook: destination not allowed')
      }
      const body = cfg.body_template ? interpolate(cfg.body_template, args) : JSON.stringify(args.context)
      const res = await fetch(cfg.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(cfg.headers ?? {}) },
        body,
        // Do NOT follow redirects — a public URL could 3xx-bounce to an
        // internal address, defeating the guard above. Bound the request
        // so a hung/slow internal host can't tie up the runner.
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
      })
      if (!res.ok) throw new Error(`webhook returned ${res.status}`)
      return `webhook ${res.status}`
    }

    case 'close_conversation': {
      if (!args.contactId) throw new Error('close_conversation needs a contact')
      // Not an `auto_*` reason: those belong to the lifecycle sweep and
      // reopen the contact's deal when the chat reopens.
      await db
        .from('conversations')
        .update({
          status: 'closed',
          close_reason: 'automation',
          updated_at: new Date().toISOString(),
        })
        .eq('account_id', args.automation.account_id)
        .eq('contact_id', args.contactId)
      return 'conversation closed'
    }

    default:
      return `unknown step: ${step.step_type}`
  }
}

// ------------------------------------------------------------
// Helpers
// ------------------------------------------------------------

/**
 * Pick the conversation a send-type step should use, or null if the
 * contact has none yet. Prefer the id the webhook handed us (it's the
 * one that just got the inbound message); fall back to the contact's
 * conversation for resumed/wait paths and manual engine POSTs.
 */
async function findConversationId(args: ExecuteArgs): Promise<string | null> {
  const fromCtx = args.context.conversation_id
  if (fromCtx) return fromCtx
  if (!args.contactId) throw new Error('cannot resolve conversation: no contact')
  const { data, error } = await supabaseAdmin()
    .from('conversations')
    .select('id')
    .eq('account_id', args.automation.account_id)
    .eq('contact_id', args.contactId)
    .maybeSingle()
  if (error) throw new Error(`conversation lookup failed: ${error.message}`)
  return (data?.id as string | undefined) ?? null
}

/**
 * The conversation for a free-form send (text, buttons, list). Throws
 * if the contact has none: Meta delivers those only within 24 hours of
 * the customer's last message, and a contact without a conversation has
 * not written at all. The crm-auditor classifies failures by this exact
 * error text.
 */
async function resolveConversationId(args: ExecuteArgs): Promise<string> {
  const conversationId = await findConversationId(args)
  if (!conversationId) throw new Error('no conversation for contact')
  return conversationId
}

export function triggerMatches(automation: Automation, ctx: AutomationContext | undefined): boolean {
  if (automation.trigger_type === 'keyword_match') {
    const cfg = automation.trigger_config as KeywordMatchTriggerConfig
    if (!cfg?.keywords || cfg.keywords.length === 0) return false
    const text = (ctx?.message_text ?? '').toString()
    if (!text) return false
    const haystack = cfg.case_sensitive ? text : text.toLowerCase()
    return cfg.keywords.some((raw) => {
      const k = cfg.case_sensitive ? raw : raw.toLowerCase()
      return cfg.match_type === 'exact' ? haystack === k : haystack.includes(k)
    })
  }

  // Fire only for the configured tag. An automation saved without a
  // tag_id matches any tag (documented catch-all); a dispatch without a
  // tag in context can only match those catch-alls.
  if (automation.trigger_type === 'tag_added' || automation.trigger_type === 'tag_removed') {
    const cfg = automation.trigger_config as TagTriggerConfig
    if (!cfg?.tag_id) return true
    return ctx?.tag_id === cfg.tag_id
  }

  // Match on the tapped button / list-row id (exact). Lets multi-step
  // menus be chained: automation A sends buttons, automation B fires on
  // the reply id and sends the next step.
  if (automation.trigger_type === 'interactive_reply') {
    const cfg = automation.trigger_config as InteractiveReplyTriggerConfig
    const replyId = ctx?.interactive_reply_id
    if (!replyId || !Array.isArray(cfg?.reply_ids) || cfg.reply_ids.length === 0) {
      return false
    }
    return cfg.reply_ids.includes(replyId)
  }

  // Same catch-all shape as tag_added: no stage configured means "any
  // move on this board". Fires for moves made through the deals API —
  // the Kanban and the deal sheet. The move_deal step writes the row
  // directly and does not fire it.
  if (automation.trigger_type === 'deal_stage_changed') {
    const cfg = automation.trigger_config as DealStageChangedTriggerConfig
    if (!cfg?.stage_id) return true
    return ctx?.stage_id === cfg.stage_id
  }

  return true
}

/**
 * Does this contact currently carry this tag?
 *
 * contact_tags has no account_id column (its RLS keys off the parent
 * contact), so tenant scoping here relies on the contact-ownership
 * guard in runAutomationsForTrigger.
 */
async function contactHasTag(contactId: string, tagId: string): Promise<boolean> {
  const { count } = await supabaseAdmin()
    .from('contact_tags')
    .select('id', { count: 'exact', head: true })
    .eq('contact_id', contactId)
    .eq('tag_id', tagId)
  return (count ?? 0) > 0
}

/**
 * Re-check a parked run's trigger before it resumes.
 *
 * `triggerMatches` answers "should this fire?" at dispatch time, reading
 * the event context. A `wait` step poses a different question: the event
 * happened a day ago — is the *state* it described still true? Dropping
 * the tag is how the product cancels a queued nudge ("FB Pendiente WA →
 * quitar al responder", "Clear follow-up tag on reply"), so a resume that
 * skipped this check would send anyway and leave those escape hatches
 * purely cosmetic.
 *
 * Only state-shaped triggers have something to re-read. Event-shaped ones
 * (a message arrived, a keyword matched, a button was tapped) describe a
 * moment that already passed and cannot be re-tested, so they pass.
 */
async function stillSatisfiesTrigger(
  automation: Automation,
  contactId: string | null,
  context: AutomationContext,
): Promise<boolean> {
  if (automation.trigger_type === 'tag_added') {
    const cfg = automation.trigger_config as TagTriggerConfig
    // The catch-all (no tag configured) matched any tag on the way in, so
    // there is no particular tag to still require on the way out.
    if (!cfg?.tag_id) return true
    if (!contactId) return false
    return contactHasTag(contactId, cfg.tag_id)
  }

  if (automation.trigger_type === 'deal_stage_changed') {
    const cfg = automation.trigger_config as DealStageChangedTriggerConfig
    if (!cfg?.stage_id) return true
    if (!context.deal_id) return false
    const { data } = await supabaseAdmin()
      .from('deals')
      .select('stage_id')
      .eq('id', context.deal_id)
      .eq('account_id', automation.account_id)
      .maybeSingle()
    return data?.stage_id === cfg.stage_id
  }

  return true
}

async function evaluateCondition(cfg: ConditionStepConfig, args: ExecuteArgs): Promise<boolean> {
  const db = supabaseAdmin()
  switch (cfg.subject) {
    case 'tag_presence': {
      if (!args.contactId || !cfg.operand) return false
      return contactHasTag(args.contactId, cfg.operand)
    }
    case 'contact_field': {
      if (!args.contactId || !cfg.operand) return false
      // Scope to the account so the condition can't be turned into a
      // cross-tenant read oracle via the service-role client.
      const { data } = await db
        .from('contacts')
        .select(cfg.operand)
        .eq('id', args.contactId)
        .eq('account_id', args.automation.account_id)
        .maybeSingle()
      const v = (data as Record<string, unknown> | null)?.[cfg.operand]
      return v != null && String(v) === String(cfg.value ?? '')
    }
    case 'message_content': {
      const text = (args.context.message_text ?? '').toString()
      return text.toLowerCase().includes((cfg.value ?? '').toLowerCase())
    }
    case 'time_of_day': {
      // operand form "HH:mm-HH:mm" — true if now is within that window
      // (supports over-midnight ranges like "18:00-09:00").
      const [from, to] = (cfg.operand ?? '').split('-')
      if (!from || !to) return false
      const now = new Date()
      const mins = now.getHours() * 60 + now.getMinutes()
      const parse = (s: string) => {
        const [h, m] = s.split(':').map(Number)
        return (h || 0) * 60 + (m || 0)
      }
      const f = parse(from)
      const t = parse(to)
      return f <= t ? mins >= f && mins < t : mins >= f || mins < t
    }
    default:
      return false
  }
}

function waitMs(cfg: WaitStepConfig): number {
  const unitMs = cfg.unit === 'days' ? 86_400_000 : cfg.unit === 'hours' ? 3_600_000 : 60_000
  return Math.max(1_000, cfg.amount * unitMs)
}

/** Contact fields available to `{{contact.*}}` placeholders. Fetched
 *  only when a step actually references one. */
interface InterpolationContact {
  name: string | null
}

/**
 * The contact behind `{{contact.*}}`, for any step that writes to the
 * customer. Null — and no query — when none of `texts` asks for it,
 * which is most of them.
 */
async function loadInterpolationContact(
  args: ExecuteArgs,
  texts: readonly string[],
): Promise<InterpolationContact | null> {
  if (!args.contactId || !texts.some((t) => /\{\{\s*contact\./.test(t))) {
    return null
  }
  const { data } = await supabaseAdmin()
    .from('contacts')
    .select('name')
    .eq('id', args.contactId)
    .eq('account_id', args.automation.account_id)
    .maybeSingle()
  return { name: (data?.name as string | null) ?? null }
}

/**
 * Expand `{{…}}` placeholders. Supports `{{message.text}}`,
 * `{{vars.x}}`, and — when a contact is supplied — `{{contact.name}}`
 * and `{{contact.first_name}}`.
 *
 * A `|fallback` suffix supplies a default when the value resolves
 * empty: `{{contact.first_name|cliente}}`. This matters for WhatsApp
 * templates, where Meta rejects an empty parameter outright — a
 * nameless contact would otherwise fail the whole send instead of
 * degrading to a generic greeting. The fallback lives in the
 * automation's config rather than in code so it can be written in the
 * account's own language.
 */
/**
 * First word of a contact's name, or `fallback` when there is none —
 * `{{contact.first_name|fallback}}` outside a template string. Meta
 * rejects an empty template parameter, so senders always pass one.
 */
export function firstNameOr(name: string | null | undefined, fallback: string): string {
  const first = (name ?? '').trim().split(/\s+/)[0] ?? ''
  return first || fallback
}

export function interpolate(
  s: string,
  args: ExecuteArgs,
  contact?: InterpolationContact | null,
): string {
  return s.replace(
    /\{\{\s*([\w.]+)\s*(?:\|([^}]*))?\}\}/g,
    (_, key: string, fallback?: string) => {
      const [ns, prop] = String(key).split('.')
      let value = ''
      if (ns === 'message' && prop === 'text') {
        value = String(args.context.message_text ?? '')
      } else if (ns === 'vars' && prop) {
        value = String(args.context.vars?.[prop] ?? '')
      } else if (ns === 'contact' && contact) {
        value = prop === 'first_name' ? firstNameOr(contact.name, '') : (contact.name ?? '').trim()
      }
      return value.trim() || (fallback ?? '').trim()
    },
  )
}

async function appendResults(
  logId: string | null,
  newItems: AutomationLogStepResult[],
  status: 'success' | 'partial' | 'failed' | null,
  errorMessage: string | null,
) {
  if (!logId) return
  const db = supabaseAdmin()
  const { data: existing } = await db
    .from('automation_logs')
    .select('steps_executed, status')
    .eq('id', logId)
    .single()
  const merged = [
    ...((existing?.steps_executed as AutomationLogStepResult[] | undefined) ?? []),
    ...newItems,
  ]
  const update: Record<string, unknown> = { steps_executed: merged }
  // Nested branches pass null unless they failed, and a failure stays:
  // the scopes that finish after it must not paint over it.
  if (status !== null && existing?.status !== 'failed') {
    update.status = status
  }
  if (errorMessage) update.error_message = errorMessage
  await db.from('automation_logs').update(update).eq('id', logId)
}

async function finalizeLog(
  logId: string | null,
  status: 'success' | 'partial' | 'failed',
  errorMessage: string | null,
) {
  if (!logId) return
  await supabaseAdmin()
    .from('automation_logs')
    .update({ status, error_message: errorMessage })
    .eq('id', logId)
}

async function markPending(id: string, status: 'done' | 'failed') {
  await supabaseAdmin()
    .from('automation_pending_executions')
    .update({ status })
    .eq('id', id)
}
