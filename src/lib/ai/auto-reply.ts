import { supabaseAdmin } from './admin-client'
import { loadAiConfig } from './config'
import { buildConversationContext } from './context'
import { retrieveKnowledge } from './knowledge'
import { generateReply } from './generate'
import { buildSystemPrompt, buildDateTimeNote } from './defaults'
import { buildHandoffSummary, type HandoffReason } from './handoff'
import { applyLeadStatusTag } from './lead-status'
import {
  describeDisputedReadings,
  extractReceipts,
  formatDisputedReceiptNote,
  formatHeldQuoteNote,
  formatReceiptNote,
  formatStalledQuoteNote,
  saveReceiptData,
  type QuoteHold,
  type ReceiptExtraction,
} from './receipt'
import {
  applyMeterConfirmation,
  clearMeterState,
  formatMeterGateNote,
  formatStalledMeterNote,
  isHoldStalled,
  mergeReadings,
  parkQuote,
  parseMeterState,
  releaseQuote,
  resolveMeterGate,
  saveMeterState,
  type MeterState,
} from './meters'
import { resolveQuote } from '@/lib/quotes/pricing'
import { getWhatsAppSessionInfo } from '@/lib/whatsapp/session-window'
import { sendQuoteProposal } from './quote-pdf'
import { readSentPackagePanels, sendPackageSheet } from './package-pdf'
import {
  detectPanelRequest,
  planPackageReply,
  type PackageReply,
} from './package-request'
import {
  customerTurnText,
  mentionsTypedConsumption,
  TYPED_CONSUMPTION_NOTE,
} from './typed-consumption'
import { logAiUsage } from './usage'
import { runShadow } from './shadow'
import { latestUserMessage } from './query'
import { markReceiptMediaRead } from './inbound-buffer'
import { engineSendText } from '@/lib/flows/meta-send'
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit'
import {
  sendPushToAccount,
  sendPushToUser,
  type PushEvent,
  type PushPayload,
} from '@/lib/push/send'

interface DispatchArgs {
  /** Tenancy key — drives config, contact, and whatsapp_config lookups. */
  accountId: string
  conversationId: string
  contactId: string
  /** The account's WhatsApp config owner, used for the outbound send's
   *  audit columns (mirrors how the flow runner passes it through). */
  configOwnerUserId: string
  /** WhatsApp media ids of receipt images the customer just sent (the
   *  webhook coalesces a burst into one list). Presence switches the
   *  turn into "read the CFE bill first, then reply". */
  receiptMediaIds?: string[]
  /** Decrypted Meta access token — required to download receiptMediaIds. */
  accessToken?: string
  /** When the customer sent this message, by Meta's clock. Usually a few
   *  seconds ago; days ago when Meta redelivers after an outage. */
  customerMessageAt?: string
}

/**
 * AI auto-reply for a freshly-arrived inbound message.
 *
 * Invoked from the WhatsApp webhook's `after()` block, only when no
 * deterministic flow consumed the message (flows win). Mirrors the flow
 * runner's contract: it owns its try/catch and NEVER throws — a failing
 * or slow LLM call must not affect the webhook's 200 to Meta.
 *
 * Eligibility gates (any → silent no-op):
 *   - AI off / auto-reply disabled for the account
 *   - a human agent is assigned (they own the thread)
 *   - auto-reply was disabled for this conversation (prior handoff)
 *   - the per-conversation reply cap is reached
 *   - there's nothing to reply to
 *
 * The 24h WhatsApp session window is inherently open here — we're
 * reacting to a customer message that just landed — so no separate
 * window check is needed.
 */
/**
 * Push an assistant-lifecycle event to whoever should act on it.
 *
 * Both events deliberately reuse the conversation id as the push tag,
 * so they REPLACE the plain "new message" notification already sent by
 * the webhook rather than stacking a second one. The reader ends up
 * with a single, more informative notification per thread.
 */
async function notifyAssistantEvent(
  db: ReturnType<typeof supabaseAdmin>,
  accountId: string,
  conversationId: string,
  contactId: string,
  event: PushEvent,
  title: string,
): Promise<void> {
  try {
    const [{ data: contact }, { data: conv }] = await Promise.all([
      db.from('contacts').select('name, phone').eq('id', contactId).maybeSingle(),
      db
        .from('conversations')
        .select('assigned_agent_id')
        .eq('id', conversationId)
        .maybeSingle(),
    ])

    const payload: PushPayload = {
      title,
      body: contact?.name || contact?.phone || 'Conversación de WhatsApp',
      url: `/inbox?c=${conversationId}`,
      tag: conversationId,
    }

    if (conv?.assigned_agent_id) {
      await sendPushToUser(
        db,
        accountId,
        conv.assigned_agent_id,
        event,
        payload,
      )
    } else {
      await sendPushToAccount(db, accountId, event, payload)
    }
  } catch (err) {
    console.error(`[ai auto-reply] ${event} push failed:`, err)
  }
}

/**
 * Pause the bot on a thread and route it to a human — the shared tail of
 * every handoff path (model-triggered escalation, cap exhaustion, lost
 * claim race). Writes the internal note, disables auto-reply so it's
 * sticky, assigns the configured handoff agent (never stomping an
 * existing human assignment), and fires the `handoff` push so whoever
 * picks it up gets one clear notification instead of a generic
 * "unanswered" one.
 */
async function performHandoff(
  db: ReturnType<typeof supabaseAdmin>,
  args: {
    accountId: string
    conversationId: string
    contactId: string
    handoffAgentId: string | null | undefined
    alreadyAssigned: string | null | undefined
    summary: string
  },
): Promise<void> {
  const { accountId, conversationId, contactId, handoffAgentId, alreadyAssigned, summary } = args
  const update: Record<string, unknown> = {
    ai_autoreply_disabled: true,
    ai_handoff_summary: summary,
  }
  if (handoffAgentId && !alreadyAssigned) {
    update.assigned_agent_id = handoffAgentId
  }
  await db.from('conversations').update(update).eq('id', conversationId)
  await notifyAssistantEvent(
    db,
    accountId,
    conversationId,
    contactId,
    'handoff',
    'El asistente te pasó una conversación',
  )
}

/**
 * The note a person gets for a parked quote reaching them, by what it
 * was waiting on — each one is a different job: generate the PDF, size
 * it from this bimester, or read the history with the customer.
 */
function holdHandoffReason(hold: QuoteHold['reason'] | null): HandoffReason {
  if (hold === 'missing_amount') return 'quote_missing_amount'
  if (hold === 'current_outgrows_history') return 'quote_outgrown_history'
  return 'quote_review'
}

export async function dispatchInboundToAiReply(
  args: DispatchArgs,
): Promise<void> {
  const {
    accountId,
    conversationId,
    contactId,
    configOwnerUserId,
    receiptMediaIds,
    accessToken,
    customerMessageAt,
  } = args

  // Drives the `unanswered` notification below. Only flipped on once we
  // know the assistant was actually supposed to take this message —
  // an account that doesn't use AI, or a thread a human already owns,
  // isn't "unanswered", it's just not the assistant's job.
  let assistantWasExpectedToReply = false
  let assistantHandled = false
  // Armed while this turn holds a bill it has read and not yet answered.
  // The media is stamped as read by then, so no later turn opens it
  // again: if anything below throws, a person is the only way that
  // customer gets their quote.
  let rescueReadBill: (() => Promise<void>) | null = null
  const db = supabaseAdmin()

  try {

    const config = await loadAiConfig(db, accountId)
    if (!config || !config.autoReplyEnabled) return

    // Deterministic, user-configured responders win over the LLM — the
    // caller already excludes messages a Flow consumed. Message-level
    // automations (`new_message_received` / `keyword_match`) are
    // dispatched independently for this same inbound and may send their
    // own reply, so if the account has one that actually SENDS we stand
    // down to avoid double-texting the customer. Bookkeeping-only
    // automations (remove_tag, update_contact_field, …) coexist with
    // the bot — a "clear the follow-up tag when the customer replies"
    // rule must not silence auto-reply account-wide. (Relationship
    // triggers like `first_inbound_message` don't count either way —
    // they're not per-message auto-responders.)
    const { data: autoResponders } = await db
      .from('automations')
      .select('id')
      .eq('account_id', accountId)
      .eq('is_active', true)
      .in('trigger_type', ['new_message_received', 'keyword_match'])
    if (autoResponders && autoResponders.length > 0) {
      const { data: sendSteps } = await db
        .from('automation_steps')
        .select('id')
        .in(
          'automation_id',
          autoResponders.map((a) => a.id),
        )
        .in('step_type', [
          'send_message',
          'send_buttons',
          'send_list',
          'send_template',
        ])
        .limit(1)
      if (sendSteps && sendSteps.length > 0) return
    }

    const { data: conv, error: convErr } = await db
      .from('conversations')
      .select(
        'assigned_agent_id, ai_autoreply_disabled, ai_reply_count, ai_meter_state',
      )
      .eq('id', conversationId)
      .maybeSingle()
    if (convErr || !conv) return
    if (conv.assigned_agent_id) return // a human owns this thread

    // Past this point the assistant was expected to answer, so its
    // silence — a paused bot, an exhausted cap, a provider outage —
    // means a customer is waiting with nobody watching.
    assistantWasExpectedToReply = true

    if (conv.ai_autoreply_disabled) return // handed off / turned off here

    // Past 24 hours WhatsApp refuses free text, so a reply written now
    // would cost a model call and never arrive. Returning here leaves the
    // message to the `unanswered` push: a person can still send a
    // template.
    if (
      customerMessageAt &&
      getWhatsAppSessionInfo(customerMessageAt).windowExpired
    ) {
      console.warn(
        `[ai auto-reply] message on ${conversationId} arrived past the 24h window — leaving it to a person.`,
      )
      return
    }

    // Whether this turn carries a bill no turn has opened yet. Read
    // before the cap check, because an unread bill changes what that
    // check is allowed to do.
    const hasReceipt = Boolean(
      receiptMediaIds && receiptMediaIds.length > 0 && accessToken,
    )

    // Cheap early-out; the authoritative cap check is the atomic claim
    // below (this read can race a concurrent inbound). The bot has run
    // out of replies for this thread — hand it off rather than leaving
    // the customer's message sitting unflagged.
    //
    // A turn carrying an unread bill is the exception, and the reason is
    // that the bill IS the conversation: returning here handed a person
    // the one customer who had already done exactly what the bot asked,
    // with no quote and nothing saying why. That turn now runs, prices
    // the proposal, and hands off after the send rather than instead of
    // it. If the bill turns out unreadable there is no quote to protect
    // — the claim below fails as it always did and the thread reaches a
    // person one vision call later.
    if (
      conv.ai_reply_count >= config.autoReplyMaxPerConversation &&
      !hasReceipt
    ) {
      const messages = await buildConversationContext(db, conversationId)
      await performHandoff(db, {
        accountId,
        conversationId,
        contactId,
        handoffAgentId: config.handoffAgentId,
        alreadyAssigned: conv.assigned_agent_id,
        summary: buildHandoffSummary({
          messages,
          replyCount: conv.ai_reply_count ?? 0,
          reason: 'cap_reached',
        }),
      })
      assistantHandled = true
      return
    }

    const messages = await buildConversationContext(db, conversationId)
    // The customer's own last words, read before the system notes below
    // join `messages` as user turns. The meter gate consults this to
    // recognise a spoken confirmation, and it can only do that against
    // something the customer actually typed.
    const last = messages[messages.length - 1]
    const inboundText = last?.role === 'user' ? last.content : ''
    // The whole of the customer's turn, for the same reason: a burst
    // arrives as several rows, and a consumption typed out in chat is
    // rarely in the last one.
    const customerTurn = customerTurnText(messages)
    // Image-only turns have no text rows yet — the receipt note below
    // becomes the turn. Without either, there's nothing to reply to.
    if (messages.length === 0 && !hasReceipt) return

    // What the knowledge base gets searched with, also read before any
    // system note joins `messages`. Every turn pushes at least the clock
    // note, so by retrieval time the latest user turn is always a note —
    // and retrieval searched with the date and time instead of the
    // customer's question.
    const knowledgeQuery = latestUserMessage(messages)

    // Account-wide throttle on the shared BYO key. The per-conversation
    // cap bounds one thread; this bounds a burst across many threads (a
    // marketing blast landing 200 replies at once) so we never run the
    // owner's key past the provider's rate limit. Over the limit → skip
    // the auto-reply; the inbound still sits in the inbox for a human.
    const acctLimit = checkRateLimit(
      `ai-autoreply:${accountId}`,
      RATE_LIMITS.aiAutoReplyAccount,
    )
    if (!acctLimit.success) {
      console.warn(
        `[ai auto-reply] account ${accountId} hit the per-account rate limit — skipping this inbound.`,
      )
      return
    }

    // Give the model a clock. As a user-role turn — never in the system
    // prompt, which must stay byte-identical for provider caching.
    // Without it the model can't resolve "mañana"/"el lunes" or tell a
    // date already passed. It's a calendar, not an open/closed flag —
    // the assistant answers 24/7.
    messages.push({ role: 'user', content: buildDateTimeNote() })

    // CFE receipt images: run the dedicated vision extraction, persist
    // the average as a contact custom field, and hand the reading to
    // the chat model as a system-note user turn. Failures degrade to
    // "no reading" — the prompt tells the model to re-ask. Its own
    // rate limit bounds vision spend against photo spam.

    // Kept in scope past the send: the proposal PDF is built from this
    // same reading, once the customer-facing reply is safely out. Null
    // whenever the meter gate is still open — a property split across
    // meters is only quotable once every bill is in.
    let receiptExtraction: ReceiptExtraction | null = null
    // A batch that has run out of patience (asked twice, still no
    // usable count) goes to a person instead of asking a third time.
    let meterHandoff = false

    // A proposal priced on an earlier turn and parked on a question,
    // put back in front of the model because this is the turn the
    // answer should arrive on. Distinct from `receiptExtraction`: the
    // reading is in context, but the document stays held until the
    // model says the customer actually cleared it.
    let held: { reading: ReceiptExtraction; hold: QuoteHold } | null = null
    // That question, asked twice and still unanswered. Same bound as
    // the meter gate, and the same conclusion.
    let holdHandoff = false
    // What the hold going to a person was waiting on — stalled, or
    // answered with "that isn't how we live". An amount that never read
    // hands them a different job (generate the PDF) from a household that
    // just moved in (size it from this bimester) or a history nobody
    // explained.
    let stalledHold: QuoteHold['reason'] | null = null
    // A bill this turn whose reads did not all agree on the quote (see
    // `readReceiptConsensus`): what each read said, for the person it
    // goes to. Set, nothing from this turn is quoted — not that bill,
    // and not a batch it was meant to complete.
    let disputedReading: string | null = null

    // The conversation's open batch of meters, if any. An ordinary
    // single-receipt customer parses to an empty batch and never writes
    // the column back.
    let meterState: MeterState = parseMeterState(conv.ai_meter_state)

    if (hasReceipt) {
      const receiptLimit = checkRateLimit(`ai-receipt:${conversationId}`, {
        limit: 4,
        windowMs: 15 * 60_000,
      })
      if (receiptLimit.success) {
        const { readings, disputed } = await extractReceipts({
          config,
          accessToken: accessToken!,
          mediaIds: receiptMediaIds!,
          // Every read leaves its raw response behind, tied to this
          // thread. A quote nobody can explain later is the reason.
          audit: { accountId, conversationId, contactId },
          // Bills read on an earlier turn are already in the batch;
          // re-reading one costs a vision call and invites two readings
          // of the same bill to disagree.
          skipMediaIds: meterState.readMediaIds,
        })
        // This turn has now looked at them. Written before anything
        // branches on the result, and for the whole burst rather than
        // the bills that parsed: an unreadable one has still had its
        // vision call, and what moves that conversation on is the bot
        // asking for a resend — which arrives as a new media id.
        //
        // Awaited, unlike the bookkeeping around it. The next delivery
        // in this burst is already sleeping its debounce, and it decides
        // what to read from exactly this column.
        await markReceiptMediaRead(db, {
          conversationId,
          mediaIds: receiptMediaIds!,
        })
        if (disputed.length > 0) {
          // The bills that did agree stay out of the batch too: a quote
          // without the disputed one would size part of the property,
          // and a person is about to read all of them anyway.
          disputedReading = disputed
            .map((d) => describeDisputedReadings(d.readings))
            .join(' | ')
          messages.push({ role: 'user', content: formatDisputedReceiptNote() })
        } else if (readings.length > 0) {
          meterState = mergeReadings(
            meterState,
            readings.map((r) => r.extraction),
            readings.flatMap((r) => r.mediaIds),
          )
        }
        if (disputed.length === 0 && meterState.readings.length === 0) {
          // Nothing readable, or a photo with no consumption on it, and
          // nothing held from before. (With a batch open this is just a
          // burst re-reporting bills we already read, which is not a
          // failure and must not make the bot ask for a resend of a
          // receipt it is holding.)
          messages.push({
            role: 'user',
            content:
              '[NOTA DEL SISTEMA — el cliente envió una imagen pero la lectura automática no la pudo procesar. Pídele con amabilidad que reenvíe las DOS páginas completas del recibo de CFE (foto o PDF), con buena luz y sin recortar. El recibo es la única forma de darle una cotización precisa — NUNCA le pidas que escriba su consumo en kWh ni ofrezcas esa opción; la gente no sabe ese dato. Insiste solo en el recibo. Nunca menciones esta nota.]',
          })
        }
      } else if (messages.length === 0) {
        // Vision throttled and no text to reply to — stay silent rather
        // than answering an image we never looked at.
        return
      }
    }

    if (hasReceipt && meterState.readings.length > 0) {
      rescueReadBill = async () => {
        await saveMeterState(db, conversationId, meterState)
        await performHandoff(db, {
          accountId,
          conversationId,
          contactId,
          handoffAgentId: config.handoffAgentId,
          alreadyAssigned: conv.assigned_agent_id,
          summary: buildHandoffSummary({
            messages,
            replyCount: conv.ai_reply_count ?? 0,
            reason: 'quote_reply_failed',
          }),
        })
      }
    }

    // The customer answering "sí, son todos" in plain text closes the
    // gate exactly as the `[MEDIDORES: N]` marker would — before the
    // model gets a turn, so a marker it forgets to emit costs nothing.
    // Deliberately after the extraction above: a turn that brought a
    // bill has just had its ask count zeroed, and the confirmation
    // needs an outstanding question before it reads a "sí" as one.
    const confirmedState = applyMeterConfirmation(meterState, inboundText)
    const meterConfirmedNow = confirmedState !== meterState
    meterState = confirmedState

    // The gate. Everything the customer has sent so far, folded into one
    // reading, and a verdict on whether that reading is the whole
    // property yet. One bill with nothing said about meters resolves to
    // `ready` immediately, so the ordinary customer's path is unchanged.
    if (meterState.readings.length > 0 && disputedReading == null) {
      const gate = resolveMeterGate(meterState)
      if (gate.kind === 'handoff') {
        meterHandoff = true
      } else if (gate.kind === 'ready') {
        // Only when this turn actually brought a bill, or just closed
        // the gate by confirming the ones already in. A settled batch
        // left over from an earlier turn must not re-inject its reading
        // into every "gracias" that follows and re-offer a quote nobody
        // asked for again. The one exception — a batch whose proposal
        // is parked on a question — is the branch below, and it is an
        // exception precisely because the customer WAS asked something.
        if (hasReceipt || meterConfirmedNow) {
          receiptExtraction = gate.reading
          void saveReceiptData(db, {
            accountId,
            userId: configOwnerUserId,
            contactId,
            extraction: gate.reading,
          })
          messages.push({
            role: 'user',
            content: formatReceiptNote(gate.reading, { count: gate.count }),
          })
        } else if (meterState.hold) {
          // No new bill, but a priced proposal is parked on a question
          // the bot asked — so THIS is the turn the answer arrives on,
          // and the exception the rule above is written around.
          //
          // The reading has to come back with it. It lived for exactly
          // one turn (a note pushed into `messages`, never persisted),
          // so by the time the customer explained themselves the model
          // had no numbers left and answered with a quote it made up —
          // a panel count, a saving, and no document behind any of it.
          const note = isHoldStalled(meterState.hold)
            ? null
            : formatHeldQuoteNote(gate.reading, meterState.hold)
          if (note) {
            held = { reading: gate.reading, hold: meterState.hold }
            messages.push({ role: 'user', content: note })
          } else {
            // Asked twice with no usable answer, or a reading that
            // stopped pricing between turns. Either way there is
            // nothing left for the bot to release, and a customer with
            // a quote nobody sent is exactly who a person should call.
            stalledHold = meterState.hold.reason
            meterState = releaseQuote(meterState)
            holdHandoff = true
            messages.push({
              role: 'user',
              content: formatStalledQuoteNote(stalledHold),
            })
          }
        }
      } else {
        // Gate open: the reading is real but partial. The note forbids
        // quoting, and `receiptExtraction` stays null so no PDF goes
        // out — the two have to agree or the customer gets a document
        // contradicting the message above it.
        void saveReceiptData(db, {
          accountId,
          userId: configOwnerUserId,
          contactId,
          extraction: gate.reading,
        })
        const note = hasReceipt
          ? formatReceiptNote(gate.reading, {
              count: gate.count,
              pending:
                gate.kind === 'awaiting_more'
                  ? { kind: 'awaiting_more', expected: gate.expected }
                  : { kind: 'awaiting_confirmation' },
            })
          : // No new bill this turn: this is the customer answering the
            // question, and the note's job is to carry the marker
            // instruction so their answer can actually land.
            formatMeterGateNote(meterState)
        if (note) messages.push({ role: 'user', content: note })
        meterState = { ...meterState, askedCount: meterState.askedCount + 1 }
      }
    }

    // The batch asked its questions and never got a usable answer, so a
    // person takes the quote from here. The thread is NOT abandoned mid-
    // sentence to do it: an open batch outlives the topic that created
    // it, and the message that trips this is usually about something
    // else — financing, timelines — which returning here would answer
    // with silence. Reply first, hand off after the send below.
    // `receiptExtraction` stays null either way, so no partial property
    // is ever priced.
    if (meterHandoff) {
      await saveMeterState(db, conversationId, meterState)
      messages.push({
        role: 'user',
        content: formatStalledMeterNote(meterState.readings.length),
      })
    }

    // A consumption typed out instead of a bill. The account's prompt
    // once treated it as a reading, and the bot answered with a panel
    // count and no document behind it — the proposal needs the tariff,
    // the history and the pesos, and only the bill carries those. Only
    // on a thread with no bill in hand: a turn that brought one, or a
    // batch still open, already has its own note and the real numbers.
    const typedConsumption =
      !hasReceipt &&
      meterState.readings.length === 0 &&
      mentionsTypedConsumption(customerTurn)

    // A number of panels asked for instead of a bill ("cotízame 12
    // paneles"): the package sheet, if the model agrees it is a request
    // for a quote — `package-request.ts` explains the two keys. Not on a
    // turn with a bill in play: one that brought a bill, or a batch still
    // being read or held, is about that bill. And not on a turn that
    // typed a consumption: "gasto 1674 kWh, ¿serían 12 paneles?" is
    // someone sizing a system, and the bill is what sizes it.
    const requestedPanels =
      hasReceipt || meterState.readings.length > 0 || typedConsumption
        ? null
        : detectPanelRequest(customerTurn)
    let packageReply: PackageReply | null = null
    if (requestedPanels != null) {
      packageReply = planPackageReply(requestedPanels, {
        sentPackagePanels: await readSentPackagePanels(db, {
          accountId,
          contactId,
        }),
      })
      messages.push({ role: 'user', content: packageReply.note })
    }

    if (typedConsumption) {
      messages.push({ role: 'user', content: TYPED_CONSUMPTION_NOTE })
    }

    // Ground the reply in the account's knowledge base (best-effort).
    const knowledge = await retrieveKnowledge(
      db,
      accountId,
      config,
      knowledgeQuery,
    )

    const systemPrompt = buildSystemPrompt({
      userPrompt: config.systemPrompt,
      mode: 'auto_reply',
      knowledge,
    })

    const generationStartedAt = Date.now()
    const generation = await generateReply({
      config,
      systemPrompt,
      messages,
    })
    const generationMs = Date.now() - generationStartedAt
    const {
      text,
      handoff,
      leadStatus,
      metersExpected,
      holdQuote,
      holdReason,
      consumptionVerdict,
      packagePanels,
      usage,
    } = generation

    // The customer just told us how many meters the property has. That
    // answer can complete the batch on this very turn — the bot's reply
    // above says "con esos dos te preparo la propuesta", and the
    // proposal follows it seconds later rather than waiting for a
    // message the customer has no reason to send.
    if (
      metersExpected != null &&
      meterState.readings.length > 0 &&
      disputedReading == null
    ) {
      meterState = { ...meterState, expected: metersExpected }
      const settled = resolveMeterGate(meterState)
      if (settled.kind === 'ready') {
        receiptExtraction = settled.reading
        void saveReceiptData(db, {
          accountId,
          userId: configOwnerUserId,
          contactId,
          extraction: settled.reading,
        })
      }
    }

    // ------------------------------------------------------------
    // Whether the proposal PDF goes out on this turn.
    //
    // Two things decide it, and before this they never spoke to each
    // other: the pricing verdict in code, and the model writing the
    // message. Code could silence the model (a `needs_review` note
    // forbids quoting) but the model could not silence the code — so a
    // turn it spent asking a question still shipped the document
    // underneath the question. Both directions run here now.
    // ------------------------------------------------------------

    /** Lets a `needs_review` document out, once the customer explained it. */
    let reviewCleared = false

    if (held) {
      // A bill whose own bimester outgrew its history is never released,
      // whatever the model reads into the answer. "Así será" is a yes to
      // the current level — the one the average cannot reach — and it is
      // exactly the yes that once sent a 2,383 kWh household a 4-panel
      // proposal. The note already asks for the atypical marker; this is
      // the same rule where a forgotten or misread marker cannot move it.
      const neverReleases = held.hold.reason === 'current_outgrows_history'
      if (consumptionVerdict === 'normal' && !neverReleases) {
        // The customer says that window is how they actually live. The
        // numbers were never in doubt — only whether they described
        // this household — so the proposal goes out exactly as priced.
        receiptExtraction = held.reading
        reviewCleared = true
        meterState = releaseQuote(meterState)
      } else if (consumptionVerdict != null) {
        // It does not represent them: an empty house, a remodel, a
        // bimester read wrong, a household that just moved in. Nothing
        // here can size a system, and guessing at one is the mistake the
        // hold exists to prevent.
        stalledHold = held.hold.reason
        meterState = releaseQuote(meterState)
        holdHandoff = true
      } else {
        // No verdict — the answer was vague, or the marker went
        // missing. Ask once more; `isHoldStalled` ends it after that.
        meterState = parkQuote(meterState, held.hold)
      }
    }

    if (receiptExtraction && holdQuote) {
      // The model wants to ask something first. This is its only say
      // over a send that is otherwise decided entirely in code, and the
      // whole reason the marker exists.
      console.log(
        `[ai auto-reply] proposal held by the model on ${conversationId}${holdReason ? `: ${holdReason}` : ''}`,
      )
      meterState = parkQuote(meterState, {
        reason: 'model',
        detail: holdReason,
      })
      receiptExtraction = null
    }

    // The package sheet's second key: the model says the customer asked
    // for a quote of exactly the package code resolved. A marker for
    // anything else — no request this turn, a text-only turn, another
    // count — is the model guessing, and is dropped.
    const packageTier =
      packageReply?.mode === 'sheet' &&
      packagePanels === packageReply.tier.panels
        ? packageReply.tier
        : null
    if (packagePanels != null && !packageTier) {
      console.log(
        `[ai auto-reply] package marker [PAQUETE: ${packagePanels}] ignored on ${conversationId} (${packageReply?.mode ?? 'no panel request'})`,
      )
    }

    // Persist the batch before the send: if the proposal or the reply
    // fails, the bills already read must survive so the next turn
    // continues the conversation instead of restarting it.
    if (meterState.readings.length > 0) {
      await saveMeterState(db, conversationId, meterState)
    }

    // Persist the model's lead qualification (the [ESTATUS]/[STATUS]
    // marker) as a contact tag. Fire-and-forget like usage logging —
    // it swallows its own errors and must not delay the send. Applies
    // on handoffs too: a lead that escalated is still qualified.
    if (leadStatus) {
      void applyLeadStatusTag(db, {
        accountId,
        userId: configOwnerUserId,
        contactId,
        status: leadStatus,
      })
    }

    // NOTE: the "Quote sent" tag is deliberately NOT applied here. The
    // [COTIZACION_ENVIADA] marker only means the bot said a price out
    // loud, which it does repeatedly across a conversation — tagging on
    // it re-applied the tag seconds after the "clear tag on reply"
    // automation removed it, so the 48h follow-up never had a stable
    // starting point. The tag now belongs to `sendQuoteProposal`, which
    // fires it once the PDF is genuinely delivered. `generateReply`
    // still strips the marker from the customer-facing text.

    // Record token spend on the account's BYO key. Fire-and-forget so it
    // never adds latency to the customer-facing send: `logAiUsage`
    // swallows its own errors, so the floating promise can't reject.
    // Logged regardless of handoff — the provider call happened either
    // way.
    void logAiUsage(db, {
      accountId,
      conversationId,
      mode: 'auto_reply',
      provider: config.provider,
      model: config.model,
      usage,
    })

    // Candidate models answer this same turn — same prompt, same notes —
    // for `ai_shadow_runs` only. Never sent, never touches the
    // conversation, never rejects; a no-op unless AI_SHADOW_ARMS is set.
    void runShadow(db, {
      accountId,
      conversationId,
      config,
      systemPrompt,
      messages,
      baseline: generation,
      baselineLatencyMs: generationMs,
    })

    // The batch closed on this very turn — the customer's "sí, son esos"
    // completed the property and the proposal is already computed. That
    // outranks a handoff: escalating here would throw away a quote the
    // customer is waiting for and has fully earned. The handoff still
    // happens, after the send, so an explicit request for a person is
    // honoured rather than swallowed.
    const quoteReady = receiptExtraction != null

    if ((handoff || !text) && !quoteReady) {
      // The model can't (or shouldn't) answer — stop auto-replying on
      // this thread and hand it to a human. We (a) pause the bot here
      // (sticky until re-enabled), (b) route the conversation to the
      // configured handoff agent — null leaves it in the shared queue —
      // and (c) leave a short internal note so whoever picks it up has
      // context. Assigning fires the `on_conversation_assigned` trigger,
      // which notifies the agent.
      await performHandoff(db, {
        accountId,
        conversationId,
        contactId,
        handoffAgentId: config.handoffAgentId,
        alreadyAssigned: conv.assigned_agent_id,
        summary: buildHandoffSummary({
          messages,
          replyCount: conv.ai_reply_count ?? 0,
          // A parked quote the model also escalated — the account's own
          // "consumo no representativo" template ends in [[HANDOFF]] —
          // keeps the note that says what the person has to do.
          reason:
            disputedReading != null
              ? 'quote_disputed_reading'
              : meterHandoff
                ? 'meter_gate'
                : holdHandoff
                  ? holdHandoffReason(stalledHold)
                  : handoff
                    ? 'model_requested'
                    : 'no_reply',
          detail: disputedReading,
        }),
      })
      // If the model wrote a farewell alongside the sentinel ("a teammate
      // will continue this conversation"), send it so the customer isn't
      // left hanging in silence until a human picks the thread up. The
      // bot is already paused above, so this send doesn't consume a
      // reply slot — the per-conversation cap guards ongoing back-and-
      // forth, not the one-off goodbye.
      if (handoff && text) {
        await engineSendText({
          accountId,
          userId: configOwnerUserId,
          conversationId,
          contactId,
          text,
          aiGenerated: true,
        })
      }

      // performHandoff already sent the 'handoff' push, so don't also
      // report this thread as unanswered — that would be two pushes for
      // one event.
      assistantHandled = true
      return
    }

    // Atomically claim a reply slot: the cap check + increment happen in
    // one UPDATE, so concurrent inbounds can never overshoot the cap. If
    // another inbound just took the last slot, `claimed` is false and we
    // skip the send. (We consume a slot slightly before the send lands —
    // fail-safe: under-reply rather than over-reply.)
    const { data: claimed, error: claimErr } = await db.rpc(
      'claim_ai_reply_slot',
      {
        conversation_id: conversationId,
        max_replies: config.autoReplyMaxPerConversation,
      },
    )
    if (claimErr) {
      // A real error here (vs. losing the cap race) is almost always a
      // deploy issue — e.g. `claim_ai_reply_slot` not EXECUTE-able by the
      // service role, or the migration not applied. Log it loudly: a
      // silent return makes "auto-reply never fires" undiagnosable.
      console.error('[ai auto-reply] claim_ai_reply_slot failed:', claimErr)
      return
    }
    // A priced proposal outranks the cap the same way it outranks the
    // handoff above. A turn that got here with a quote in hand ran only
    // because the customer's bill arrived after the last slot was spent,
    // so there was never a slot for it to claim — and discarding the
    // document here would repeat the failure the early-out was changed
    // to avoid. It sends outside the cap, like the farewell send above,
    // and the thread is handed over immediately after.
    const capExempt = claimed !== true
    if (capExempt && !quoteReady) {
      // Lost the per-conversation cap race — a concurrent inbound claimed
      // the last slot first. The reply we generated is discarded unsent,
      // and the thread is now at the same "cap exhausted" state as the
      // early-out above, so it gets the same handoff treatment.
      await performHandoff(db, {
        accountId,
        conversationId,
        contactId,
        handoffAgentId: config.handoffAgentId,
        alreadyAssigned: conv.assigned_agent_id,
        summary: buildHandoffSummary({
          messages,
          replyCount: conv.ai_reply_count ?? 0,
          reason: 'cap_reached',
        }),
      })
      assistantHandled = true
      return
    }

    // Only reachable with a quote ready: every other empty-text turn was
    // caught by the handoff branch above. The proposal PDF ships without
    // a caption — it counts on the message before it to state the
    // numbers — so a turn where the model emitted only the marker still
    // needs a line, or the customer gets a bare document.
    const outgoingText =
      text || 'Perfecto, con esa información ya puedo prepararte tu propuesta 🙌'

    await engineSendText({
      accountId,
      userId: configOwnerUserId,
      conversationId,
      contactId,
      text: outgoingText,
      aiGenerated: true,
    })
    assistantHandled = true
    rescueReadBill = null

    // Past the last package there is no document to send and no price to
    // give. The note told the customer a person prepares that one, so one
    // has to be told.
    const aboveTable =
      receiptExtraction != null &&
      resolveQuote(
        receiptExtraction.promedio_bimestral_kwh,
        receiptExtraction.cantidad_periodos_usados,
      ).kind === 'above_table'
    // A document that was promised in the reply above and never left.
    let sendFailed = false

    // The branded proposal, after the reply rather than before it: the
    // text states the numbers and gives the document context, and if
    // the PDF fails the customer has still been answered. A handoff
    // requested on this same turn is deferred until after the send
    // below, so the document the customer earned still reaches them.
    //
    // `sendQuoteProposal` never throws and decides for itself whether
    // this reading deserves a document (quotable, has a peso amount,
    // and is not the same tier already delivered).
    if (receiptExtraction) {
      const outcome = await sendQuoteProposal(db, {
        accountId,
        userId: configOwnerUserId,
        conversationId,
        contactId,
        extraction: receiptExtraction,
        reviewCleared,
      })
      if (outcome.kind === 'sent') {
        console.log(
          `[ai auto-reply] proposal ${outcome.folio} sent (${outcome.panels} panels) on ${conversationId}`,
        )
        // The batch has done its job. Clearing it means the customer's
        // next receipt starts a fresh project instead of being summed
        // onto a property that was already quoted — a second house, a
        // neighbour's bill, or the same one a month later.
        await clearMeterState(db, conversationId)
      } else if (outcome.kind === 'skipped') {
        console.log(
          `[ai auto-reply] proposal skipped (${outcome.reason}) on ${conversationId}`,
        )
        // A document held for review is a promise to come back to it.
        // Park it against the batch so the customer's answer — which
        // lands on a turn carrying no receipt at all — has something to
        // release. Without this the hold was terminal: the bot asked,
        // the customer explained, and the proposal it had already
        // priced was never mentioned again.
        if (outcome.reason === 'needs_review' && outcome.review) {
          meterState = parkQuote(meterState, { reason: outcome.review })
          await saveMeterState(db, conversationId, meterState)
        } else if (outcome.reason === 'missing_amount') {
          // The same promise, for a photo whose amount never read. The
          // reply above already asked for a clearer one. Parked, the
          // customer's next message — "¿y el PDF?" — lands on a note
          // that knows why the document is late, instead of on a model
          // with nothing in context that answered "te lo comparto" and
          // attached nothing; and the ask bound hands it to a person
          // if the photo never comes.
          meterState = parkQuote(meterState, { reason: 'missing_amount' })
          await saveMeterState(db, conversationId, meterState)
        }
      } else {
        sendFailed = true
      }
    }

    // The package sheet, after the reply that states its price. Never on
    // a turn that carried a full proposal: that one is built on the
    // customer's own bill, and two documents would disagree.
    if (packageTier && !receiptExtraction) {
      const outcome = await sendPackageSheet(db, {
        accountId,
        userId: configOwnerUserId,
        conversationId,
        contactId,
        tier: packageTier,
      })
      if (outcome.kind === 'sent') {
        console.log(
          `[ai auto-reply] package sheet ${outcome.folio} sent (${outcome.panels} panels) on ${conversationId}`,
        )
      } else {
        sendFailed = true
      }
    }

    // Handoffs deferred until the customer had their answer: the one the
    // model asked for on the same turn the quote landed, and the stalled
    // meter batch that needs a person to finish the quote. Both are real
    // reasons to fetch a human — neither is a reason to leave the last
    // message unanswered, which is why they run here and not earlier.
    //
    // A stalled batch that resolved on this turn is not stalled any more:
    // now that the model gets a turn, the customer can finally state the
    // count here, and `quoteReady` means they did. The quote went out —
    // there is nothing left for a person to chase.
    const meterStillStalled = meterHandoff && !quoteReady

    // `capExempt` joins them for the same reason: the bot is out of
    // replies and a person has to take it from here, but not before the
    // proposal it just priced reaches the customer.
    // A disputed bill joins them: the customer has been told a person is
    // reading it, so one has to be.
    if (
      handoff ||
      meterStillStalled ||
      holdHandoff ||
      capExempt ||
      sendFailed ||
      aboveTable ||
      disputedReading != null
    ) {
      await performHandoff(db, {
        accountId,
        conversationId,
        contactId,
        handoffAgentId: config.handoffAgentId,
        alreadyAssigned: conv.assigned_agent_id,
        summary: buildHandoffSummary({
          messages,
          replyCount: conv.ai_reply_count ?? 0,
          reason:
            disputedReading != null
              ? 'quote_disputed_reading'
              : sendFailed
                ? 'quote_send_failed'
                : aboveTable
                  ? 'quote_above_table'
                  : meterStillStalled
                    ? 'meter_gate'
                    : holdHandoff
                      ? holdHandoffReason(stalledHold)
                      : handoff
                        ? 'model_requested'
                        : 'cap_reached',
          detail: disputedReading,
        }),
      })
    }
  } catch (err) {
    console.error('[ai auto-reply] dispatch failed:', err)
    if (rescueReadBill) {
      try {
        await rescueReadBill()
        assistantHandled = true
      } catch (rescueErr) {
        console.error('[ai auto-reply] bill rescue failed:', rescueErr)
      }
    }
  } finally {
    // `finally` rather than a call per exit: this function has a dozen
    // early returns (cap reached, rate limited, provider error) and
    // every one of them leaves the customer waiting.
    if (assistantWasExpectedToReply && !assistantHandled) {
      await notifyAssistantEvent(
        db,
        accountId,
        conversationId,
        contactId,
        'unanswered',
        'Nadie ha respondido este mensaje',
      )
    }
  }
}
