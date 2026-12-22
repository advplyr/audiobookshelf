'use client'

import Btn from '@/components/ui/Btn'
import Dropdown from '@/components/ui/Dropdown'
import TextInput from '@/components/ui/TextInput'
import TextareaInput from '@/components/ui/TextareaInput'
import ToggleSwitch from '@/components/ui/ToggleSwitch'
import { useTypeSafeTranslations } from '@/hooks/useTypeSafeTranslations'
import { useEffect, useMemo, useState, useTransition } from 'react'
import {
  completeAudibleLogin,
  disconnectAudible,
  getAudibleStatus,
  startAudibleLogin,
  syncAudibleNow,
  updateAudibleSettings,
  type AudibleStatus
} from './audibleActions'

const SWEEP_PRESETS = [0, 1440, 720, 360, 60, 30, 15]

const emptyStatus = (): AudibleStatus => ({
  connected: false,
  enabled: false,
  intervalMinutes: 0,
  pullTimeoutSeconds: 3,
  lastSyncAt: null,
  lastResult: null,
  marketplaces: []
})

export default function AudibleSyncCard() {
  const t = useTypeSafeTranslations()
  const [status, setStatus] = useState<AudibleStatus>(emptyStatus)
  const [marketplace, setMarketplace] = useState('us')
  const [redirectUrl, setRedirectUrl] = useState('')
  const [enabled, setEnabled] = useState(false)
  const [pullTimeout, setPullTimeout] = useState('3')
  const [intervalChoice, setIntervalChoice] = useState('0')
  const [customMinutes, setCustomMinutes] = useState('60')
  const [message, setMessage] = useState('')
  const [messageError, setMessageError] = useState(false)
  const [isPending, startTransition] = useTransition()

  const sweepItems = useMemo(
    () => [
      { value: '0', text: t('LabelAudibleSweepOff') },
      { value: '1440', text: t('LabelAudibleSweepDaily') },
      { value: '720', text: t('LabelAudibleSweep12Hours') },
      { value: '360', text: t('LabelAudibleSweep6Hours') },
      { value: '60', text: t('LabelAudibleSweepHourly') },
      { value: '30', text: t('LabelAudibleSweep30Minutes') },
      { value: '15', text: t('LabelAudibleSweep15Minutes') },
      { value: 'custom', text: t('LabelAudibleSweepCustom') }
    ],
    [t]
  )

  const marketplaceItems = useMemo(
    () =>
      status.marketplaces.map((market) => ({
        value: market.code,
        text: `${market.code.toUpperCase()} · amazon.${market.domain}`
      })),
    [status.marketplaces]
  )

  function applyStatus(next: AudibleStatus) {
    setStatus(next)
    if (next.marketplace) setMarketplace(next.marketplace)
    else if (next.marketplaces[0]) setMarketplace(next.marketplaces[0].code)
    setEnabled(next.enabled)
    setPullTimeout(String(next.pullTimeoutSeconds || 3))
    if (SWEEP_PRESETS.includes(next.intervalMinutes)) {
      setIntervalChoice(String(next.intervalMinutes))
    } else {
      setIntervalChoice('custom')
      setCustomMinutes(String(next.intervalMinutes || 60))
    }
  }

  function show(text: string, isError = false) {
    setMessage(text)
    setMessageError(isError)
  }

  useEffect(() => {
    let cancelled = false
    getAudibleStatus().then((result) => {
      if (cancelled) return
      if (result.ok) applyStatus(result.data)
      else show(result.error || t('ToastAudibleSyncFailed'), true)
    })
    return () => {
      cancelled = true
    }
    // Load once when the account page opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function intervalMinutes() {
    if (intervalChoice === 'custom') return Number(customMinutes)
    return Number(intervalChoice)
  }

  function onStartLogin() {
    startTransition(async () => {
      const result = await startAudibleLogin(marketplace)
      if (!result.ok) {
        show(result.error || t('ToastAudibleSyncFailed'), true)
        return
      }
      window.open(result.data.loginUrl, '_blank', 'noopener,noreferrer')
      show(t('MessageAudibleLoginOpened'))
    })
  }

  function onFinish() {
    startTransition(async () => {
      const result = await completeAudibleLogin(redirectUrl)
      if (!result.ok) {
        show(result.error || t('ToastAudibleSyncFailed'), true)
        return
      }
      applyStatus(result.data)
      setRedirectUrl('')
      show(t('ToastAudibleConnected'))
    })
  }

  function onSave() {
    startTransition(async () => {
      const result = await updateAudibleSettings({
        enabled,
        intervalMinutes: intervalMinutes(),
        pullTimeoutSeconds: Number(pullTimeout)
      })
      if (!result.ok) {
        show(result.error || t('ToastAudibleSyncFailed'), true)
        return
      }
      applyStatus(result.data)
      show(t('ToastAudibleSettingsSaved'))
    })
  }

  function onSync() {
    startTransition(async () => {
      const result = await syncAudibleNow()
      if (!result.ok) {
        show(result.error || t('ToastAudibleSyncFailed'), true)
        return
      }
      const refreshed = await getAudibleStatus()
      if (refreshed.ok) applyStatus(refreshed.data)
      show(
        t('ToastAudibleSyncFinished', {
          pulled: result.data.pulled,
          pushed: result.data.pushed
        })
      )
    })
  }

  function onDisconnect() {
    startTransition(async () => {
      const result = await disconnectAudible()
      if (!result.ok) {
        show(result.error || t('ToastAudibleSyncFailed'), true)
        return
      }
      applyStatus(result.data)
      show(t('ToastAudibleDisconnected'))
    })
  }

  const lastSync = status.lastSyncAt ? new Date(status.lastSyncAt).toLocaleString() : t('MessageAudibleNeverSynced')
  const result = status.lastResult
  const summary = !status.connected
    ? t('MessageAudibleNotConnected')
    : result
      ? t('MessageAudibleLastSync', {
          marketplace: (status.marketplace || '').toUpperCase(),
          enabled: status.enabled ? t('MessageAudibleStateOn') : t('MessageAudibleStateOff'),
          interval: status.intervalMinutes ? t('MessageAudibleSweepEvery', { minutes: status.intervalMinutes }) : t('LabelAudibleSweepOff'),
          when: lastSync,
          pulled: result.pulled,
          pushed: result.pushed,
          skipped: result.skipped,
          unmatched: result.unmatched,
          failed: result.failed
        })
      : t('MessageAudibleConnected', {
          marketplace: (status.marketplace || '').toUpperCase(),
          enabled: status.enabled ? t('MessageAudibleStateOn') : t('MessageAudibleStateOff'),
          interval: status.intervalMinutes ? t('MessageAudibleSweepEvery', { minutes: status.intervalMinutes }) : t('LabelAudibleSweepOff'),
          when: lastSync
        })

  return (
    <section className="flex w-full flex-col gap-4">
      <h2 className="text-lg">{t('LabelAudibleSync')}</h2>
      <p className="text-foreground-muted text-sm">{t('MessageAudibleSyncDescription')}</p>
      <p className="text-sm">{summary}</p>
      {result?.error ? <p className="text-error text-sm">{result.error}</p> : null}

      {!status.connected ? (
        <div className="flex w-full flex-col gap-3">
          <Dropdown
            label={t('LabelAudibleMarketplace')}
            items={marketplaceItems}
            value={marketplace}
            onChange={(value) => setMarketplace(String(value))}
            disabled={isPending || marketplaceItems.length === 0}
          />
          <div>
            <Btn onClick={onStartLogin} loading={isPending}>
              {t('ButtonAudibleConnect')}
            </Btn>
          </div>
          <p className="text-foreground-muted text-sm">{t('MessageAudibleConnectHelp')}</p>
          <TextareaInput label={t('LabelAudibleRedirectUrl')} value={redirectUrl} rows={4} onChange={setRedirectUrl} />
          <div>
            <Btn onClick={onFinish} loading={isPending} disabled={!redirectUrl.trim()}>
              {t('ButtonAudibleFinish')}
            </Btn>
          </div>
        </div>
      ) : (
        <div className="flex w-full flex-col gap-3">
          <ToggleSwitch label={t('LabelAudibleSyncEnabled')} value={enabled} disabled={isPending} onChange={setEnabled} />
          <p className="text-foreground-muted text-sm">{t('MessageAudibleSyncEnabledHelp')}</p>
          <TextInput label={t('LabelAudiblePullTimeout')} type="number" min={1} max={30} value={pullTimeout} onChange={setPullTimeout} disabled={isPending} />
          <p className="text-foreground-muted text-sm">{t('MessageAudiblePullTimeoutHelp')}</p>
          <Dropdown
            label={t('LabelAudibleSweep')}
            items={sweepItems}
            value={intervalChoice}
            onChange={(value) => setIntervalChoice(String(value))}
            disabled={isPending}
          />
          <p className="text-foreground-muted text-sm">{t('MessageAudibleSweepHelp')}</p>
          {intervalChoice === 'custom' ? (
            <TextInput
              label={t('LabelAudibleSweepCustomMinutes')}
              type="number"
              min={5}
              max={10080}
              value={customMinutes}
              onChange={setCustomMinutes}
              disabled={isPending}
            />
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Btn onClick={onSave} loading={isPending}>
              {t('ButtonSave')}
            </Btn>
            <Btn color="bg-bg" onClick={onSync} loading={isPending}>
              {t('ButtonAudibleSyncNow')}
            </Btn>
            <Btn color="bg-bg" onClick={onDisconnect} loading={isPending}>
              {t('ButtonAudibleDisconnect')}
            </Btn>
          </div>
        </div>
      )}
      {message ? <p className={messageError ? 'text-error text-sm' : 'text-success text-sm'}>{message}</p> : null}
    </section>
  )
}
