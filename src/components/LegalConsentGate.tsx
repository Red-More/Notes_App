import { useState } from 'react'
import { renderMarkdownPreview } from '../editor/markdown'
import { privacySource, termsSource } from '../legal/documents'
import { exitApp } from '../system/appExit'
import { toast } from '../toast'
import { IconCheck } from './Icons'
import { Modal } from './ui'

type Reading = 'privacy' | 'terms'

interface Props {
  /** Called when the user ticks the box and accepts; persists the record. */
  onAccept: () => void
}

/**
 * Blocking first-launch consent screen.
 *
 * It replaces the whole app shell (see App), so no page, scheduler or data
 * read can run before the user agrees. The only two actions are accept and
 * exit: there is no backdrop tap, no close button and no Escape path, and the
 * accept button stays inert until the checkbox is ticked by hand — a consent
 * the app clicked for the user is not consent.
 */
export default function LegalConsentGate({ onAccept }: Props) {
  const [checked, setChecked] = useState(false)
  const [reading, setReading] = useState<Reading | null>(null)

  const handleExit = async () => {
    // Browser preview has no native host to terminate; say so instead of
    // leaving the button doing nothing.
    if (!(await exitApp())) toast('当前为浏览器预览，请手动关闭页面')
  }

  return (
    <div className="consent-gate" role="dialog" aria-modal="true" aria-labelledby="consent-title">
      <div className="consent-gate-scroll">
        <div className="consent-gate-mark" aria-hidden="true">
          Notes
        </div>
        <h1 className="consent-gate-title" id="consent-title">
          开始使用前，请阅读并同意以下条款
        </h1>
        <p className="consent-gate-lead">
          本软件完全离线运行：不收集个人数据，没有账号、服务器、统计与广告。你写下的笔记、日记、待办和人脉只保存在这台设备的本地数据库中。
        </p>

        <div className="consent-docs">
          <button
            type="button"
            className="consent-doc"
            onClick={() => setReading('terms')}
            aria-label="阅读用户协议"
          >
            <span className="consent-doc-name">用户协议</span>
            <span className="consent-doc-hint">开源授权 · 使用规则 · 免责声明</span>
          </button>
          <button
            type="button"
            className="consent-doc"
            onClick={() => setReading('privacy')}
            aria-label="阅读隐私政策"
          >
            <span className="consent-doc-name">隐私政策</span>
            <span className="consent-doc-hint">本地存储 · 系统权限 · 第三方模型</span>
          </button>
        </div>

        <div className="consent-check">
          <button
            type="button"
            className={`consent-checkbox ${checked ? 'checked' : ''}`}
            role="checkbox"
            aria-checked={checked}
            onClick={() => setChecked((value) => !value)}
          >
            {checked && <IconCheck size={15} />}
          </button>
          <p className="consent-check-text">
            我已阅读并同意
            <button type="button" className="consent-link" onClick={() => setReading('terms')}>
              《用户协议》
            </button>
            与
            <button type="button" className="consent-link" onClick={() => setReading('privacy')}>
              《隐私政策》
            </button>
            ，理解数据仅保存在本机且备份由我自行负责。
          </p>
        </div>
      </div>

      <div className="consent-gate-actions">
        <button
          type="button"
          className="consent-accept"
          disabled={!checked}
          onClick={onAccept}
        >
          同意并继续
        </button>
        <button type="button" className="consent-quit" onClick={() => void handleExit()}>
          退出应用
        </button>
      </div>

      {reading && (
        <Modal
          title={reading === 'privacy' ? '隐私政策' : '用户协议'}
          onClose={() => setReading(null)}
          wide
        >
          <div
            className="settings-legal settings-legal-doc"
            dangerouslySetInnerHTML={{
              __html: renderMarkdownPreview(reading === 'privacy' ? privacySource : termsSource),
            }}
          />
        </Modal>
      )}
    </div>
  )
}
