import type { MarkdownIt as MD, StateBlock, StateInline, Token } from 'markdown-it'
import { escapeHtml } from './hash'

/**
 * MDX の記法を静的に描画する markdown-it プラグイン。
 *
 * MDX は本来 JavaScript にコンパイルして実行するものだが、このアプリは GitHub の認証キーを
 * ブラウザに保存しているため、開いたファイルのコードは決して実行しない。
 * - import / export        … 表示しない
 * - <div className="…"> など … HTML 要素として描画（出力はプレビュー側でサニタイズされる）
 * - <Card title="…"> など   … コンポーネント名と props を付けた枠で囲み、中の Markdown は通常どおり描画
 * - {式}                    … 文字列・数値はその値、コメントは非表示、それ以外はコードとして表示
 */

interface Attr {
  /** null はスプレッド（{...props}） */
  name: string | null
  value: string
  kind: 'string' | 'expr' | 'bool'
}

interface Tag {
  kind: 'open' | 'close' | 'self'
  /** フラグメント（<>）は空文字 */
  name: string
  attrs: Attr[]
  end: number
}

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr'])
const NAME_RE = /[A-Za-z_$][\w$.:-]*/y
const SPACE_RE = /\s*/y
const BLANK_LINE_RE = /\n[ \t]*(?:\n|$)/g

function matchAt(re: RegExp, src: string, pos: number): string {
  re.lastIndex = pos
  return re.exec(src)?.[0] ?? ''
}

/* ---------------- 字句の読み取り ---------------- */

/** 文字列・テンプレート・コメントなら、その終わりの位置を返す。そうでなければ pos のまま */
function skipJsAtom(src: string, pos: number, max: number): number {
  const ch = src[pos]
  if (ch === '"' || ch === "'") {
    for (let i = pos + 1; i < max && src[i] !== '\n'; i++) {
      if (src[i] === '\\') i++
      else if (src[i] === ch) return i + 1
    }
    return pos // 閉じていない（JSX のテキスト中のアポストロフィなど）
  }
  if (ch === '`') {
    for (let i = pos + 1; i < max; i++) {
      if (src[i] === '\\') i++
      else if (src[i] === '`') return i + 1
      else if (src[i] === '$' && src[i + 1] === '{') {
        const end = skipBraces(src, i + 1, max)
        if (end < 0) return pos
        i = end - 1
      }
    }
    return pos
  }
  if (ch === '/' && src[pos + 1] === '*') {
    const end = src.indexOf('*/', pos + 2)
    return end < 0 || end + 2 > max ? pos : end + 2
  }
  // 「https://」をコメントと誤認しない
  if (ch === '/' && src[pos + 1] === '/' && src[pos - 1] !== ':') {
    const end = src.indexOf('\n', pos)
    return end < 0 || end > max ? max : end
  }
  return pos
}

/** pos の `{` に対応する `}` の次の位置（なければ -1） */
function skipBraces(src: string, pos: number, max: number): number {
  let depth = 0
  for (let i = pos; i < max; ) {
    const next = skipJsAtom(src, i, max)
    if (next > i) {
      i = next
      continue
    }
    if (src[i] === '{') depth++
    else if (src[i] === '}' && --depth === 0) return i + 1
    i++
  }
  return -1
}

/** pos の `<` から JSX のタグを読む。タグでなければ null */
function parseTag(src: string, pos: number, max: number): Tag | null {
  const skip = (p: number) => p + matchAt(SPACE_RE, src, p).length
  if (src[pos] !== '<') return null
  let p = pos + 1
  const closing = src[p] === '/'
  if (closing) p++
  const name = matchAt(NAME_RE, src, p)
  p += name.length
  const attrs: Attr[] = []
  while (p < max) {
    const at = skip(p)
    if (at >= max) return null
    if (src[at] === '>') return { kind: closing ? 'close' : 'open', name, attrs, end: at + 1 }
    if (closing || !name) return null
    if (src[at] === '/') {
      const gt = skip(at + 1)
      return src[gt] === '>' && gt < max ? { kind: 'self', name, attrs, end: gt + 1 } : null
    }
    if (src[at] === '{') {
      const end = skipBraces(src, at, max)
      if (end < 0) return null
      attrs.push({ name: null, value: src.slice(at + 1, end - 1).trim(), kind: 'expr' })
      p = end
      continue
    }
    const attr = matchAt(NAME_RE, src, at)
    if (!attr || (at === p && attrs.length === 0)) return null
    p = at + attr.length
    const eq = skip(p)
    if (src[eq] !== '=') {
      attrs.push({ name: attr, value: '', kind: 'bool' })
      continue
    }
    const v = skip(eq + 1)
    const q = src[v]
    if (q === '"' || q === "'") {
      const end = src.indexOf(q, v + 1)
      if (end < 0 || end >= max) return null
      attrs.push({ name: attr, value: src.slice(v + 1, end), kind: 'string' })
      p = end + 1
    } else if (q === '{') {
      const end = skipBraces(src, v, max)
      if (end < 0) return null
      attrs.push({ name: attr, value: src.slice(v + 1, end - 1).trim(), kind: 'expr' })
      p = end
    } else return null
  }
  return null
}

/** コードスパン・コードブロックなら、その終わりの位置を返す */
function skipCode(src: string, pos: number, max: number): number {
  const ch = src[pos]
  let run = pos
  while (src[run] === ch) run++
  const len = run - pos
  if (len >= 3 && /(?:^|\n)[ \t>]*$/.test(src.slice(Math.max(0, pos - 80), pos))) {
    const close = new RegExp(`\\n[ \\t>]*${ch}{${len},}[ \\t]*(?=\\n|$)`, 'g')
    close.lastIndex = run
    const m = close.exec(src)
    return m && m.index < max ? m.index + m[0].length : max
  }
  if (ch === '~') return run
  BLANK_LINE_RE.lastIndex = run
  const limit = Math.min(max, BLANK_LINE_RE.exec(src)?.index ?? max)
  for (let i = run; i < limit; i++) {
    if (src[i] !== '`') continue
    let e = i
    while (src[e] === '`') e++
    if (e - i === len) return e
    i = e
  }
  return run
}

/** 開始タグの続き（pos）から、対応する閉じタグを探す */
function findClose(src: string, pos: number, max: number, name: string): { start: number; end: number } | null {
  let depth = 1
  for (let i = pos; i < max; ) {
    const ch = src[i]
    if (ch === '\\') i += 2
    else if (ch === '`' || ch === '~') i = skipCode(src, i, max)
    else if (ch === '{') {
      const end = skipBraces(src, i, max)
      i = end < 0 ? i + 1 : end
    } else if (ch === '<') {
      const tag = parseTag(src, i, max)
      if (tag?.name === name && tag.kind !== 'self') {
        depth += tag.kind === 'open' ? 1 : -1
        if (depth === 0) return { start: i, end: tag.end }
      }
      i = tag ? tag.end : i + 1
    } else i++
  }
  return null
}

/* ---------------- HTML の組み立て ---------------- */

/** 式が文字列・数値・真偽値のリテラルならその値、それ以外は undefined */
function literal(expr: string): string | number | boolean | undefined {
  const m = /^(["'`])((?:\\[\s\S]|(?!\1)[^\\])*)\1$/.exec(expr)
  if (m && !(m[1] === '`' && m[2].includes('${'))) return m[2].replace(/\\([\s\S])/g, (_, c: string) => (c === 'n' ? '\n' : c))
  if (/^-?\d+(?:\.\d+)?$/.test(expr)) return Number(expr)
  if (expr === 'true') return true
  if (expr === 'false' || expr === 'null' || expr === 'undefined') return false
  return undefined
}

const UNITLESS = /^(?:opacity|z-index|flex(?:-grow|-shrink)?|order|line-height|font-weight|zoom|column-count)$/

/** style={{ marginTop: 8 }} を CSS にする（リテラルの値だけ） */
function styleText(expr: string): string {
  const out: string[] = []
  for (const m of expr.matchAll(/(["']?)([A-Za-z-]+)\1\s*:\s*(?:(["'])(.*?)\3|(-?\d+(?:\.\d+)?)(?=\s*[,}]))/g)) {
    const prop = m[2].replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)
    out.push(`${prop}: ${m[4] ?? (m[5] === '0' || UNITLESS.test(prop) ? m[5] : `${m[5]}px`)}`)
  }
  return out.join('; ')
}

const HTML_ATTRS: Record<string, string> = { className: 'class', htmlFor: 'for' }

function htmlAttrs(attrs: Attr[]): string {
  let out = ''
  for (const a of attrs) {
    if (!a.name || /^on/i.test(a.name)) continue
    const name = HTML_ATTRS[a.name] ?? a.name
    if (a.kind === 'string') {
      // 文字参照（&amp; など）は JSX でも HTML と同じ意味なので残す
      out += ` ${name}="${a.value.replace(/"/g, '&quot;').replace(/</g, '&lt;')}"`
      continue
    }
    const v = a.kind === 'bool' ? true : name === 'style' ? styleText(a.value) : literal(a.value)
    if (v === undefined || v === false) continue
    out += v === true ? ` ${name}=""` : ` ${name}="${escapeHtml(String(v)).replace(/"/g, '&quot;')}"`
  }
  return out
}

function propsText(attrs: Attr[]): string {
  return attrs
    .map((a) => {
      if (!a.name) return `{${a.value}}`
      return a.kind === 'bool' ? a.name : a.kind === 'string' ? `${a.name}="${a.value}"` : `${a.name}={${a.value}}`
    })
    .join(' ')
    .replace(/\s+/g, ' ')
}

/** 小文字で始まり「.」を含まない名前は HTML 要素、それ以外はコンポーネント（JSX の規則） */
const isElement = (name: string) => /^[a-z][^.]*$/.test(name)

function openHtml(tag: Tag, block: boolean): string {
  if (!tag.name) return ''
  if (isElement(tag.name)) return `<${tag.name}${htmlAttrs(tag.attrs)}>`
  const el = block ? 'div' : 'span'
  const props = propsText(tag.attrs)
  return (
    `<${el} class="mdx-component${block ? '' : ' is-inline'}"><${el} class="mdx-tag"><b>${escapeHtml(tag.name)}</b>` +
    `${props ? ` <span>${escapeHtml(props)}</span>` : ''}</${el}>`
  )
}

function closeHtml(tag: Tag, block: boolean): string {
  if (!tag.name) return ''
  return isElement(tag.name) ? `</${tag.name}>` : block ? '</div>' : '</span>'
}

function selfHtml(tag: Tag, block: boolean): string {
  return openHtml(tag, block) + (VOID.has(tag.name) ? '' : closeHtml(tag, block))
}

/** 対応する相手のいないタグ（入力途中など）は、そのままの文字で目立たせる */
const strayHtml = (raw: string) => `<code class="mdx-stray" title="対応するタグがありません">${escapeHtml(raw)}</code>`

/** 式の中身。コメントだけなら空文字 */
function exprBody(raw: string): string {
  const body = raw.slice(1, -1).trim()
  return /^(?:\/\*(?:(?!\*\/)[\s\S])*\*\/\s*)+$/.test(body) ? '' : body
}

/* ---------------- ブロック ---------------- */

const EXPORT_RE = /^export\s*(?:[{*]|(?:default|const|let|var|function|async|class|type|interface|enum)\b)/
const IMPORT_RE = /^import\s*(?:["']|[^;"']*?[\s}*]from\s*["'])/

/** 文書直下の import / export。空行までを 1 つとし、括弧が閉じていなければ続きも含める */
function esmRule(state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
  if (silent || state.level !== 0 || state.sCount[startLine] !== 0) return false
  const { src } = state
  const start = state.bMarks[startLine]
  const max = state.eMarks[endLine - 1]
  if (!src.startsWith('import', start) && !src.startsWith('export', start)) return false
  let firstBlank = startLine
  while (firstBlank < endLine && !state.isEmpty(firstBlank)) firstBlank++
  const head = src.slice(start, state.eMarks[firstBlank - 1])
  if (!IMPORT_RE.test(head) && !EXPORT_RE.test(head)) return false

  let next = firstBlank
  let line = startLine
  let depth = 0
  for (let i = start; i < max; ) {
    const after = skipJsAtom(src, i, max)
    if (after === i) {
      if ('{(['.includes(src[i])) depth++
      else if ('})]'.includes(src[i])) depth--
      i++
    } else i = after
    while (line < endLine && state.eMarks[line] < i) line++
    if (depth <= 0 && line >= firstBlank && state.isEmpty(line)) break
  }
  // 最後まで閉じなければ（入力途中など）最初の空行で打ち切る
  if (depth <= 0) next = Math.max(firstBlank, Math.min(line, endLine))
  state.line = next
  const t = state.push('html_block', '', 0)
  t.map = [startLine, next]
  return true
}

/** 今のコンテナ（リスト項目など）に属する最後の行の次 */
function containerEnd(state: StateBlock, startLine: number, endLine: number): number {
  let line = startLine + 1
  while (line < endLine && (state.isEmpty(line) || state.sCount[line] >= state.blkIndent)) line++
  return line
}

const isBlank = (s: string) => !s.trim()

function exprRule(state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
  const pos = state.bMarks[startLine] + state.tShift[startLine]
  if (state.src[pos] !== '{') return false
  const max = state.eMarks[containerEnd(state, startLine, endLine) - 1]
  const end = skipBraces(state.src, pos, max)
  if (end < 0) return false
  let line = startLine
  while (state.eMarks[line] < end) line++
  if (!isBlank(state.src.slice(end, state.eMarks[line]))) return false
  if (silent) return true
  state.line = line + 1
  const t = state.push('html_block', '', 0)
  t.map = [startLine, state.line]
  const body = exprBody(state.src.slice(pos, end))
  const value = literal(body)
  if (typeof value === 'string' || typeof value === 'number') t.content = `<p>${escapeHtml(String(value))}</p>\n`
  else if (body && value === undefined) t.content = `<pre class="mdx-expr"><code>${escapeHtml(`{${body}}`)}</code></pre>\n`
  return true
}

function jsxRule(state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
  const { src } = state
  const pos = state.bMarks[startLine] + state.tShift[startLine]
  if (src[pos] !== '<') return false
  const limit = containerEnd(state, startLine, endLine)
  const max = state.eMarks[limit - 1]
  const tag = parseTag(src, pos, max)
  if (!tag) return false
  const lineOf = (p: number, from: number) => {
    let l = from
    while (state.eMarks[l] < p) l++
    return l
  }
  const tagLine = lineOf(tag.end, startLine)
  const restBlank = isBlank(src.slice(tag.end, state.eMarks[tagLine]))
  const close = tag.kind === 'open' && !VOID.has(tag.name) ? findClose(src, tag.end, max, tag.name) : null

  if (!close) {
    if (!restBlank) return false
    if (silent) return true
    state.line = tagLine + 1
    const t = state.push('html_block', '', 0)
    t.map = [startLine, state.line]
    const alone = tag.kind === 'self' || (tag.kind === 'open' && VOID.has(tag.name))
    t.content = alone ? `${selfHtml(tag, true)}\n` : `<p>${strayHtml(src.slice(pos, tag.end))}</p>\n`
    return true
  }

  const closeLine = lineOf(close.end, tagLine)
  // 1 行で完結するもの・閉じタグの後に文が続くものは段落の中のタグとして扱う
  if (closeLine === startLine || !isBlank(src.slice(close.end, state.eMarks[closeLine]))) return false
  if (silent) return true

  const marks = ['bMarks', 'eMarks', 'tShift', 'sCount'] as const
  const saved = marks.map((k) => state[k].slice(startLine, closeLine + 1))
  const { lineMax, parentType } = state

  const open = state.push('html_block', '', 1)
  open.map = [startLine, closeLine + 1]
  open.content = `${openHtml(tag, true)}\n`

  // タグと同じ行に中身があるときは、行の範囲を中身だけに狭める
  const first = restBlank ? tagLine + 1 : tagLine
  const startsLine = isBlank(src.slice(state.bMarks[closeLine], close.start)) || close.start <= state.bMarks[closeLine] + state.tShift[closeLine]
  const end = startsLine ? closeLine : closeLine + 1
  // MDX ではタグの中の字下げに意味がないので、共通の字下げを取り除く
  let indent = Infinity
  for (let l = tagLine + 1; l < end; l++) if (!state.isEmpty(l)) indent = Math.min(indent, state.sCount[l])
  const shift = Number.isFinite(indent) ? Math.max(0, indent - state.blkIndent) : 0
  for (let l = tagLine + 1; shift > 0 && l < end; l++) {
    let col = 0
    let chars = 0
    while (col < shift && chars < state.tShift[l]) {
      col += src[state.bMarks[l] + chars] === '\t' ? 4 - (col % 4) : 1
      chars++
    }
    state.bMarks[l] += chars
    state.tShift[l] -= chars
    state.sCount[l] -= col
  }
  if (!restBlank) {
    const p = state.skipSpaces(tag.end)
    state.bMarks[tagLine] = p
    state.tShift[tagLine] = 0
    state.sCount[tagLine] = state.blkIndent
  }
  if (!startsLine) state.eMarks[closeLine] = close.start

  state.parentType = 'root'
  state.lineMax = end
  if (first < end) state.md.block.tokenize(state, first, end)

  marks.forEach((k, i) => saved[i].forEach((v, j) => (state[k][startLine + j] = v)))
  state.lineMax = lineMax
  state.parentType = parentType
  state.line = closeLine + 1

  state.push('html_block', '', -1).content = `${closeHtml(tag, true)}\n`
  return true
}

/* ---------------- インライン ---------------- */

interface InlineMeta {
  mdxTag?: Tag
  mdxExpr?: boolean
}

const metaOf = (t: Token) => (t.meta ?? {}) as InlineMeta

function inlineRule(state: StateInline, silent: boolean): boolean {
  const { src, pos, posMax } = state
  if (src[pos] === '<') {
    const tag = parseTag(src, pos, posMax)
    if (!tag) return false
    if (!silent) {
      const t = state.push('html_inline', '', 0)
      t.content = strayHtml(src.slice(pos, tag.end))
      t.meta = { mdxTag: tag } satisfies InlineMeta
    }
    state.pos = tag.end
    return true
  }
  if (src[pos] !== '{') return false
  const end = skipBraces(src, pos, posMax)
  if (end < 0) return false
  if (!silent) {
    const body = exprBody(src.slice(pos, end))
    const value = literal(body)
    if (typeof value === 'string' || typeof value === 'number') {
      state.push('text', '', 0).content = String(value)
    } else {
      const t = state.push('html_inline', '', 0)
      t.content = body && value === undefined ? `<code class="mdx-expr">${escapeHtml(`{${body}}`)}</code>` : ''
      t.meta = { mdxExpr: true } satisfies InlineMeta
    }
  }
  state.pos = end
  return true
}

/** 行内のタグの対応を取って HTML にする。タグだけの段落なら <p> を外す（true を返す） */
function pairInline(tokens: Token[], inParagraph: boolean): boolean {
  const stack: number[] = []
  const pair = new Map<number, number>()
  tokens.forEach((t, i) => {
    const tag = metaOf(t).mdxTag
    if (!tag || tag.kind === 'self') return
    if (tag.kind === 'open') {
      if (!VOID.has(tag.name)) stack.push(i)
      return
    }
    for (let s = stack.length - 1; s >= 0; s--) {
      if (metaOf(tokens[stack[s]]).mdxTag!.name !== tag.name) continue
      pair.set(stack[s], i)
      stack.length = s
      break
    }
  })

  let hasTag = false
  let onlyTags = true
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]
    const { mdxTag, mdxExpr } = metaOf(t)
    const alone = mdxTag && (mdxTag.kind === 'self' || VOID.has(mdxTag.name))
    if (alone || pair.has(i)) {
      hasTag = true
      i = pair.get(i) ?? i
    } else if (!mdxExpr && t.type !== 'softbreak' && !(t.type === 'text' && isBlank(t.content))) onlyTags = false
  }
  const block = inParagraph && hasTag && onlyTags

  let depth = 0
  const closers = new Map([...pair].map(([a, b]) => [b, a]))
  tokens.forEach((t, i) => {
    const tag = metaOf(t).mdxTag
    if (!tag) return
    if (tag.kind === 'self' || VOID.has(tag.name)) t.content = selfHtml(tag, block && depth === 0)
    else if (pair.has(i)) t.content = openHtml(tag, block && depth++ === 0)
    else if (closers.has(i)) t.content = closeHtml(tag, block && --depth === 0)
  })
  return block
}

export function mdxPlugin(md: MD) {
  // MDX では字下げのコードブロック・生の HTML・<https://…> の自動リンクは使えない
  md.disable(['code', 'html_block', 'html_inline', 'autolink'])
  const alt = ['paragraph', 'reference', 'blockquote']
  md.block.ruler.before('table', 'mdx_jsx', jsxRule, { alt })
  md.block.ruler.before('table', 'mdx_expr', exprRule, { alt })
  md.block.ruler.before('table', 'mdx_esm', esmRule)
  md.inline.ruler.before('html_inline', 'mdx_inline', inlineRule)
  // リンク化は html_inline の <a> の中を避けるので、その前に HTML を確定させる
  md.core.ruler.before('linkify', 'mdx_inline', (state) => {
    state.tokens.forEach((t, i) => {
      if (t.type !== 'inline' || !t.children) return
      if (!pairInline(t.children, state.tokens[i - 1]?.type === 'paragraph_open')) return
      state.tokens[i - 1].hidden = true
      state.tokens[i + 1].hidden = true
    })
  })
}
