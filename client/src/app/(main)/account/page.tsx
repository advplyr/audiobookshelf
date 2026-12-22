import TextInput from '@/components/ui/TextInput'

import { getCurrentUser } from '@/lib/api'
import { COOKIE_NAMES } from '@/lib/cookies'
import { getTypeSafeTranslations } from '@/lib/getTypeSafeTranslations'

import { getTheme } from '@/lib/theme'
import { cookies } from 'next/headers'
import AccountActionsRow from './AccountActionsRow'
import AccountEReaderDevices from './AccountEReaderDevices'
import AudibleSyncCard from './AudibleSyncCard'
import AuthSessionsTable from './AuthSessionsTable'
import ThemeSelector from './ThemeSelector'
import UserLanguageSelector from './UserLanguageSelector'

export default async function AccountPage() {
  const currentUser = await getCurrentUser()
  const t = await getTypeSafeTranslations()
  const user = currentUser?.user

  // Get current language from cookies (userLanguage takes precedence over language)
  const cookieStore = await cookies()
  const currentLanguage = cookieStore.get(COOKIE_NAMES.userLanguage)?.value || cookieStore.get(COOKIE_NAMES.language)?.value || 'en-us'

  // Get current theme
  const currentTheme = await getTheme()

  if (!user) {
    return null
  }

  return (
    <div className="mx-auto w-full max-w-2xl p-8">
      <h1 className="text-xl">{t('HeaderAccount')}</h1>

      <div className="mt-8 flex flex-col items-start gap-4">
        <div className="flex w-full items-center gap-2">
          <div className="flex-2">
            <TextInput value={user.username} label={t('LabelUsername')} readOnly />
          </div>
          <div className="flex-1">
            <TextInput value={user.type} label={t('LabelAccountType')} readOnly />
          </div>
        </div>
        <div className="w-full">
          <UserLanguageSelector value={currentLanguage} label={t('LabelLanguage')} />
        </div>
        <div className="w-full">
          <ThemeSelector value={currentTheme} label={t('LabelTheme')} />
        </div>
        <div className="bg-border h-px w-full" />
        <AudibleSyncCard />
        <div className="bg-border h-px w-full" />
        <AccountEReaderDevices />
        <AuthSessionsTable />
        <AccountActionsRow />
      </div>
    </div>
  )
}
