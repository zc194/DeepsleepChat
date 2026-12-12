import { useTranslate } from '../../i18n/index.js'
import clsx from 'clsx'
import { memo, useState } from 'react'
import { IconRefreshOutline16, IconWarningOutline16 } from '../base/icons.js'
import { describeReply } from '../../services/chat/describe.js'
import { canContinueReply, canEditReply, getReplyText, getReplyThinking } from '../../services/chat/reply.js'
import { clearAutoArmedReply, continueReply, editAssistantReply, isAutoArmedReply, regenerateReply } from '../../services/chat/store.js'
import { stopReadAloud } from '../../services/speech/readAloud.js'
import type {
  AssistantMessage as AssistantMessageType,
  ImagePart,
} from '../../services/chat/types.js'
import { ensureApiKey, openSettings } from '../settings/settingsDialogState.js'
import { IconButton } from '../base/IconButton.js'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import { Markdown } from '../markdown/Markdown.js'
import { SiteThumbnails } from '../search/SiteLogo.js'
import { toggleSearchPanel, useSearchPanel } from '../search/searchPanelState.js'
import { GeneratedImage } from './GeneratedImage.js'
import { ReadAloudButton } from './ReadAloudButton.js'
import { CopyButton } from './CopyButton.js'
import { PencilIcon, ContinueIcon, DeleteMessageButton } from './MessageActions.js'
import { ReplyArea } from './ReplyArea.js'
import { useReplyView } from './useReplyView.js'
import {
  BranchSwitcher,
  type MessageVersions,
  type SelectMessageVersion,
} from './BranchSwitcher.js'
import styles from './AssistantMessage.module.css'

const TOP_UP_URL = 'https://platform.deepseek.com/top_up'

export const AssistantMessage = memo(function AssistantMessage({
  sessionId,
  message,
  isLast,
  canGenerate,
  streaming,
  busy,
  versions,
  onSelectVersion,
}: {
  sessionId: string
  message: AssistantMessageType
  isLast: boolean
  canGenerate: boolean
  streaming: boolean
  busy: boolean
  versions: MessageVersions
  onSelectVersion: SelectMessageVersion
}) {
  const t = useTranslate()
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [reasoningDraft, setReasoningDraft] = useState('')
  const [armed, setArmed] = useState(() => isAutoArmedReply(message.id))
  const view = useReplyView(message, streaming)
  const panelEntry = useSearchPanel((state) => state.entry)
  const notice = streaming ? null : describeReply(message)
  // 安全拒绝：已下发的思考与正文按协议丢弃，只显示模板答复。
  const refused = message.stopReason === 'refusal'
  const answer = refused ? null : view.answer
  const responseText = [answer?.text, notice?.presentation === 'response' ? notice.text : null]
    .filter(Boolean)
    .join('\n\n')
  const copyText = responseText || notice?.text
  const waiting = streaming && view.steps.length === 0 && !view.answer && !message.thinking
  const summaryEntry = `${message.id}-summary`
  // 生图结果与正文分开渲染：图片块由 GeneratedImage 展示，不参与 Markdown 视图
  const imageBlocks = message.blocks.filter((block): block is ImagePart => block.type === 'image')
  return (
    <div className={styles.message}>
      {editing ? (
        <Modal
          title={t('editAssistantReply')}
          onClose={() => setEditing(false)}
          footer={
            <>
              <Button size="s" variant="outlined" onClick={() => setEditing(false)}>
                {t('cancel')}
              </Button>
              <Button
                size="s"
                disabled={busy}
                onClick={() => {
                  if (editAssistantReply(sessionId, message.id, reasoningDraft, draft)) {
                    stopReadAloud()
                    setEditing(false)
                  }
                }}
              >
                {t('saveAssistantEdit')}
              </Button>
            </>
          }
        >
          <p className={styles.editHint}>{t('assistantEditHint')}</p>
          <label className={styles.editField}>
            {t('editReasoning')}
            <textarea
              className={styles.editTextarea}
              value={reasoningDraft}
              disabled={busy}
              onChange={(event) => setReasoningDraft(event.target.value)}
            />
          </label>
          <label className={styles.editField}>
            {t('editAnswer')}
            <textarea
              className={styles.editTextarea}
              value={draft}
              disabled={busy}
              onChange={(event) => setDraft(event.target.value)}
            />
          </label>
        </Modal>
      ) : null}
      {refused ? null : (
        <ReplyArea
          message={message}
          view={view}
          streaming={streaming}
          hasResponse={!!responseText}
        />
      )}
      {imageBlocks.map((block, index) => (
        <GeneratedImage key={`${message.id}-image-${index}`} block={block} sessionId={sessionId} />
      ))}
      {answer ? (
        <Markdown
          className="ds-assistant-message-main-content"
          content={answer.markdown}
          loading={streaming}
          cacheKey={message.id}
          disableLink={false}
          sources={view.sources}
        />
      ) : null}
      {waiting ? (
        <div className={styles.waiting}>
          {[0, 1, 2].map((index) => (
            <span key={index} className={styles.waitingDot} />
          ))}
        </div>
      ) : null}
      {notice?.presentation === 'response' ? (
        <Markdown
          className="ds-assistant-message-main-content"
          content={notice.text}
          loading={false}
          cacheKey={`${message.id}-template`}
          disableLink={false}
        />
      ) : notice ? (
        <div className={styles.notice}>
          <IconWarningOutline16 />
          <span>
            {notice.text}
            {notice.action === 'apiKey' ? (
              <>
                {' '}
                <button
                  type="button"
                  className={styles.noticeAction}
                  onClick={() => openSettings('data')}
                >
                  {t('changeApiKey')}
                </button>
              </>
            ) : null}
            {notice.action === 'topUp' ? (
              <>
                {' '}
                <a
                  className={styles.noticeAction}
                  href={TOP_UP_URL}
                  target="_blank"
                  rel="noreferrer"
                >
                  {t('topUp')}
                </a>
              </>
            ) : null}
          </span>
        </div>
      ) : null}
      {!streaming && !refused && view.searchResults.length > 0 ? (
        <div
          className={clsx(styles.summary, panelEntry === summaryEntry && styles.summaryActive)}
          onClick={() => toggleSearchPanel(summaryEntry, view.searchResults)}
        >
          <SiteThumbnails sources={view.searchResults} />
          <span>
            {t(
              view.searchResults.length === 1 ? 'messageSearchSummary' : 'messageSearchSummaries',
              { count: view.searchResults.length }
            )}
          </span>
        </div>
      ) : null}
      {streaming || imageBlocks.some((block) => (block.status ?? 'done') !== 'done') ? null : (
        <div className={styles.bottom}>
          <BranchSwitcher versions={versions} disabled={busy} onSelect={onSelectVersion} />
          <div className={clsx(styles.actions, isLast && styles.alwaysShow)}>
            {copyText ? <CopyButton text={copyText} /> : null}
            {responseText && !refused ? (
              <ReadAloudButton messageId={message.id} text={responseText} />
            ) : null}
            {canEditReply(message) ? (
              <IconButton
                icon={<PencilIcon />}
                tooltip={t('editAssistantReply')}
                tooltipPlacement="bottom"
                disabled={busy}
                onClick={() => {
                  setDraft(getReplyText(message))
                  setReasoningDraft(getReplyThinking(message))
                  setEditing(true)
                }}
              />
            ) : null}
            {imageBlocks.length === 0 ? (
              <IconButton
                icon={<IconRefreshOutline16 />}
                tooltip={t('regenerate')}
                tooltipPlacement="bottom"
                disabled={busy || refused || !canGenerate}
                onClick={() => {
                  stopReadAloud()
                  regenerateReply(sessionId, message.id)
                }}
              />
            ) : null}
            {imageBlocks.length === 0 ? (
              <IconButton
                className={armed && !busy ? styles.continueArmed : undefined}
                icon={<ContinueIcon />}
                tooltip={t(armed ? 'continueConfirm' : 'continueArm')}
                tooltipPlacement="bottom"
                disabled={busy || !canGenerate || !canContinueReply(message)}
                aria-pressed={armed}
                onClick={() => {
                  if (!armed) {
                    setArmed(true)
                    return
                  }
                  if (ensureApiKey() && continueReply(sessionId, message.id)) {
                    stopReadAloud()
                    clearAutoArmedReply(message.id)
                    setArmed(false)
                  }
                }}
              />
            ) : null}
            <DeleteMessageButton sessionId={sessionId} messageId={message.id} disabled={busy} />
          </div>
        </div>
      )}
    </div>
  )
})
