import { createStore, del, get, set } from 'idb-keyval'
import type { GhRef } from './github'

const store = createStore('md-editor', 'kv')

export const supportsFSA = typeof window !== 'undefined' && 'showOpenFilePicker' in window

/** File System Access API が使えない理由と対処（使える場合は null） */
export function fsaUnsupportedReason(): string | null {
  if (supportsFSA) return null
  if (!window.isSecureContext) return 'HTTP では使えません。localhost か HTTPS で開いてください。'
  if ('brave' in navigator)
    return 'Brave では既定で無効です。brave://flags/#file-system-access-api を Enabled にしてブラウザを再起動してください。'
  return 'このブラウザは未対応です。Chrome / Edge をお使いください。'
}

const MD_TYPES: FilePickerAcceptType[] = [
  { description: 'Markdown', accept: { 'text/markdown': ['.md', '.markdown', '.mdown', '.mkd', '.mdx'] } },
]
export const MD_EXT = /\.(md|markdown|mdown|mkd|mdx)$/i
export const MDX_EXT = /\.mdx$/i

/**
 * ファイル名を NFC に正規化する。macOS のファイル名は NFD（濁点・半濁点が分離した形）で返るため、
 * そのまま表示すると「ガ」が「カ゛」のように崩れたり、比較・並べ替えがずれたりする
 */
export const nfc = (name: string) => name.normalize('NFC')

export interface OpenedFile {
  name: string
  content: string
  handle: FileSystemFileHandle | null
}

/* ---------------- 権限 ---------------- */

export async function ensurePermission(handle: FileSystemHandle, mode: FileSystemPermissionMode = 'readwrite'): Promise<boolean> {
  const opts = { mode }
  if ((await handle.queryPermission(opts)) === 'granted') return true
  return (await handle.requestPermission(opts)) === 'granted'
}

/* ---------------- 開く ---------------- */

export async function readHandle(handle: FileSystemFileHandle): Promise<OpenedFile> {
  const file = await handle.getFile()
  return { name: nfc(file.name), content: await file.text(), handle }
}

/** ファイルを開く（複数選択可）。FSA 非対応なら input[type=file] で読み込む */
export async function openFiles(): Promise<OpenedFile[]> {
  if (supportsFSA) {
    try {
      const handles = await window.showOpenFilePicker({ types: MD_TYPES, excludeAcceptAllOption: false, multiple: true })
      const opened = await Promise.all(handles.map(readHandle))
      for (const h of handles) await addRecent(h)
      return opened
    } catch (e) {
      if (isAbort(e)) return []
      throw e
    }
  }
  const files = await pickFilesFallback()
  return Promise.all(files.map(async (f) => ({ name: nfc(f.name), content: await f.text(), handle: null })))
}

function pickFilesFallback(): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.multiple = true
    input.accept = '.md,.markdown,.mdown,.mkd,.mdx,text/markdown,text/plain'
    input.onchange = () => resolve([...(input.files ?? [])])
    input.addEventListener('cancel', () => resolve([]))
    input.click()
  })
}

/* ---------------- 保存 ---------------- */

export async function writeHandle(handle: FileSystemFileHandle, content: string): Promise<void> {
  if (!(await ensurePermission(handle))) throw new Error('書き込み権限がありません')
  const w = await handle.createWritable()
  await w.write(content)
  await w.close()
}

/** 名前を付けて保存。FSA 非対応ならダウンロードする。キャンセル時は null */
export async function saveFileAs(content: string, suggestedName: string): Promise<FileSystemFileHandle | 'downloaded' | null> {
  if (supportsFSA) {
    try {
      const handle = await window.showSaveFilePicker({ suggestedName, types: MD_TYPES })
      await writeHandle(handle, content)
      await addRecent(handle)
      return handle
    } catch (e) {
      if (isAbort(e)) return null
      throw e
    }
  }
  downloadBlob(new Blob([content], { type: 'text/markdown;charset=utf-8' }), suggestedName)
  return 'downloaded'
}

/** 任意の内容を保存する（エクスポート用） */
export async function saveBlobAs(blob: Blob, suggestedName: string, description: string, accept: Record<string, string[]>): Promise<boolean> {
  if ('showSaveFilePicker' in window) {
    try {
      const handle = await window.showSaveFilePicker({
        suggestedName,
        types: [{ description, accept: accept as FilePickerAcceptType['accept'] }],
      })
      const w = await handle.createWritable()
      await w.write(blob)
      await w.close()
      return true
    } catch (e) {
      if (isAbort(e)) return false
      throw e
    }
  }
  downloadBlob(blob, suggestedName)
  return true
}

export function downloadBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function isAbort(e: unknown) {
  return e instanceof DOMException && e.name === 'AbortError'
}

/* ---------------- フォルダ ---------------- */

export interface TreeNode {
  name: string
  path: string
  kind: 'file' | 'directory'
  handle: FileSystemFileHandle | FileSystemDirectoryHandle
  children?: TreeNode[]
  /** フォルダ配下（サブフォルダ含む）の .md ファイル数 */
  mdCount?: number
}

const SKIP_DIRS = new Set(['node_modules', '.git', '.svn', '.hg', 'dist', 'build', '.next', '.cache', '.venv', '__pycache__'])

export async function openDirectory(): Promise<FileSystemDirectoryHandle | null> {
  try {
    const dir = await window.showDirectoryPicker({ mode: 'readwrite' })
    await addRecent(dir)
    return dir
  } catch (e) {
    if (isAbort(e)) return null
    throw e
  }
}

/** フォルダと .md ファイルのツリーを作る（.md 以外のファイルは省く） */
export async function readTree(dir: FileSystemDirectoryHandle, path = '', depth = 0): Promise<TreeNode[]> {
  const nodes: TreeNode[] = []
  if (depth > 10) return nodes
  for await (const entry of dir.values()) {
    const name = nfc(entry.name)
    const p = path ? `${path}/${name}` : name
    if (entry.kind === 'directory') {
      if (name.startsWith('.') || SKIP_DIRS.has(name)) continue
      const children = await readTree(entry, p, depth + 1)
      const mdCount = children.reduce((n, c) => n + (c.kind === 'file' ? 1 : (c.mdCount ?? 0)), 0)
      nodes.push({ name, path: p, kind: 'directory', handle: entry, children, mdCount })
    } else if (MD_EXT.test(name)) {
      nodes.push({ name, path: p, kind: 'file', handle: entry })
    }
  }
  return nodes.sort((a, b) =>
    a.kind !== b.kind ? (a.kind === 'directory' ? -1 : 1) : a.name.localeCompare(b.name, 'ja', { numeric: true }),
  )
}

/** 文書中の参照が相対パス（スキームなし・// 始まりでない）か */
export const isRelativeUrl = (url: string) => !!url && !url.startsWith('#') && !/^[a-z][a-z\d+.-]*:|^\/\//i.test(url)

const IMAGE_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
}

/** 拡張子から画像の MIME タイプを求める（画像でなければ空文字） */
export const imageType = (path: string) => IMAGE_TYPES[path.slice(path.lastIndexOf('.') + 1).toLowerCase()] ?? ''

/** dir（フォルダのパス）が path の祖先か */
export const isAncestor = (dir: string, path: string | null) => !!path && path.startsWith(`${dir}/`)

/** フォルダ内のファイルをパス（"a/b.md"）で取り出す。名前は NFC で比べる（macOS の NFD 名に対応） */
export const getFileByPath = (root: FileSystemDirectoryHandle, path: string) =>
  getHandleByPath(root, path, 'file') as Promise<FileSystemFileHandle | null>

/** フォルダ内のフォルダをパスで取り出す（空文字ならルート） */
export const getDirectoryByPath = (root: FileSystemDirectoryHandle, path: string) =>
  getHandleByPath(root, path, 'directory') as Promise<FileSystemDirectoryHandle | null>

async function getHandleByPath(root: FileSystemDirectoryHandle, path: string, kind: FileSystemHandleKind): Promise<FileSystemHandle | null> {
  const parts = path.split('/').filter(Boolean)
  if (!parts.length) return kind === 'directory' ? root : null
  let dir = root
  for (let i = 0; i < parts.length; i++) {
    const last = i === parts.length - 1
    const k = last ? kind : 'directory'
    let found: FileSystemHandle | null = null
    try {
      found = k === 'file' ? await dir.getFileHandle(parts[i]) : await dir.getDirectoryHandle(parts[i])
    } catch {
      for await (const entry of dir.values()) {
        if (entry.kind === k && nfc(entry.name) === nfc(parts[i])) {
          found = entry
          break
        }
      }
    }
    if (!found) return null
    if (last) return found
    dir = found as FileSystemDirectoryHandle
  }
  return null
}

const parentPath = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')))
const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1)

/** dir の中に name の項目（ファイル・フォルダ問わず）があるか */
async function hasEntry(dir: FileSystemDirectoryHandle, name: string): Promise<boolean> {
  for await (const entry of dir.values()) if (nfc(entry.name) === nfc(name)) return true
  return false
}

/** フォルダの中身ごと dest にコピーする */
async function copyEntry(src: FileSystemHandle, dest: FileSystemDirectoryHandle): Promise<void> {
  if (src.kind === 'file') {
    const file = await (src as FileSystemFileHandle).getFile()
    const w = await (await dest.getFileHandle(src.name, { create: true })).createWritable()
    await w.write(file)
    await w.close()
    return
  }
  const dir = await dest.getDirectoryHandle(src.name, { create: true })
  for await (const entry of (src as FileSystemDirectoryHandle).values()) await copyEntry(entry, dir)
}

/**
 * ファイル・フォルダ（from）を別のフォルダ（toDir。空文字ならルート）へ移動する。移動後のパスを返す。
 * move() が使えればそれを使い、使えなければコピーしてから元を消す
 */
export async function moveEntry(root: FileSystemDirectoryHandle, from: string, toDir: string): Promise<string> {
  if (!(await ensurePermission(root))) throw new Error('書き込み権限がありません')
  const name = baseName(from)
  const to = toDir ? `${toDir}/${name}` : name
  if (toDir === from || isAncestor(from, toDir)) throw new Error('フォルダをその中へは移動できません')
  if (parentPath(from) === toDir) return from
  const srcParent = await getDirectoryByPath(root, parentPath(from))
  const dest = await getDirectoryByPath(root, toDir)
  if (!srcParent || !dest) throw new Error('移動元または移動先が見つかりません')
  const src = (await getFileByPath(root, from)) ?? (await getDirectoryByPath(root, from))
  if (!src) throw new Error(`${from} が見つかりません`)
  if (await hasEntry(dest, name)) throw new Error(`移動先に ${name} がすでにあります`)

  const movable = src as FileSystemHandle & { move?(dest: FileSystemDirectoryHandle): Promise<void> }
  if (movable.move) {
    try {
      await movable.move(dest)
      return to
    } catch (e) {
      // 未対応（ブラウザによってはフォルダの移動など）ならコピーで代替する。途中まで動いていたら諦める
      if (await hasEntry(dest, name)) throw e
    }
  }
  await copyEntry(src, dest)
  await srcParent.removeEntry(src.name, { recursive: true })
  return to
}

/**
 * 文書内の相対リンクを、プロジェクトのルートからのパスに解決する。
 * ルートより上を指す場合は null
 */
export function resolveRelativePath(fromPath: string, href: string): string | null {
  const base = href.startsWith('/') ? [] : fromPath.split('/').slice(0, -1)
  for (const part of href.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (!base.length) return null
      base.pop()
    } else base.push(part)
  }
  return base.join('/')
}

/** フォルダを作る。path は root からの相対パスで、途中のフォルダもまとめて作る */
export async function createDirectory(root: FileSystemDirectoryHandle, path: string): Promise<void> {
  if (!(await ensurePermission(root))) throw new Error('書き込み権限がありません')
  const parts = path.split('/').map((s) => s.trim()).filter(Boolean)
  if (!parts.length) throw new Error('フォルダ名を入力してください')
  if (parts.some((s) => s === '.' || s === '..' || /[\\:*?"<>|]/.test(s))) throw new Error(`使えない名前です: ${path}`)
  let dir = root
  for (let i = 0; i < parts.length; i++) {
    if (i === parts.length - 1) {
      // 最後のフォルダが既にあれば知らせる
      const exists = await dir.getDirectoryHandle(parts[i]).then(() => true, () => false)
      if (exists) throw new Error(`${parts.join('/')} はすでにあります`)
    }
    dir = await dir.getDirectoryHandle(parts[i], { create: true })
  }
}

/* ---------------- プロジェクト ---------------- */

/** エクスプローラで開くもの。ファイル・フォルダ・GitHub のリポジトリ */
export type Project =
  | { kind: 'file'; name: string; handle: FileSystemFileHandle }
  | { kind: 'directory'; name: string; handle: FileSystemDirectoryHandle }
  | { kind: 'github'; name: string; owner: string; repo: string; branch: string }

export type RecentEntry = Project & { openedAt: number }

export function handleProject(handle: FileSystemFileHandle | FileSystemDirectoryHandle): Project {
  return handle.kind === 'file'
    ? { kind: 'file', name: nfc(handle.name), handle }
    : { kind: 'directory', name: nfc(handle.name), handle }
}

export function githubProject(owner: string, repo: string, branch: string): Project {
  return { kind: 'github', name: `${owner}/${repo}`, owner, repo, branch }
}

/** 同じプロジェクトか（GitHub はブランチを問わずリポジトリで比べる） */
export async function sameProject(a: Project, b: Project): Promise<boolean> {
  if (a.kind === 'github' || b.kind === 'github')
    return a.kind === 'github' && b.kind === 'github' && a.owner === b.owner && a.repo === b.repo
  if (a.kind !== b.kind) return false
  try {
    return await a.handle.isSameEntry(b.handle)
  } catch {
    // 失効したハンドル
    return false
  }
}

const RECENT_KEY = 'recent'
const RECENT_MAX = 12
const PROJECT_KEY = 'project'

export async function getRecent(): Promise<RecentEntry[]> {
  return (await get<RecentEntry[]>(RECENT_KEY, store)) ?? []
}

export async function addRecent(target: Project | FileSystemFileHandle | FileSystemDirectoryHandle): Promise<void> {
  // FileSystemHandle は FSA 非対応ブラウザに存在しないので instanceof は使わない
  const project = 'isSameEntry' in target ? handleProject(target as FileSystemFileHandle | FileSystemDirectoryHandle) : (target as Project)
  const list = await getRecent()
  const rest: RecentEntry[] = []
  for (const r of list) if (!(await sameProject(r, project))) rest.push(r)
  const next = [{ ...project, openedAt: Date.now() }, ...rest].slice(0, RECENT_MAX)
  await set(RECENT_KEY, next, store)
  window.dispatchEvent(new Event('recent-changed'))
}

export async function removeRecent(entry: RecentEntry): Promise<void> {
  const list = await getRecent()
  await set(RECENT_KEY, list.filter((r) => r.openedAt !== entry.openedAt || r.name !== entry.name), store)
  window.dispatchEvent(new Event('recent-changed'))
}

export async function clearRecent(): Promise<void> {
  await set(RECENT_KEY, [], store)
  window.dispatchEvent(new Event('recent-changed'))
}

/** 現在のプロジェクト（次回起動時に開き直す） */
export const getCurrentProject = () => get<Project>(PROJECT_KEY, store)
export const setCurrentProject = (p: Project | null) => (p ? set(PROJECT_KEY, p, store) : del(PROJECT_KEY, store))

/* ---------------- 自動保存（クラッシュ復元用） ---------------- */

export interface SessionDoc {
  id: string
  name: string
  content: string
  handle: FileSystemFileHandle | null
  path: string | null
  dirty: boolean
  gh?: GhRef | null
}

/** 開いているタブすべての内容 */
export interface SessionData {
  docs: SessionDoc[]
  activeId: string
  savedAt: number
}

const SESSION_KEY = 'session'
/** タブ対応前の 1 ファイルだけの自動保存 */
const LEGACY_AUTOSAVE_KEY = 'autosave'

interface LegacyAutosave {
  content: string
  name: string
  handle: FileSystemFileHandle | null
  dirty: boolean
  savedAt: number
}

export async function writeSession(data: SessionData): Promise<void> {
  await set(SESSION_KEY, data, store)
}

export async function readSession(): Promise<SessionData | undefined> {
  const session = await get<SessionData>(SESSION_KEY, store)
  if (session?.docs?.length) return { ...session, docs: session.docs.map((d) => ({ ...d, name: nfc(d.name), path: d.path && nfc(d.path) })) }
  const legacy = await get<LegacyAutosave>(LEGACY_AUTOSAVE_KEY, store)
  if (!legacy) return undefined
  await del(LEGACY_AUTOSAVE_KEY, store)
  const doc = { id: 'restored', name: nfc(legacy.name), content: legacy.content, handle: legacy.handle, path: null, dirty: legacy.dirty }
  return { docs: [doc], activeId: doc.id, savedAt: legacy.savedAt }
}
