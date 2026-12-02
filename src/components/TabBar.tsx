import { useEffect, useRef } from 'react'
import type { GhRef } from '../lib/github'

export interface DocMeta {
  id: string
  name: string
  handle: FileSystemFileHandle | null
  /** root からの相対パス。画像・リンクの相対パスの基準にもなる */
  path: string | null
  /** path の基準のフォルダ（開いたときのフォルダ）。後で別のフォルダを開いても、この文書の画像はここから読む */
  root?: FileSystemDirectoryHandle | null
  dirty: boolean
  /** GitHub 上のファイル（保存先はローカルの下書き） */
  gh?: GhRef | null
}

interface Props {
  docs: DocMeta[]
  activeId: string
  onSelect(id: string): void
  onClose(id: string): void
  onNew(): void
}

export function TabBar({ docs, activeId, onSelect, onClose, onNew }: Props) {
  const listRef = useRef<HTMLDivElement>(null)

  // アクティブなタブが見えるようにスクロール
  useEffect(() => {
    listRef.current?.querySelector('.doc-tab.is-active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [activeId, docs.length])

  return (
    <div className="tabbar">
      <div
        className="tabbar-list"
        role="tablist"
        ref={listRef}
        onWheel={(e) => {
          // 縦ホイールで横スクロール
          if (e.deltaY && listRef.current) listRef.current.scrollLeft += e.deltaY
        }}
      >
        {docs.map((d) => (
          <div
            key={d.id}
            role="tab"
            aria-selected={d.id === activeId}
            className={`doc-tab${d.id === activeId ? ' is-active' : ''}${d.dirty ? ' is-dirty' : ''}`}
            title={d.gh ? `${d.gh.owner}/${d.gh.repo}@${d.gh.branch}: ${d.gh.path}` : (d.path ?? d.name)}
            onMouseDown={(e) => {
              if (e.button === 0) onSelect(d.id)
            }}
            onAuxClick={(e) => {
              // 中クリックで閉じる
              if (e.button === 1) {
                e.preventDefault()
                onClose(d.id)
              }
            }}
          >
            <span className="doc-tab-name">
              {d.gh && <span className="doc-tab-gh">GH</span>}
              {d.name}
            </span>
            <button
              className="doc-tab-close"
              onMouseDown={(e) => e.stopPropagation()}
              onClick={() => onClose(d.id)}
              aria-label={`${d.name} を閉じる`}
              title="閉じる (Ctrl+Alt+W)"
            >
              <span className="dot">●</span>
              <span className="x">✕</span>
            </button>
          </div>
        ))}
      </div>
      <button className="icon-btn tabbar-new" onClick={onNew} title="新規作成 (Ctrl+Alt+N)" aria-label="新規作成">
        ＋
      </button>
    </div>
  )
}
