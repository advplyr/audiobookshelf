'use client'

import Modal from '@/components/modals/Modal'
import ModalFooter from '@/components/modals/ModalFooter'
import ModalOuterContent from '@/components/modals/ModalOuterContent'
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
  disconnectAudibleAccount,
  getAudibleStatus,
  startAudibleLogin,
  syncAudibleNow,
  updateAudibleAccount,
  updateAudibleSettings,
  type AudibleLinkedAccount,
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
  accounts: [],
  marketplaces: []
})

export default function AudibleSyncModal({ isOpen, onClose, onStatus }: { isOpen: boolean; onClose: () => void; onStatus: (status: AudibleStatus) => void }) {
  const t = useTypeSafeTranslations()
  const [status, setStatus] = useState<AudibleStatus>(emptyStatus)
  const [marketplace, setMarketplace] = useState('us')
  const [label, setLabel] = useState('')
  const [redirectUrl, setRedirectUrl] = useState('')
  const [enabled, setEnabled] = useState(false)
  const [pullTimeout, setPullTimeout] = useState('3')
  const [intervalChoice, setIntervalChoice] = useState('0')
  const [customMinutes, setCustomMinutes] = useState('60')
  const [renameId, setRenameId] = useState<string | null>(null)
  const [renameValue, setRenameValue] = useState('')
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
    onStatus(next)
    if (next.marketplaces[0] && !next.marketplaces.some((market) => market.code === marketplace)) {
      setMarketplace(next.marketplaces[0].code)
    }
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
    if (!isOpen) return
    let cancelled = false
    getAudibleStatus().then((result) => {
      if (cancelled) return
      if (result.ok) applyStatus(result.data)
      else show(result.error || t('ToastAudibleSyncFailed'), true)
    })
    return () => {
      cancelled = true
    }
    // Reload whenever the modal opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen])

  function intervalMinutes() {
    if (intervalChoice === 'custom') return Number(customMinutes)
    return Number(intervalChoice)
  }

  function onStartLogin() {
    startTransition(async () => {
      const result = await startAudibleLogin(marketplace, label.trim() || undefined)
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
      const result = await completeAudibleLogin(redirectUrl, label.trim() || undefined)
      if (!result.ok) {
        show(result.error || t('ToastAudibleSyncFailed'), true)
        return
      }
      applyStatus(result.data)
      setRedirectUrl('')
      setLabel('')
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

  function onSync(accountId?: string) {
    startTransition(async () => {
      const result = await syncAudibleNow(accountId)
      if (!result.ok) {
        show(result.error || t('ToastAudibleSyncFailed'), true)
        return
      }
      const refreshed = await getAudibleStatus()
      if (refreshed.ok) applyStatus(refreshed.data)
      show(t('ToastAudibleSyncFinished', { pulled: result.data.pulled, pushed: result.data.pushed }))
    })
  }

  function onToggleAccount(account: AudibleLinkedAccount, nextEnabled: boolean) {
    startTransition(async () => {
      const result = await updateAudibleAccount(account.id, { enabled: nextEnabled })
      if (!result.ok) {
        show(result.error || t('ToastAudibleSyncFailed'), true)
        return
      }
      applyStatus(result.data)
    })
  }

  function onRename(account: AudibleLinkedAccount) {
    startTransition(async () => {
      const result = await updateAudibleAccount(account.id, { label: renameValue })
      if (!result.ok) {
        show(result.error || t('ToastAudibleSyncFailed'), true)
        return
      }
      applyStatus(result.data)
      setRenameId(null)
      show(t('ToastAudibleAccountRenamed'))
    })
  }

  function onDisconnectAccount(accountId: string) {
    startTransition(async () => {
      const result = await disconnectAudibleAccount(accountId)
      if (!result.ok) {
        show(result.error || t('ToastAudibleSyncFailed'), true)
        return
      }
      applyStatus(result.data)
      show(t('ToastAudibleDisconnected'))
    })
  }

  function onDisconnectAll() {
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

  return (
    <Modal
      isOpen={isOpen}
      processing={isPending}
      onClose={onClose}
      outerContent={<ModalOuterContent>{t('LabelAudibleSync')}</ModalOuterContent>}
      className="w-[700px]"
    >
      <div className="flex max-h-[90vh] flex-col">
        <div className="flex flex-col gap-4 overflow-y-auto p-4 sm:p-6">
          <p className="text-foreground-muted text-sm">{t('MessageAudibleSyncDescription')}</p>

          {status.accounts.length ? (
            <div className="flex flex-col gap-3">
              <h3 className="text-base font-semibold">{t('LabelAudibleLinkedAccounts')}</h3>
              {status.accounts.map((account) => (
                <div key={account.id} className="border-border flex flex-col gap-2 rounded-md border p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <p className="font-medium">{account.label}</p>
                      <p className="text-foreground-muted text-sm">
                        {account.marketplace.toUpperCase()} · {account.enabled ? t('MessageAudibleStateOn') : t('MessageAudibleStateOff')}
                      </p>
                    </div>
                    <ToggleSwitch
                      value={account.enabled}
                      label={t('LabelAudibleAccountEnabled')}
                      disabled={isPending}
                      onChange={(value) => onToggleAccount(account, value)}
                    />
                  </div>
                  {renameId === account.id ? (
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                      <div className="flex-1">
                        <TextInput label={t('LabelAudibleAccountLabel')} value={renameValue} onChange={setRenameValue} />
                      </div>
                      <Btn size="small" onClick={() => onRename(account)} disabled={!renameValue.trim()}>
                        {t('ButtonSave')}
                      </Btn>
                    </div>
                  ) : null}
                  <div className="flex flex-wrap gap-2">
                    <Btn
                      size="small"
                      color="bg-bg"
                      onClick={() => {
                        setRenameId(account.id)
                        setRenameValue(account.label)
                      }}
                    >
                      {t('ButtonAudibleRename')}
                    </Btn>
                    <Btn size="small" color="bg-bg" onClick={() => onSync(account.id)}>
                      {t('ButtonAudibleSyncNow')}
                    </Btn>
                    <Btn size="small" color="bg-bg" onClick={() => onDisconnectAccount(account.id)}>
                      {t('ButtonAudibleDisconnectAccount')}
                    </Btn>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-sm">{t('MessageAudibleNotConnected')}</p>
          )}

          <div className="border-border flex flex-col gap-3 border-t pt-4">
            <h3 className="text-base font-semibold">{t('LabelAudibleAddAccount')}</h3>
            <TextInput label={t('LabelAudibleAccountLabel')} value={label} placeholder={t('LabelAudibleAccountLabelPlaceholder')} onChange={setLabel} />
            <Dropdown
              label={t('LabelAudibleMarketplace')}
              items={marketplaceItems}
              value={marketplace}
              onChange={(value) => setMarketplace(String(value))}
              disabled={isPending || marketplaceItems.length === 0}
            />
            <div>
              <Btn onClick={onStartLogin} disabled={isPending}>
                {t('ButtonAudibleConnect')}
              </Btn>
            </div>
            <p className="text-foreground-muted text-sm">{t('MessageAudibleConnectHelp')}</p>
            <TextareaInput label={t('LabelAudibleRedirectUrl')} value={redirectUrl} rows={4} onChange={setRedirectUrl} />
            <div>
              <Btn onClick={onFinish} disabled={!redirectUrl.trim()}>
                {t('ButtonAudibleFinish')}
              </Btn>
            </div>
          </div>

          {status.connected ? (
            <div className="border-border flex flex-col gap-3 border-t pt-4">
              <ToggleSwitch label={t('LabelAudibleSyncEnabled')} value={enabled} disabled={isPending} onChange={setEnabled} />
              <p className="text-foreground-muted text-sm">{t('MessageAudibleSyncEnabledHelp')}</p>
              <TextInput
                label={t('LabelAudiblePullTimeout')}
                type="number"
                min={1}
                max={30}
                value={pullTimeout}
                onChange={setPullTimeout}
                disabled={isPending}
              />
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
            </div>
          ) : null}

          {message ? <p className={messageError ? 'text-error text-sm' : 'text-success text-sm'}>{message}</p> : null}
        </div>

        <ModalFooter
          start={
            status.connected ? (
              <Btn color="bg-bg" onClick={onDisconnectAll} disabled={isPending}>
                {t('ButtonAudibleDisconnect')}
              </Btn>
            ) : null
          }
          secondary={
            status.connected
              ? {
                  label: t('ButtonAudibleSyncNow'),
                  onClick: () => onSync(),
                  disabled: isPending
                }
              : undefined
          }
          primary={
            status.connected
              ? {
                  label: t('ButtonSave'),
                  onClick: onSave,
                  disabled: isPending
                }
              : {
                  label: t('ButtonClose'),
                  onClick: onClose
                }
          }
        />
      </div>
    </Modal>
  )
}
