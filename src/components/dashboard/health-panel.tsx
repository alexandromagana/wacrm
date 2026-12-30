"use client"

import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { ArrowRight, CircleAlert, CircleCheck, CircleHelp, WifiOff } from 'lucide-react'
import type { HealthSummary } from '@/lib/dashboard/types'
import { buttonVariants } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { LoadError } from './empty-state'
import { Skeleton } from './skeleton'

/** Anything here that someone has to go and fix. */
export function hasIncidents(h: HealthSummary | null): boolean {
  if (!h) return false
  return (
    h.whatsapp === 'disconnected' || h.failedSends > 0 || h.failedRuns > 0 || h.failedBroadcasts > 0
  )
}

/**
 * Full-width alert for the one state that stops everything: with
 * WhatsApp disconnected nothing the rest of the page asks for can be
 * done, so it sits above the queue rather than inside the health list.
 */
export function WhatsAppAlert({ canFix }: { canFix: boolean }) {
  const t = useTranslations('Dashboard.health')
  return (
    <div
      role="alert"
      className="flex flex-col gap-3 rounded-xl border border-danger/40 bg-danger/10 p-4 sm:flex-row sm:items-center sm:justify-between"
    >
      <div className="flex min-w-0 items-start gap-3">
        <WifiOff className="mt-0.5 size-5 shrink-0 text-danger" aria-hidden />
        <div className="min-w-0">
          <p className="text-sm font-semibold text-foreground">{t('disconnectedTitle')}</p>
          <p className="mt-0.5 text-sm text-muted-foreground">
            {canFix ? t('disconnectedBody') : t('disconnectedBodyAskAdmin')}
          </p>
        </div>
      </div>
      {canFix && (
        <Link
          href="/settings?tab=whatsapp"
          className={cn(buttonVariants({ variant: 'outline' }), 'shrink-0 self-start sm:self-center')}
        >
          {t('openSettings')}
        </Link>
      )}
    </div>
  )
}

interface HealthPanelProps {
  data: HealthSummary | null
  loading: boolean
  failed: boolean
  onRetry: () => void
}

/**
 * Delivery and automation failures over the last 7 days. The page
 * places it right under the queue when something is broken and at the
 * foot as a quiet all-clear otherwise, so where it sits carries the
 * urgency too, not just the per-line state.
 */
export function HealthPanel({ data, loading, failed, onRetry }: HealthPanelProps) {
  const t = useTranslations('Dashboard.health')
  const incidents = hasIncidents(data)

  return (
    <section
      aria-labelledby="health-title"
      className={cn(
        'rounded-xl border bg-card px-5 py-4',
        incidents ? 'border-danger/40' : 'border-border',
      )}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 id="health-title" className="text-sm font-semibold text-foreground">
          {incidents ? t('incidentsTitle') : t('title')}
        </h2>
        <p className="text-xs text-muted-foreground">{t('period')}</p>
      </div>

      {!data ? (
        failed && !loading ? (
          <LoadError onRetry={onRetry} className="mt-3" />
        ) : (
          <div className="mt-3 flex flex-wrap gap-4" aria-hidden>
            <Skeleton className="h-4 w-36" />
            <Skeleton className="h-4 w-48" />
            <Skeleton className="h-4 w-48" />
          </div>
        )
      ) : (
        <ul className="mt-3 grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2 xl:grid-cols-4">
          <HealthLine
            state={data.whatsapp === 'connected' ? 'ok' : data.whatsapp === 'disconnected' ? 'bad' : 'unknown'}
            text={
              data.whatsapp === 'connected'
                ? t('whatsappConnected')
                : data.whatsapp === 'disconnected'
                  ? t('whatsappDisconnected')
                  : t('whatsappUnknown')
            }
          />
          <HealthLine
            state={data.failedSends > 0 ? 'bad' : 'ok'}
            text={t('failedSends', {
              failed: data.failedSends.toLocaleString(),
              total: data.outboundMessages.toLocaleString(),
            })}
            href={data.failedSends > 0 ? '/inbox' : undefined}
            action={t('reviewInbox')}
          />
          <HealthLine
            state={data.failedRuns > 0 ? 'bad' : 'ok'}
            text={t('failedRuns', {
              failed: data.failedRuns.toLocaleString(),
              total: data.totalRuns.toLocaleString(),
            })}
            href={data.failedRuns > 0 ? '/automations' : undefined}
            action={t('reviewAutomations')}
          />
          <HealthLine
            state={data.failedBroadcasts > 0 ? 'bad' : 'ok'}
            text={t('failedBroadcasts', { count: data.failedBroadcasts })}
            href={data.failedBroadcasts > 0 ? '/broadcasts' : undefined}
            action={t('reviewBroadcasts')}
          />
        </ul>
      )}
    </section>
  )
}

function HealthLine({
  state,
  text,
  href,
  action,
}: {
  state: 'ok' | 'bad' | 'unknown'
  text: string
  href?: string
  action?: string
}) {
  const Icon = state === 'ok' ? CircleCheck : state === 'bad' ? CircleAlert : CircleHelp
  return (
    <li className="flex min-w-0 items-start gap-2">
      <Icon
        aria-hidden
        className={cn(
          'mt-0.5 size-4 shrink-0',
          state === 'ok' ? 'text-success' : state === 'bad' ? 'text-danger' : 'text-muted-foreground',
        )}
      />
      <span className="min-w-0">
        <span className={cn('tabular-nums', state === 'bad' ? 'font-medium text-foreground' : 'text-muted-foreground')}>
          {text}
        </span>
        {href && action && (
          <Link
            href={href}
            className="ml-2 inline-flex items-center gap-1 rounded-sm text-xs font-medium whitespace-nowrap text-primary hover:underline focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
          >
            {action}
            <ArrowRight className="size-3" aria-hidden />
          </Link>
        )}
      </span>
    </li>
  )
}
