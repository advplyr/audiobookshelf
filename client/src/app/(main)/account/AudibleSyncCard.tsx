'use client'

import Btn from '@/components/ui/Btn'
import { useTypeSafeTranslations } from '@/hooks/useTypeSafeTranslations'
import { useEffect, useState } from 'react'
import { getAudibleStatus, type AudibleStatus } from './audibleActions'
import AudibleSyncModal from './AudibleSyncModal'

export default function AudibleSyncCard() {
  const t = useTypeSafeTranslations()
  const [open, setOpen] = useState(false)
  const [status, setStatus] = useState<AudibleStatus | null>(null)

  useEffect(() => {
    let cancelled = false
    getAudibleStatus().then((result) => {
      if (!cancelled && result.ok) setStatus(result.data)
    })
    return () => {
      cancelled = true
    }
  }, [])

  const summary = !status?.connected
    ? t('MessageAudibleNotConnected')
    : t('MessageAudibleAccountCount', {
        count: status.accounts.length,
        enabled: status.enabled ? t('MessageAudibleStateOn') : t('MessageAudibleStateOff')
      })

  return (
    <section className="flex w-full flex-col gap-3">
      <h2 className="text-lg">{t('LabelAudibleSync')}</h2>
      <p className="text-foreground-muted text-sm">{t('MessageAudibleSyncDescription')}</p>
      <p className="text-sm">{summary}</p>
      <div>
        <Btn onClick={() => setOpen(true)}>{status?.connected ? t('ButtonAudibleManage') : t('ButtonAudibleConnect')}</Btn>
      </div>
      <AudibleSyncModal isOpen={open} onClose={() => setOpen(false)} onStatus={setStatus} />
    </section>
  )
}
