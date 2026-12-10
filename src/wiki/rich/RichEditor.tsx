/*
 * The rich text editor (ProseMirror): edits a wiki page's Markdown as formatted text and gives back Markdown on every
 * change. Loaded on demand (React.lazy) the first time someone switches to rich text. Ported from Arch, the editor's
 * sibling project; the wiki's additions are [[page]] suggestions, ! merge requests, and math drawn with KaTeX.
 */
import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import { baseKeymap, chainCommands, createParagraphNear, liftEmptyBlock, newlineInCode, splitBlock, toggleMark } from 'prosemirror-commands';
import { dropCursor } from 'prosemirror-dropcursor';
import { gapCursor } from 'prosemirror-gapcursor';
import { history } from 'prosemirror-history';
import { InputRule, inputRules, textblockTypeInputRule, undoInputRule, wrappingInputRule } from 'prosemirror-inputrules';
import { keymap } from 'prosemirror-keymap';
import { Fragment, Slice, type MarkType, type Node } from 'prosemirror-model';
import { splitListItem } from 'prosemirror-schema-list';
import { EditorState, Plugin, PluginKey, TextSelection, type Command } from 'prosemirror-state';
import { Decoration, DecorationSet, EditorView, type NodeView } from 'prosemirror-view';
import { isInTable, tableEditing } from 'prosemirror-tables';
import { renderDiagrams } from '../../lib/markdown/diagrams';
import { renderMath } from '../../lib/markdown/extras';
import { DIAGRAMS, diagramKind } from '../../lib/markdown/mermaid';
import { diagramType } from '../../lib/markdown/mermaidEdit';
import { CALLOUTS, codeBlock, exitBlock, exitBox, insertTable, liftListItem, normalizeTables, RICH_COMMANDS, setHeading, sinkListItem, summaryEnter, TABLE_OPS, tableTab, toggleList, toggleQuote, type RichTableOp } from '../../lib/rich/commands';
import { markdownFragment, parseMarkdown, serializeMarkdown, type RichSource } from '../../lib/rich/markdown';
import { richSchema as S } from '../../lib/rich/schema';
import { SLASH } from '../editor/completions';
import { CODE_LANGS } from '../editor/parts';
import { diagramEditing } from './diagramEdit';

const SAFE_URL = /^(https?:|mailto:)/i;

/** The link around a collapsed cursor: its range and address. */
function linkAround(state: EditorState): { from: number; to: number; href: string } | null {
  const { selection } = state;
  if (!selection.empty) return null;
  const $p = selection.$from;
  const mark = [...($p.nodeAfter?.marks ?? []), ...($p.nodeBefore?.marks ?? [])].find((m) => m.type === S.marks.link);
  if (!mark) return null;
  const start = $p.start(), pos = $p.pos;
  let runFrom = -1, runTo = -1;
  let found: { from: number; to: number } | null = null;
  const check = () => { if (!found && runFrom >= 0 && runFrom <= pos && runTo >= pos) found = { from: runFrom, to: runTo }; };
  $p.parent.forEach((child, offset) => {
    const a = start + offset, b = a + child.nodeSize;
    if (child.marks.some((m) => m.eq(mark))) { if (runFrom < 0 || a !== runTo) { check(); runFrom = a; } runTo = b; }
    else { check(); runFrom = -1; }
  });
  check();
  const f = found as { from: number; to: number } | null;
  return f ? { ...f, href: mark.attrs.href as string } : null;
}

export interface RichHandle {
  /** Runs a toolbar command; false when rich text has no such command. */
  run: (id: string) => boolean;
  insertTable: (cols: number, rows: number) => void;
  tableOp: (op: RichTableOp) => boolean;
  codeBlock: (lang: string) => void;
  /** Replaces the whole text. */
  setText: (text: string) => void;
  focus: () => void;
  /** Uploads files and links them at the cursor. */
  upload: (files: File[]) => void;
}

/** One suggestion for @, #, ! or [[: the text it inserts (as a link to `link` when given) and a description. */
export interface RichSuggestion { insert: string; label: string; detail?: string; link?: string }

/** What the editor asks the wiki for: suggestions, uploads and how to show images. */
export interface RichData {
  people: (query: string) => Promise<RichSuggestion[]>;
  issues: (query: string) => Promise<RichSuggestion[]>;
  mergeRequests: (query: string) => Promise<RichSuggestion[]>;
  pages: (query: string) => RichSuggestion[];
  /** Uploads a file; the address to link, and whether it is an image. */
  upload: (file: File) => Promise<{ url: string; image: boolean; name: string }>;
  /** The address to show an image from (wiki uploads are relative). */
  imageSrc: (src: string) => string;
  notify: (msg: string) => void;
}

interface Props {
  initial: string;
  onChange: (text: string) => void;
  data: RichData;
  placeholder: string;
  label: string;
  id?: string;
  autoFocus?: boolean;
  onSave?: () => void;
}

/* ---------- task items: a real checkbox ---------- */

class ListItemView implements NodeView {
  dom: HTMLElement;
  contentDOM: HTMLElement;
  box: HTMLInputElement | null = null;
  constructor(private node: Node, view: EditorView, getPos: () => number | undefined) {
    this.dom = document.createElement('li');
    if (node.attrs.checked !== null) {
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.className = 'task';
      box.contentEditable = 'false';
      box.setAttribute('aria-label', 'Task');
      box.addEventListener('mousedown', (e) => e.preventDefault());
      box.addEventListener('click', (e) => {
        e.preventDefault();
        const pos = getPos();
        if (pos === undefined) return;
        view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, { ...this.node.attrs, checked: !this.node.attrs.checked }));
      });
      this.box = box;
      this.dom.appendChild(box);
    }
    this.contentDOM = document.createElement('div');
    this.contentDOM.className = 'tt';
    this.dom.appendChild(this.contentDOM);
    this.sync();
  }
  private sync() {
    const c = this.node.attrs.checked;
    this.dom.className = c === null ? '' : `task${c ? ' done' : ''}`;
    if (this.box) this.box.checked = Boolean(c);
  }
  update(node: Node) {
    if (node.type !== this.node.type || (node.attrs.checked === null) !== (this.node.attrs.checked === null)) return false;
    this.node = node;
    this.sync();
    return true;
  }
  stopEvent(e: Event) { return e.target === this.box; }
  ignoreMutation(m: MutationRecord | { type: 'selection'; target: globalThis.Node }) { return m.target === this.box; }
}

/* ---------- callouts: a menu to change the kind ---------- */

const CALLOUT_LABEL: Record<string, string> = { note: 'ⓘ Note', tip: '✦ Tip', important: '❖ Important', warning: '⚠ Warning', caution: '⛔ Caution' };

/* ---------- paste or drop files: uploaded, then linked where they landed ---------- */

const uploadName = (f: File) => f.name || 'file';

function uploadFiles(view: EditorView, files: File[], at: number | null, data: () => RichData) {
  const holders = files.map((f) => S.nodes.image.create({ src: '', alt: `Uploading ${uploadName(f)}…` }));
  let tr = view.state.tr;
  if (at !== null) tr = tr.setSelection(TextSelection.near(tr.doc.resolve(at)));
  tr = tr.replaceSelectionWith(holders[0], false);
  for (const h of holders.slice(1)) tr = tr.insert(tr.selection.to, [S.nodes.hard_break.create(), h]);
  view.dispatch(tr.scrollIntoView());
  files.forEach((f, i) => {
    const alt = holders[i].attrs.alt;
    const done = (r: { url: string; image: boolean; name: string } | null) => {
      if (view.isDestroyed) return;
      let pos: number | undefined;
      view.state.doc.descendants((n, p) => {
        if (pos === undefined && n.type === S.nodes.image && !n.attrs.src && n.attrs.alt === alt) pos = p;
        return pos === undefined;
      });
      if (pos === undefined) return; // removed meanwhile
      const node = view.state.doc.nodeAt(pos)!;
      const tr2 = !r
        ? view.state.tr.delete(pos, pos + node.nodeSize)
        : r.image
          ? view.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, src: r.url, alt: r.name.replace(/\.[a-z0-9]+$/i, '') })
          : view.state.tr.replaceWith(pos, pos + node.nodeSize, S.text(r.name, [S.marks.link.create({ href: r.url })]));
      view.dispatch(tr2);
    };
    data().upload(f).then(done, (e: Error) => { done(null); data().notify(`Couldn't upload ${f.name || 'the file'}: ${e.message}`); });
  });
}

/** Files from a paste or a drop. A paste that also holds text keeps the text (office apps add a picture of the selection). */
function filesToUpload(dt: DataTransfer | null, paste: boolean): File[] {
  const files = [...(dt?.files ?? [])];
  if (!dt || !files.length) return [];
  if (paste && [...dt.types].some((t) => t === 'text/plain' || t === 'text/html')) return [];
  return files;
}

/* ---------- images: wiki uploads are shown from the wiki ---------- */

class ImageView implements NodeView {
  dom: HTMLElement;
  private img: HTMLImageElement;
  constructor(private node: Node, imageSrc: (src: string) => string) {
    this.dom = document.createElement('span');
    this.dom.className = 'rich-img';
    this.img = document.createElement('img');
    this.img.alt = node.attrs.alt;
    if (node.attrs.title) this.img.title = node.attrs.title;
    this.dom.append(this.img);
    const src: string = node.attrs.src;
    if (!src && /^Uploading /.test(node.attrs.alt)) {
      // A pasted or dropped file on its way to GitLab.
      this.img.remove();
      this.dom.classList.add('rich-uploading');
      this.dom.textContent = node.attrs.alt;
      return;
    }
    const url = imageSrc(src);
    if (/^(https?:|data:image\/|blob:)/i.test(url)) this.img.src = url;
  }
  update(node: Node) {
    return node.type === this.node.type && node.attrs.src === this.node.attrs.src && node.attrs.alt === this.node.attrs.alt;
  }
  selectNode() { this.dom.classList.add('ProseMirror-selectednode'); }
  deselectNode() { this.dom.classList.remove('ProseMirror-selectednode'); }
  ignoreMutation() { return true; }
}

/* ---------- math: drawn with KaTeX; inline math is edited in a small box ---------- */

class MathInlineView implements NodeView {
  dom: HTMLElement;
  private input: HTMLInputElement | null = null;
  constructor(private node: Node, private view: EditorView, private getPos: () => number | undefined) {
    this.dom = document.createElement('span');
    this.dom.className = 'rich-math';
    this.dom.title = 'Inline math. Double-click to edit.';
    this.dom.addEventListener('dblclick', () => this.edit());
    this.draw();
  }
  private draw() {
    this.dom.innerHTML = renderMath(this.node.attrs.tex || ' ', false);
  }
  private edit() {
    if (this.input) return;
    const i = document.createElement('input');
    i.className = 'rich-math-input';
    i.value = this.node.attrs.tex;
    i.setAttribute('aria-label', 'LaTeX');
    i.size = Math.max(6, i.value.length + 1);
    const done = (save: boolean) => {
      if (!this.input) return;
      this.input = null;
      const pos = this.getPos();
      if (save && pos !== undefined && i.value !== this.node.attrs.tex) this.view.dispatch(this.view.state.tr.setNodeMarkup(pos, undefined, { tex: i.value }));
      else this.draw();
      this.view.focus();
    };
    i.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); done(true); }
      if (e.key === 'Escape') { e.preventDefault(); done(false); }
    });
    i.addEventListener('input', () => { i.size = Math.max(6, i.value.length + 1); });
    i.addEventListener('blur', () => done(true));
    this.input = i;
    this.dom.replaceChildren(i);
    i.focus();
    i.select();
  }
  update(node: Node) {
    if (node.type !== this.node.type) return false;
    this.node = node;
    if (!this.input) this.draw();
    return true;
  }
  selectNode() { this.dom.classList.add('ProseMirror-selectednode'); }
  deselectNode() { this.dom.classList.remove('ProseMirror-selectednode'); }
  stopEvent(e: Event) { return e.target === this.input; }
  ignoreMutation() { return true; }
}

const MATH_BLOCK = /^\s*\$\$\s*\n([\s\S]*?)\n\s*\$\$\s*$/;

/** A Markdown block: shown as text; a $$ math block is drawn above its source, which shows while the cursor is in it. */
class RawView implements NodeView {
  dom: HTMLElement;
  contentDOM: HTMLElement;
  private math: HTMLElement;
  constructor(private node: Node, view: EditorView, getPos: () => number | undefined) {
    this.dom = document.createElement('div');
    this.dom.className = 'rich-rawbox';
    this.math = document.createElement('div');
    this.math.className = 'rich-math-block';
    this.math.contentEditable = 'false';
    this.math.title = 'Double-click to edit the LaTeX';
    this.math.addEventListener('dblclick', () => {
      const pos = getPos();
      if (pos === undefined) return;
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos + 1 + this.node.content.size)));
      view.focus();
    });
    const pre = document.createElement('pre');
    pre.className = 'rich-raw';
    pre.title = 'Markdown that rich text can’t show. It is saved exactly as written.';
    this.contentDOM = pre;
    this.dom.append(this.math, pre);
    this.sync();
  }
  private sync() {
    const m = MATH_BLOCK.exec(this.node.textContent);
    this.dom.classList.toggle('is-math', !!m);
    this.math.hidden = !m;
    if (m) this.math.innerHTML = renderMath(m[1], true);
  }
  update(node: Node) {
    if (node.type !== this.node.type) return false;
    const changed = node.textContent !== this.node.textContent;
    this.node = node;
    if (changed) this.sync();
    return true;
  }
  stopEvent(e: Event) { return this.math.contains(e.target as globalThis.Node); }
  ignoreMutation(m: MutationRecord | { type: 'selection'; target: globalThis.Node }) { return !this.contentDOM.contains(m.target); }
}

class CalloutView implements NodeView {
  dom: HTMLElement;
  contentDOM: HTMLElement;
  private pick: HTMLSelectElement;
  constructor(private node: Node, view: EditorView, getPos: () => number | undefined) {
    this.dom = document.createElement('div');
    const head = document.createElement('div');
    head.className = 'alert-t';
    head.contentEditable = 'false';
    this.pick = document.createElement('select');
    this.pick.setAttribute('aria-label', 'Callout kind');
    this.pick.title = 'Change the kind of callout';
    for (const k of CALLOUTS) { const o = document.createElement('option'); o.value = k; o.textContent = CALLOUT_LABEL[k]; this.pick.appendChild(o); }
    this.pick.addEventListener('change', () => {
      const pos = getPos();
      if (pos !== undefined) view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, { ...this.node.attrs, kind: this.pick.value }));
      view.focus();
    });
    head.appendChild(this.pick);
    this.contentDOM = document.createElement('div');
    this.contentDOM.className = 'alert-body';
    this.dom.append(head, this.contentDOM);
    this.sync();
  }
  private sync() { this.dom.className = `alert alert-${this.node.attrs.kind}`; this.pick.value = this.node.attrs.kind; }
  update(node: Node) { if (node.type !== this.node.type) return false; this.node = node; this.sync(); return true; }
  stopEvent(e: Event) { return e.target === this.pick; }
  ignoreMutation(m: MutationRecord | { type: 'selection'; target: globalThis.Node }) { return !this.contentDOM.contains(m.target); }
}

/* ---------- code blocks: a language menu; Mermaid diagrams shown as their drawing, code beside it while editing ---------- */

const isDiagram = (n: Node | null | undefined) => !!n && n.type === S.nodes.code_block && (n.attrs.language === 'mermaid' || n.attrs.language === 'math');

/** The Mermaid code block holding the cursor, if any. */
function diagramAt(state: EditorState): { pos: number; node: Node } | null {
  const { $from } = state.selection;
  for (let d = $from.depth; d > 0; d--) if (isDiagram($from.node(d))) return { pos: $from.before(d), node: $from.node(d) };
  return null;
}

/** Leaves the diagram's code: the cursor goes to the start of what follows (a new paragraph at the end of the doc). */
const leaveDiagram: Command = (state, dispatch) => {
  const at = diagramAt(state);
  if (!at) return false;
  if (dispatch) {
    const after = at.pos + at.node.nodeSize;
    const tr = state.tr;
    if (after >= tr.doc.content.size || !tr.doc.resolve(after).nodeAfter?.isTextblock) tr.insert(after, S.nodes.paragraph.create());
    dispatch(tr.setSelection(TextSelection.create(tr.doc, after + 1)).scrollIntoView());
  }
  return true;
};

const MERMAID_KW = /^(\s*)(flowchart|graph|sequenceDiagram|stateDiagram(?:-v2)?|erDiagram|classDiagram|timeline|architecture-beta|C4\w+|gantt|pie|mindmap|gitGraph|journey|participant|actor|subgraph|end|loop|alt|else|opt|par|and|critical|break|rect|note|Note|title|section|direction|classDef|class|style|linkStyle|click|state|group|service|junction|Person(?:_Ext)?|System(?:_Ext|Db|Queue)?(?:_Ext)?|Container(?:Db|Queue)?(?:_Ext)?|Component(?:Db|Queue)?(?:_Ext)?|Boundary|Enterprise_Boundary|System_Boundary|Container_Boundary|Rel\w*)\b/;

/** Marks the diagram holding the cursor as being edited, and colours Mermaid keywords, labels and comments. */
const diagramKey = new PluginKey<DecorationSet>('arch-diagrams');
function diagramsPlugin() {
  const syntax = (doc: Node) => {
    const decos: Decoration[] = [];
    doc.descendants((node, pos) => {
      if (!isDiagram(node)) return !node.isTextblock;
      let at = pos + 1;
      for (const line of node.textContent.split('\n')) {
        const c = line.indexOf('%%');
        if (c >= 0) decos.push(Decoration.inline(at + c, at + line.length, { class: 'mk-c' }));
        const code = c >= 0 ? line.slice(0, c) : line;
        const k = MERMAID_KW.exec(code);
        if (k) decos.push(Decoration.inline(at + k[1].length, at + k[1].length + k[2].length, { class: 'mk-k' }));
        const colon = code.indexOf(':');
        if (colon >= 0 && colon < code.length - 1 && !/^\s*\w+:[LRTB]\b/.test(code)) decos.push(Decoration.inline(at + colon + 1, at + code.length, { class: 'mk-s' }));
        const quoted = /"[^"]*"/g;
        for (const q of code.matchAll(quoted)) decos.push(Decoration.inline(at + q.index!, at + q.index! + q[0].length, { class: 'mk-s' }));
        at += line.length + 1;
      }
      return false;
    });
    return DecorationSet.create(doc, decos);
  };
  return new Plugin<DecorationSet>({
    key: diagramKey,
    state: { init: (_c, s) => syntax(s.doc), apply: (tr, old, _o, s) => (tr.docChanged ? syntax(s.doc) : old) },
    props: {
      decorations: (s) => {
        const base = diagramKey.getState(s)!;
        const at = diagramAt(s);
        return at ? base.add(s.doc, [Decoration.node(at.pos, at.pos + at.node.nodeSize, {}, { diagramEdit: true })]) : base;
      },
    },
  });
}

class CodeBlockView implements NodeView {
  dom: HTMLElement;
  contentDOM: HTMLElement;
  private pick: HTMLSelectElement;
  private kind: HTMLElement;
  private edit!: HTMLButtonElement;
  private gutter: HTMLElement;
  private errLine: HTMLElement;
  private diagram: HTMLElement;
  private timer = 0;
  private editing = false;
  private lines = 0;
  private clicks: ReturnType<typeof diagramEditing>;
  constructor(private node: Node, private view: EditorView, private getPos: () => number | undefined, decorations: readonly Decoration[], notify: (msg: string) => void) {
    this.dom = document.createElement('div');
    this.dom.className = 'rich-codeblock';
    const head = document.createElement('div');
    head.className = 'rich-code-h';
    head.contentEditable = 'false';
    this.kind = document.createElement('span');
    this.kind.className = 'rich-dg-kind';
    this.pick = document.createElement('select');
    this.pick.setAttribute('aria-label', 'Code language');
    this.pick.addEventListener('change', () => {
      const pos = getPos();
      if (pos !== undefined) view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, { ...this.node.attrs, language: this.pick.value === 'plaintext' ? '' : this.pick.value }));
      view.focus();
    });
    const spacer = document.createElement('span');
    spacer.className = 'sp';
    const edit = this.button('✎ Edit diagram', 'ghost xs rich-dg-edit', () => this.startEditing());
    this.edit = edit;
    const done = this.button('Done', 'primary xs rich-dg-done', () => { leaveDiagram(view.state, view.dispatch); view.focus(); });
    head.append(this.kind, this.pick, spacer, edit, done);
    const body = document.createElement('div');
    body.className = 'rich-code-body';
    const src = document.createElement('div');
    src.className = 'rich-code-src';
    this.gutter = document.createElement('div');
    this.gutter.className = 'rich-gutter';
    this.gutter.contentEditable = 'false';
    this.errLine = document.createElement('div');
    this.errLine.className = 'rich-err-line';
    this.errLine.contentEditable = 'false';
    this.errLine.hidden = true;
    const pre = document.createElement('pre');
    pre.className = 'rich-code';
    this.contentDOM = document.createElement('code');
    pre.appendChild(this.contentDOM);
    src.append(this.gutter, this.errLine, pre);
    this.diagram = document.createElement('div');
    this.diagram.className = 'rich-diagram';
    this.diagram.contentEditable = 'false';
    this.diagram.title = 'Double-click to edit';
    this.diagram.addEventListener('dblclick', () => this.startEditing());
    // Flowcharts and sequence diagrams: click a box, an arrow, a participant or a message to change it.
    this.clicks = diagramEditing(this.diagram, {
      src: () => this.node.textContent,
      apply: (next) => {
        const pos = this.getPos();
        if (pos === undefined) return;
        this.view.dispatch(this.view.state.tr.insertText(next, pos + 1, pos + 1 + this.node.content.size));
      },
      notify: (msg) => notify(msg),
    });
    this.diagram.addEventListener('diagram-drawn', () => this.clicks.drawn());
    this.diagram.addEventListener('diagram-error', (e) => this.markError((e as CustomEvent<{ line?: number }>).detail.line));
    body.append(src, this.diagram);
    this.dom.append(head, body);
    this.editing = decorations.some((d) => (d.spec as { diagramEdit?: boolean }).diagramEdit);
    this.sync(true);
  }
  private button(label: string, cls: string, onClick: () => void) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = cls;
    b.textContent = label;
    b.addEventListener('mousedown', (e) => e.preventDefault());
    b.addEventListener('click', onClick);
    return b;
  }
  /** Puts the cursor at the end of the diagram's code, which opens it beside the drawing. */
  private startEditing() {
    const pos = this.getPos();
    if (pos === undefined) return;
    const { state } = this.view;
    this.view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, pos + 1 + this.node.content.size)).scrollIntoView());
    this.view.focus();
  }
  private markError(line?: number) {
    if (!line) { this.errLine.hidden = true; return; }
    const cs = getComputedStyle(this.contentDOM);
    const lh = parseFloat(cs.lineHeight) || 20;
    const top = (this.contentDOM.parentElement?.offsetTop ?? 0) + parseFloat(getComputedStyle(this.contentDOM.parentElement!).paddingTop || '0');
    this.errLine.style.top = `${top + (line - 1) * lh}px`;
    this.errLine.style.height = `${lh}px`;
    this.errLine.title = `Line ${line}`;
    this.errLine.hidden = false;
  }
  private sync(force = false, before?: Node) {
    const lang = this.node.attrs.language || 'plaintext';
    const langs = CODE_LANGS.includes(lang) || lang === 'mermaid' || lang === 'math' ? [...CODE_LANGS, 'mermaid', 'math'] : [...CODE_LANGS, 'mermaid', 'math', lang];
    if (this.pick.options.length !== langs.length) {
      this.pick.replaceChildren(...langs.map((l) => { const o = document.createElement('option'); o.value = l; o.textContent = l; return o; }));
    }
    this.pick.value = lang;
    const mermaid = lang === 'mermaid' || lang === 'math';
    const math = lang === 'math';
    const text = this.node.textContent;
    this.dom.classList.toggle('rich-mermaid', mermaid);
    this.dom.classList.toggle('rich-mathblock', math);
    this.dom.classList.toggle('editing', mermaid && this.editing);
    this.kind.textContent = math ? 'Math' : mermaid ? `${diagramKind(text)} · Mermaid` : '';
    this.edit.textContent = math ? '✎ Edit math' : '✎ Edit diagram';
    this.diagram.title = math ? 'Double-click to edit' : mermaid && diagramType(text)
      ? 'Click a box, an arrow, a participant or a message to change it; double-click elsewhere for the code'
      : 'Double-click to edit';
    this.diagram.hidden = !mermaid;
    if (mermaid) {
      const n = text.split('\n').length;
      if (this.lines !== n) { this.lines = n; this.gutter.textContent = Array.from({ length: n }, (_, i) => i + 1).join('\n'); }
    }
    if (mermaid && (force || !before || before.textContent !== text || before.attrs.language !== 'mermaid')) {
      clearTimeout(this.timer);
      this.timer = window.setTimeout(() => this.draw(), force ? 0 : 400);
    }
  }
  /** renderDiagrams draws a fresh `[data-diagram]` block; the last good drawing stays while the source is broken. */
  private draw() {
    if (this.node.attrs.language === 'math') {
      const box = document.createElement('div');
      box.className = 'math-block';
      box.innerHTML = renderMath(this.node.textContent || ' ', true);
      this.diagram.replaceChildren(box);
      this.errLine.hidden = true;
      return;
    }
    const block = document.createElement('div');
    block.className = 'code diagram';
    block.dataset.diagram = 'mermaid';
    const out = document.createElement('div');
    out.className = 'diagram-out';
    const pre = document.createElement('pre');
    pre.hidden = true;
    pre.textContent = this.node.textContent;
    block.append(out, pre);
    this.diagram.replaceChildren(block);
    this.errLine.hidden = true;
    renderDiagrams(this.diagram);
  }
  update(node: Node, decorations: readonly Decoration[]) {
    if (node.type !== this.node.type) return false;
    const before = this.node;
    this.node = node;
    this.editing = decorations.some((d) => (d.spec as { diagramEdit?: boolean }).diagramEdit);
    this.sync(false, before);
    return true;
  }
  stopEvent(e: Event) { return !this.contentDOM.contains(e.target as globalThis.Node); }
  ignoreMutation(m: MutationRecord | { type: 'selection'; target: globalThis.Node }) { return !this.contentDOM.contains(m.target); }
  destroy() { clearTimeout(this.timer); this.clicks.destroy(); }
}

/* ---------- Markdown shortcuts while typing ---------- */

function markRule(re: RegExp, type: MarkType) {
  return new InputRule(re, (state, match, start, end) => {
    const inner = match[2];
    const lead = match[1] ?? '';
    const from = start + lead.length;
    if (state.doc.rangeHasMark(from, end, S.marks.code)) return null;
    const tr = state.tr.replaceWith(from, end, S.text(inner, [...state.doc.resolve(from).marks(), type.create()]));
    tr.removeStoredMark(type);
    return tr;
  });
}

const taskRule = new InputRule(/^\[( |x|X)?\]\s$/, (state, match, start, end) => {
  const checked = (match[1] ?? ' ').toLowerCase() === 'x';
  const $start = state.doc.resolve(start);
  const item = $start.depth >= 2 ? $start.node(-1) : null;
  if (item && item.type === S.nodes.list_item && $start.index(-1) === 0) {
    const tr = state.tr.delete(start, end);
    tr.setNodeMarkup($start.before(-1), undefined, { ...item.attrs, checked });
    return tr;
  }
  const tr = state.tr.delete(start, end);
  const $from = tr.doc.resolve(start);
  const range = $from.blockRange();
  if (!range) return null;
  const list = S.nodes.bullet_list.create(null, S.nodes.list_item.create({ checked }, $from.parent.copy($from.parent.content)));
  tr.replaceWith(range.start, range.end, list);
  tr.setSelection(TextSelection.near(tr.doc.resolve(range.start + 3)));
  return tr;
});

const rules = inputRules({
  rules: [
    textblockTypeInputRule(/^(#{1,6})\s$/, S.nodes.heading, (m) => ({ level: m[1].length })),
    wrappingInputRule(/^\s*>\s$/, S.nodes.blockquote),
    taskRule,
    wrappingInputRule(/^\s*[-+*]\s$/, S.nodes.bullet_list),
    wrappingInputRule(/^(\d+)\.\s$/, S.nodes.ordered_list, (m) => ({ order: Number(m[1]) }), (m, n) => n.childCount + n.attrs.order === Number(m[1])),
    textblockTypeInputRule(/^```([\w-]*)\s$/, S.nodes.code_block, (m) => ({ language: m[1] })),
    new InputRule(/^(?:---|___|\*\*\*)\s$/, (state, _m, start) => {
      const $s = state.doc.resolve(start);
      if ($s.parent.type !== S.nodes.paragraph || $s.depth !== 1) return null;
      const tr = state.tr.replaceWith($s.before(), $s.after(), [S.nodes.horizontal_rule.create(), S.nodes.paragraph.create()]);
      return tr.setSelection(TextSelection.near(tr.doc.resolve($s.before() + 2)));
    }),
    markRule(/(^|[^*])\*\*([^*\s](?:[^*]*[^*\s])?)\*\*$/, S.marks.strong),
    markRule(/(^|[^_\w])__([^_\s](?:[^_]*[^_\s])?)__$/, S.marks.strong),
    markRule(/(^|[^*\w])\*([^*\s](?:[^*]*[^*\s])?)\*$/, S.marks.em),
    markRule(/(^|[^_\w])_([^_\s](?:[^_]*[^_\s])?)_$/, S.marks.em),
    markRule(/(^|[^~])~~([^~\s](?:[^~]*[^~\s])?)~~$/, S.marks.strike),
    markRule(/(^|[^`])`([^`]+)`$/, S.marks.code),
  ],
});

/* ---------- @mentions and #refs as chips ---------- */

const chipsKey = new PluginKey<DecorationSet>('wiki-chips');
function chips() {
  const build = (doc: Node) => {
    const decos: Decoration[] = [];
    doc.descendants((node, pos, parent) => {
      if (parent?.type.spec.code) return false;
      if (!node.isText || node.marks.some((m) => m.type === S.marks.code || m.type === S.marks.link)) return true;
      const t = node.text!;
      for (const m of t.matchAll(/(^|[\s(])@([\w][\w.-]*[\w]|[\w])/g)) {
        const from = pos + m.index! + m[1].length;
        decos.push(Decoration.inline(from, from + m[2].length + 1, { class: 'ref mention' }));
      }
      for (const m of t.matchAll(/(^|[\s(])((?:[\w.-]+\/)+[\w.-]+)?([#!])(\d+)\b/g)) {
        const from = pos + m.index! + m[1].length;
        decos.push(Decoration.inline(from, from + (m[2] ?? '').length + 1 + m[4].length, { class: m[3] === '!' ? 'ref mr' : 'ref' }));
      }
      for (const m of t.matchAll(/\[\[[^[\]\n]+\]\]/g)) {
        decos.push(Decoration.inline(pos + m.index!, pos + m.index! + m[0].length, { class: 'ref wl' }));
      }
      return false;
    });
    return DecorationSet.create(doc, decos);
  };
  return new Plugin<DecorationSet>({
    key: chipsKey,
    state: {
      init: (_c, s) => build(s.doc),
      apply: (tr, old, _o, s) => (tr.docChanged ? build(s.doc) : old),
    },
    props: { decorations: (s) => chipsKey.getState(s) },
  });
}

/* ---------- suggestions: / blocks, @ people, # issues, ! merge requests, [[ pages ---------- */

interface Match { kind: '@' | '#' | '!' | '[[' | '/'; query: string; from: number; to: number }
function matchAt(state: EditorState): Match | null {
  const { selection } = state;
  if (!selection.empty || selection.$from.parent.type.spec.code) return null;
  const $p = selection.$from;
  const before = $p.parent.textBetween(0, $p.parentOffset, undefined, '￼');
  const to = $p.pos;
  let m = /(?:^|[\s(])@([\w.-]*)$/.exec(before);
  if (m) return { kind: '@', query: m[1], from: to - m[1].length - 1, to };
  m = /(?:^|[\s(])#(\w*)$/.exec(before);
  if (m) return { kind: '#', query: m[1], from: to - m[1].length - 1, to };
  m = /(?:^|[\s(])!(\w*)$/.exec(before);
  if (m) return { kind: '!', query: m[1], from: to - m[1].length - 1, to };
  m = /\[\[([^[\]\n]*)$/.exec(before);
  if (m) return { kind: '[[', query: m[1], from: to - m[1].length - 2, to };
  m = /^\/([\w ]*)$/.exec(before);
  if (m && $p.parent.type === S.nodes.paragraph && $p.parent.textContent.trim() === before.trim()) return { kind: '/', query: m[1], from: to - m[1].length - 1, to };
  return null;
}

interface Choice { key: string; label: string; detail?: string; group?: string; preview?: string; apply: (view: EditorView, m: Match) => void }

/** A diagram template drawn beside the `/` list. */
function DiagramPreview({ src, label, hint }: { src: string; label: string; hint?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const block = document.createElement('div');
    block.className = 'code diagram';
    block.dataset.diagram = 'mermaid';
    const out = document.createElement('div');
    out.className = 'diagram-out';
    const pre = document.createElement('pre');
    pre.hidden = true;
    pre.textContent = src;
    block.append(out, pre);
    el.replaceChildren(block);
    renderDiagrams(el);
  }, [src]);
  return (
    <div className="rich-suggest-prev" aria-hidden>
      <b>{label}</b>
      {hint && <span className="det">{hint}. Inserted as an example you change.</span>}
      <div className="pic" ref={ref} />
    </div>
  );
}

/* ---------- paste ---------- */

/** Drops what Word and other office apps add around the content. */
const cleanHtml = (html: string) =>
  html
    .replace(/<!--\[if[\s\S]*?<!\[endif\]-->/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(style|meta|link|xml|o:p)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<\/?o:p>/gi, '');

/** Tab-separated lines (copied from a spreadsheet as text) become a table. */
function tsvTable(text: string): Node | null {
  const lines = text.replace(/\r\n?/g, '\n').replace(/\n+$/, '').split('\n');
  if (lines.length < 2 || !lines.every((l) => l.includes('\t'))) return null;
  const rows = lines.map((l) => l.split('\t'));
  const width = Math.max(...rows.map((r) => r.length));
  return S.nodes.table.create(null, rows.map((r, i) => S.nodes.table_row.create(null, Array.from({ length: width }, (_, c) =>
    (i ? S.nodes.table_cell : S.nodes.table_header).create(null, S.nodes.paragraph.create(null, r[c]?.trim() ? S.text(r[c].trim()) : null))))));
}

/* ---------- the editor ---------- */

/** Where an overlay goes, in the host's scrolled coordinates. */
type At = { top: number; left: number };
interface Geo { tableBar: At | null; pop: At | null; around: { from: number; to: number; href: string; at: At } | null }
const NO_GEO: Geo = { tableBar: null, pop: null, around: null };

/** Where the overlays go for the editor's current state. Measured after each update, never during render. */
function measure(v: EditorView, host: HTMLElement, match: Match | null, hasLink: boolean): Geo {
  const hostBox = host.getBoundingClientRect();
  const at = (pos: number): At | null => {
    try {
      const c = v.coordsAtPos(pos);
      return { left: c.left - hostBox.left + host.scrollLeft, top: c.bottom - hostBox.top + host.scrollTop };
    } catch { return null; }
  };
  let tableBar: At | null = null;
  if (isInTable(v.state)) {
    const $f = v.state.selection.$from;
    for (let d = $f.depth; d > 0; d--) {
      if ($f.node(d).type === S.nodes.table) {
        const dom = v.nodeDOM($f.before(d)) as HTMLElement | null;
        const box = (dom?.closest?.('.tableWrapper') ?? dom)?.getBoundingClientRect();
        if (box) tableBar = { top: Math.max(0, box.top - hostBox.top + host.scrollTop - 35), left: box.left - hostBox.left };
        break;
      }
    }
  }
  const pop = match ? at(match.from) : null;
  const l = !hasLink && !pop ? linkAround(v.state) : null;
  const lAt = l ? at(l.from) : null;
  return { tableBar, pop, around: l && lAt ? { ...l, at: lAt } : null };
}

function TableButton({ o, label, title, onOp }: { o: RichTableOp; label: string; title: string; onOp: (o: RichTableOp) => void }) {
  return <button type="button" className="tb" title={title} aria-label={title} data-op={o} onMouseDown={(e: MouseEvent) => { e.preventDefault(); onOp(o); }}>{label}</button>;
}

const RichEditor = forwardRef<RichHandle, Props>(function RichEditor(p, ref) {
  const host = useRef<HTMLDivElement>(null);
  const mount = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const source = useRef<RichSource | undefined>(undefined);
  const latest = useRef(p);
  useLayoutEffect(() => { latest.current = p; });
  const [match, setMatch] = useState<Match | null>(null);
  const [choices, setChoices] = useState<Choice[]>([]);
  const [active, setActive] = useState(0);
  const [link, setLink] = useState<{ from: number; to: number; href: string; at: At } | null>(null);
  const [geo, setGeo] = useState<Geo>(NO_GEO);
  const suggest = useRef({ match, choices, active, link: false });
  useLayoutEffect(() => { suggest.current = { match, choices, active, link: !!link }; });
  const dismissed = useRef<number | null>(null);
  const request = useRef(0);

  const relayout = (m: Match | null, hasLink: boolean) => {
    const v = view.current, h = host.current;
    setGeo(v && h ? measure(v, h, m, hasLink) : NO_GEO);
  };

  /** Loads the suggestions for a match (people, issues and merge requests may come from GitLab). */
  const loadChoices = (m: Match | null) => {
    const n = ++request.current;
    if (!m) { setChoices([]); return; }
    const q = m.query.toLowerCase();
    const replace = (text: string) => (vw: EditorView, mm: Match) => vw.dispatch(vw.state.tr.insertText(text, mm.from, mm.to).scrollIntoView());
    const d = latest.current.data;
    const show = (list: Choice[]) => { if (n === request.current) { setChoices(list); setActive(0); } };
    const from = (items: Promise<RichSuggestion[]> | RichSuggestion[]) => Promise.resolve(items).then(
      (list) => show(list.slice(0, 8).map((u) => ({
        key: u.link ?? u.insert, label: u.label, detail: u.detail,
        apply: u.link
          ? (vw: EditorView, mm: Match) => {
            const tr = vw.state.tr.replaceWith(mm.from, mm.to, S.text(u.insert, [S.marks.link.create({ href: u.link })]));
            vw.dispatch(tr.removeStoredMark(S.marks.link).insertText(' ').scrollIntoView());
          }
          : replace(u.insert),
      }))),
      () => show([]),
    );
    if (m.kind === '@') from(d.people(m.query));
    else if (m.kind === '#') from(d.issues(m.query));
    else if (m.kind === '!') from(d.mergeRequests(m.query));
    else if (m.kind === '[[') from(d.pages(m.query));
    else {
      show(SLASH.filter((s) => RICH_COMMANDS[s.id] && (!q || s.label.toLowerCase().includes(q) || s.id.toLowerCase().startsWith(q) || (s.group ?? '').toLowerCase().startsWith(q))).map((s) => ({
        key: s.id, label: s.label, detail: s.detail, group: s.group, preview: DIAGRAMS.find((t) => t.id === s.id)?.src,
        apply: (vw, mm) => { vw.dispatch(vw.state.tr.delete(mm.from, mm.to)); RICH_COMMANDS[s.id](vw.state, vw.dispatch, vw); },
      })));
    }
  };

  const closeSuggestions = () => { setMatch(null); loadChoices(null); relayout(null, suggest.current.link); };

  const pick = (c: Choice) => {
    const v = view.current, m = suggest.current.match;
    if (!v || !m) return;
    c.apply(v, m);
    closeSuggestions();
    v.focus();
  };

  /** Opens the link box: for the link around the cursor, or for the selection. */
  const openLink = () => {
    const v = view.current, h = host.current;
    if (!v || !h) return;
    const { from, to, $from } = v.state.selection;
    const existing = $from.marks().find((m) => m.type === S.marks.link);
    let a = from, b = to;
    if (existing && from === to) {
      const parent = $from.parent, start = $from.start();
      parent.forEach((child, offset) => {
        const s = start + offset, e = s + child.nodeSize;
        if (s <= from && e >= from && child.marks.some((m) => m.eq(existing))) { a = Math.min(a, s); b = Math.max(b, e); }
      });
    }
    const box = h.getBoundingClientRect();
    let at: At = { top: 0, left: 0 };
    try { const c = v.coordsAtPos(a); at = { left: c.left - box.left + h.scrollLeft, top: c.bottom - box.top + h.scrollTop }; } catch { /* keep the corner */ }
    setLink({ from: a, to: b, href: existing?.attrs.href ?? '', at });
    setGeo((g) => ({ ...g, around: null }));
  };
  const closeLink = () => { setLink(null); const v = view.current; if (v) { relayout(suggest.current.match, false); v.focus(); } };
  const applyLink = (href: string) => {
    const v = view.current, l = link;
    setLink(null);
    if (!v || !l) return;
    const url = href.trim() && !/^[a-z][\w+.-]*:|^[#/]/i.test(href.trim()) ? `https://${href.trim()}` : href.trim();
    let tr = v.state.tr.removeMark(l.from, l.to, S.marks.link);
    if (url) {
      if (l.from === l.to) { tr = tr.insertText(url, l.from); tr.addMark(l.from, l.from + url.length, S.marks.link.create({ href: url })); }
      else tr.addMark(l.from, l.to, S.marks.link.create({ href: url }));
    }
    v.dispatch(tr);
    v.focus();
  };

  // The keymap and the view are created once; they call the latest versions of these.
  const actions = useRef({ openLink, pick, closeSuggestions, loadChoices, relayout });
  useLayoutEffect(() => { actions.current = { openLink, pick, closeSuggestions, loadChoices, relayout }; });

  useEffect(() => {
    const keys: Record<string, Command> = {
      'Mod-z': RICH_COMMANDS.undo, 'Mod-Shift-z': RICH_COMMANDS.redo, 'Mod-y': RICH_COMMANDS.redo, Backspace: undoInputRule,
      'Mod-b': toggleMark(S.marks.strong), 'Mod-i': toggleMark(S.marks.em), 'Mod-e': toggleMark(S.marks.code), 'Mod-Shift-x': toggleMark(S.marks.strike),
      'Mod-Shift-8': toggleList('ul'), 'Mod-Shift-7': toggleList('ol'), 'Mod-Shift-9': toggleList('task'), 'Mod-Shift-.': toggleQuote,
      'Mod-k': () => { actions.current.openLink(); return true; },
      Escape: leaveDiagram,
      'Mod-s': () => { latest.current.onSave?.(); return true; },
      'Mod-Enter': chainCommands(exitBlock, exitBox, () => { latest.current.onSave?.(); return true; }),
      'Shift-Enter': chainCommands(exitBlock, (s, d) => { if (d) d(s.tr.replaceSelectionWith(S.nodes.hard_break.create()).scrollIntoView()); return true; }),
      Enter: chainCommands(summaryEnter, newlineInCode, splitListItem(S.nodes.list_item), createParagraphNear, liftEmptyBlock, splitBlock),
      Tab: chainCommands(tableTab(1), sinkListItem(S.nodes.list_item)),
      'Shift-Tab': chainCommands(tableTab(-1), liftListItem(S.nodes.list_item)),
      ...Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((n) => [`Mod-Alt-${n}`, setHeading(n)])),
    };
    const parsed = parseMarkdown(latest.current.initial);
    source.current = parsed.source;
    const state = EditorState.create({
      doc: parsed.doc,
      plugins: [
        new Plugin({
          props: {
            handleKeyDown: (_v, e) => {
              const s = suggest.current;
              if (!s.match || !s.choices.length) return false;
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { setActive((a) => (a + (e.key === 'ArrowDown' ? 1 : -1) + s.choices.length) % s.choices.length); return true; }
              if (e.key === 'Enter' || e.key === 'Tab') { actions.current.pick(s.choices[Math.min(s.active, s.choices.length - 1)]); return true; }
              if (e.key === 'Escape') { dismissed.current = s.match.from; actions.current.closeSuggestions(); return true; }
              return false;
            },
          },
        }),
        rules,
        keymap(keys),
        keymap(baseKeymap),
        history(),
        dropCursor(),
        gapCursor(),
        tableEditing(),
        new Plugin({ appendTransaction: (trs, _o, s) => (trs.some((t) => t.docChanged) ? normalizeTables(s) : null) }),
        chips(),
        diagramsPlugin(),
      ],
    });
    const v = new EditorView(mount.current!, {
      state,
      nodeViews: {
        list_item: (n, vw, gp) => new ListItemView(n, vw, gp),
        callout: (n, vw, gp) => new CalloutView(n, vw, gp),
        code_block: (n, vw, gp, decos) => new CodeBlockView(n, vw, gp, decos, (msg) => latest.current.data.notify(msg)),
        md_raw: (n, vw, gp) => new RawView(n, vw, gp),
        math_inline: (n, vw, gp) => new MathInlineView(n, vw, gp),
        image: (n) => new ImageView(n, (src) => latest.current.data.imageSrc(src)),
      },
      handleClick: (vw, pos, e) => {
        // Ctrl/⌘+click opens a link.
        if (!(e.metaKey || e.ctrlKey)) return false;
        const href = vw.state.doc.resolve(pos).marks().find((m) => m.type === S.marks.link)?.attrs.href;
        if (href && SAFE_URL.test(href)) { window.open(href, '_blank', 'noopener,noreferrer'); return true; }
        return false;
      },
      attributes: (s) => ({
        class: `md rich-ed${s.doc.childCount === 1 && s.doc.firstChild!.type === S.nodes.paragraph && !s.doc.firstChild!.childCount ? ' is-empty' : ''}`,
        'data-placeholder': latest.current.placeholder,
        'aria-label': latest.current.label,
        'aria-multiline': 'true',
        role: 'textbox',
        spellcheck: 'true',
      }),
      transformPastedHTML: cleanHtml,
      handlePaste: (vw, e) => {
        const files = filesToUpload(e.clipboardData, true);
        if (!files.length) return false;
        uploadFiles(vw, files, null, () => latest.current.data);
        return true;
      },
      handleDrop: (vw, e) => {
        const files = filesToUpload((e as DragEvent).dataTransfer, false);
        if (!files.length) return false;
        e.preventDefault();
        const at = vw.posAtCoords({ left: (e as DragEvent).clientX, top: (e as DragEvent).clientY })?.pos ?? null;
        uploadFiles(vw, files, at, () => latest.current.data);
        return true;
      },
      clipboardTextParser: (text, _ctx, plain) => {
        const table = tsvTable(text);
        if (table) return new Slice(Fragment.from(table), 0, 0);
        if (plain) return Slice.maxOpen(Fragment.from(text.split(/\r?\n/).map((l) => S.nodes.paragraph.create(null, l ? S.text(l) : null))));
        return Slice.maxOpen(markdownFragment(text));
      },
      dispatchTransaction: (tr) => {
        const vw = view.current!;
        const next = vw.state.apply(tr);
        vw.updateState(next);
        if (tr.docChanged) latest.current.onChange(serializeMarkdown(next.doc, source.current));
        // Suggestions open while typing, not when the cursor merely moves next to an @ or #.
        const found = matchAt(next);
        const open = suggest.current.match;
        let m = found && (tr.docChanged || (open && open.from === found.from)) ? found : null;
        if (m && dismissed.current === m.from) m = null;
        else dismissed.current = null;
        if (m?.kind !== open?.kind || m?.query !== open?.query || m?.from !== open?.from) {
          setMatch(m);
          actions.current.loadChoices(m);
        }
        actions.current.relayout(m, suggest.current.link);
      },
    });
    view.current = v;
    if (latest.current.autoFocus) v.focus();
    return () => { v.destroy(); view.current = null; };
    // The view is created once; later prop changes reach it through `latest`.
  }, []);

  useImperativeHandle(ref, () => ({
    run: (id) => {
      const v = view.current;
      if (!v) return false;
      if (id === 'link') { actions.current.openLink(); return true; }
      const c = RICH_COMMANDS[id];
      if (!c) return false;
      c(v.state, v.dispatch, v);
      v.focus();
      return true;
    },
    insertTable: (cols, rows) => { const v = view.current; if (v) { insertTable(cols, rows)(v.state, v.dispatch); v.focus(); } },
    tableOp: (op) => { const v = view.current; if (!v) return false; const ok = TABLE_OPS[op](v.state, v.dispatch, v); v.focus(); return ok; },
    codeBlock: (lang) => { const v = view.current; if (v) { codeBlock(lang)(v.state, v.dispatch); v.focus(); } },
    setText: (text) => {
      const v = view.current;
      if (!v) return;
      const parsed = parseMarkdown(text);
      source.current = parsed.source;
      v.updateState(EditorState.create({ doc: parsed.doc, plugins: v.state.plugins }));
      latest.current.onChange(serializeMarkdown(parsed.doc, parsed.source));
    },
    focus: () => view.current?.focus(),
    upload: (files) => { const v = view.current; if (v && files.length) uploadFiles(v, files, null, () => latest.current.data); },
  }));

  const onOp = (o: RichTableOp) => { const vw = view.current; if (vw) { TABLE_OPS[o](vw.state, vw.dispatch, vw); vw.focus(); } };
  const pop = match && choices.length ? geo.pop : null;
  const around = !link && !pop ? geo.around : null;

  return (
    <div className="rich-host" ref={host} id={p.id} onScroll={() => relayout(match, !!link)}>
      <div ref={mount} />
      {geo.tableBar && (
        <div className="rich-table-bar" role="toolbar" aria-label="Table" style={{ top: geo.tableBar.top, left: geo.tableBar.left }}>
          <TableButton onOp={onOp} o="rowAbove" label="↥ Row" title="Insert row above" /><TableButton onOp={onOp} o="rowBelow" label="↧ Row" title="Insert row below" />
          <TableButton onOp={onOp} o="colLeft" label="↤ Col" title="Insert column left" /><TableButton onOp={onOp} o="colRight" label="↦ Col" title="Insert column right" />
          <span className="sep" />
          <TableButton onOp={onOp} o="alignLeft" label="⇤" title="Align column left" /><TableButton onOp={onOp} o="alignCenter" label="⇔" title="Center column" /><TableButton onOp={onOp} o="alignRight" label="⇥" title="Align column right" />
          <span className="sep" />
          <TableButton onOp={onOp} o="rowUp" label="▲" title="Move row up" /><TableButton onOp={onOp} o="rowDown" label="▼" title="Move row down" />
          <TableButton onOp={onOp} o="colBack" label="◀" title="Move column left" /><TableButton onOp={onOp} o="colForward" label="▶" title="Move column right" />
          <TableButton onOp={onOp} o="sortAsc" label="A→Z" title="Sort rows by this column" /><TableButton onOp={onOp} o="sortDesc" label="Z→A" title="Sort rows by this column, descending" />
          <span className="sep" />
          <TableButton onOp={onOp} o="delRow" label="✕ Row" title="Delete row" /><TableButton onOp={onOp} o="delCol" label="✕ Col" title="Delete column" /><TableButton onOp={onOp} o="delTable" label="✕ Table" title="Delete table" />
        </div>
      )}
      {pop && (
        <div className="rich-suggest" style={{ top: pop.top + 4, left: pop.left }}>
          <div className="rich-suggest-list" role="listbox" aria-label="Suggestions">
            {choices.map((c, i) => (
              <div key={c.key} role="option" aria-selected={i === active} className={i === active ? 'on' : ''} onMouseDown={(e) => { e.preventDefault(); pick(c); }} onMouseEnter={() => setActive(i)}>
                <span className="lbl">{c.label}</span>{c.detail && <span className="det">{c.detail}</span>}
              </div>
            ))}
          </div>
          {choices[active]?.preview && <DiagramPreview src={choices[active].preview!} label={choices[active].label} hint={choices[active].detail} />}
        </div>
      )}
      {around && (
        <div className="rich-link-pop" style={{ top: around.at.top + 4, left: around.at.left }} onMouseDown={(e) => e.preventDefault()}>
          {SAFE_URL.test(around.href)
            ? <a href={around.href} target="_blank" rel="noopener noreferrer" title={`Open ${around.href}`}>{around.href.replace(/^https?:\/\//, '').slice(0, 48)}{around.href.length > 56 ? '…' : ''} ↗</a>
            : <span className="muted">{around.href}</span>}
          <button type="button" className="ghost xs" onClick={() => { setLink(around); setGeo((g) => ({ ...g, around: null })); }}>Edit</button>
          <button type="button" className="ghost xs" onClick={() => { const vw = view.current; if (vw) { vw.dispatch(vw.state.tr.removeMark(around.from, around.to, S.marks.link)); vw.focus(); } }}>Remove</button>
        </div>
      )}
      {link && (
        <form className="rich-link" style={{ top: link.at.top + 4, left: link.at.left }} onSubmit={(e) => { e.preventDefault(); applyLink(new FormData(e.currentTarget).get('href') as string); }}>
          <input name="href" autoFocus defaultValue={link.href} placeholder="Paste or type a link" aria-label="Link address" onKeyDown={(e) => { if (e.key === 'Escape') closeLink(); }} />
          <button type="submit" className="primary xs">Apply</button>
          {link.href && <button type="button" className="ghost xs" onClick={() => applyLink('')}>Remove</button>}
        </form>
      )}
    </div>
  );
});

export default RichEditor;
