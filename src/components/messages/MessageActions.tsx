import { useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { deleteChatMessage } from '../../services/chat/store.js'
import { stopReadAloud } from '../../services/speech/readAloud.js'
import { IconButton } from '../base/IconButton.js'
import { Modal } from '../base/Modal.js'
import { Button } from '../base/Button.js'

export const PencilIcon = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="m4 16-1 5 5-1L20 8a2.1 2.1 0 0 0 0-3l-1-1a2.1 2.1 0 0 0-3 0L4 16Z" />
    <path d="m14.5 5.5 4 4" />
  </svg>
)

export const PencilSendIcon = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="m3 15-1 5 5-1L19 7a2.1 2.1 0 0 0 0-3l-1-1a2.1 2.1 0 0 0-3 0L3 15Z" />
    <path d="m13.5 4.5 4 4M13 19h9m-4-4 4 4-4 4" />
  </svg>
)

export const ContinueIcon = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d="M7 4.7c0-.9.95-1.4 1.7-.9l12 7.3a1.05 1.05 0 0 1 0 1.8l-12 7.3c-.75.5-1.7 0-1.7-.9Z" />
  </svg>
)

const TrashIcon = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7" />
  </svg>
)

export const DeleteMessageButton = ({ sessionId, messageId, disabled }: {
  sessionId: string; messageId: string; disabled: boolean
}) => {
  const t = useTranslate()
  const [confirm, setConfirm] = useState(false)
  return (
    <>
      <IconButton
        icon={<TrashIcon />}
        tooltip={t('deleteChatMessage')}
        tooltipPlacement="bottom"
        disabled={disabled}
        onClick={() => setConfirm(true)}
      />
      {confirm ? (
        <Modal
          title={t('deleteChatMessage')}
          onClose={() => setConfirm(false)}
          footer={
            <>
              <Button size="s" variant="outlined" onClick={() => setConfirm(false)}>{t('cancel')}</Button>
              <Button size="s" variant="danger" disabled={disabled} onClick={() => {
                if (deleteChatMessage(sessionId, messageId)) {
                  stopReadAloud()
                  setConfirm(false)
                }
              }}>{t('delete')}</Button>
            </>
          }
        >
          {t('deleteChatMessageConfirm')}
        </Modal>
      ) : null}
    </>
  )
}
