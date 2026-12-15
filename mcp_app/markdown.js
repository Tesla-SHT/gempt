import { decodeHTML } from "entities";
import { lexer } from "marked";
import { tr } from "../magpie_plugin/ui/i18n.js";
import { icon } from "./icons.js";
import { linkTarget } from "./live-state.js";

function element(tag, value = "", className = "") {
  const node = document.createElement(tag);
  if (value) node.textContent = value;
  if (className) node.className = className;
  return node;
}

function tableRow(cells, header, options) {
  const row = element("tr");
  for (const cell of cells) {
    const entry = element(header ? "th" : "td");
    if (header) entry.setAttribute("scope", "col");
    if (cell.align) entry.dataset.align = cell.align;
    appendTokens(entry, cell.tokens, options);
    row.append(entry);
  }
  return row;
}

const extensions = {
  startInline: [(source) => source.search(/\$|\\[([]/)],
  inline: [function tokenizeMath(source) {
    const match = /^(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\((.+?)\\\)|\$(?![\s$])((?:\\.|[^$\\\n])+?)(?<!\s)\$(?![\d$]))/.exec(source);
    if (!match) return;
    const text = match.slice(1).find(Boolean).trim();
    if (!text || (match[4] && /^\d[\d,.]*(?:\s+\p{L}|[，。；、])/u.test(text))) return;
    return { type: "math", raw: match[0], text, display: Boolean(match[1] || match[2]) };
  }],
};

const symbols = {
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", theta: "θ", lambda: "λ", mu: "μ", pi: "π",
  rho: "ρ", sigma: "σ", tau: "τ", phi: "φ", omega: "ω", Delta: "Δ", Omega: "Ω", Sigma: "Σ", Phi: "Φ",
  sum: "∑", prod: "∏", int: "∫", infty: "∞", pm: "±", times: "×", cdot: "·", div: "÷", partial: "∂",
  le: "≤", leq: "≤", ge: "≥", geq: "≥", ne: "≠", neq: "≠", approx: "≈", to: "→", rightarrow: "→",
  in: "∈", forall: "∀", exists: "∃", nabla: "∇", ldots: "…", dots: "…", cdots: "⋯", quad: "　",
};

function formula({ text, display, raw }) {
  const parts = text.match(/\\[a-zA-Z]+|\\.|\d+(?:\.\d+)?|[^\s]/gu) || [];
  if (parts.length > 2048) return raw;
  const math = (tag, ...children) => {
    const node = document.createElementNS("http://www.w3.org/1998/Math/MathML", tag);
    node.append(...children);
    return node;
  };
  let cursor = 0;
  function atom(depth) {
    const part = parts[cursor++];
    if (!part || depth > 48 || part === "}") throw new Error();
    if (part === "{") {
      const group = row(depth + 1);
      if (parts[cursor++] !== "}") throw new Error();
      return group;
    }
    if (part === "\\frac" || part === "\\dfrac") return math("mfrac", atom(depth + 1), atom(depth + 1));
    if (part === "\\sqrt") return math("msqrt", atom(depth + 1));
    if (/^\\(left|right)$/.test(part)) return atom(depth + 1);
    if (/^\\(text|mathrm|operatorname)$/.test(part)) return math("mtext", atom(depth + 1).textContent);
    const name = part.slice(1);
    const value = part.startsWith("\\") && Object.hasOwn(symbols, name) ? symbols[name] : part;
    if (/^\\(sin|cos|tan|log|ln|lim|exp|max|min)$/.test(part)) return math("mi", name);
    return math(/^\d/.test(value) ? "mn" : /^\p{L}$/u.test(value) ? "mi" : "mo", value);
  }
  function row(depth) {
    const group = math("mrow");
    while (cursor < parts.length && parts[cursor] !== "}") {
      const base = atom(depth);
      let sub, sup;
      while (parts[cursor] === "_" || parts[cursor] === "^") {
        if (parts[cursor++] === "_") sub = atom(depth + 1);
        else sup = atom(depth + 1);
      }
      group.append(sub && sup ? math("msubsup", base, sub, sup) : sub ? math("msub", base, sub) : sup ? math("msup", base, sup) : base);
    }
    return group;
  }
  try {
    const root = math("math", row(0));
    if (cursor !== parts.length) return raw;
    root.setAttribute("display", display ? "block" : "inline");
    root.setAttribute("aria-label", text);
    return root;
  } catch { return raw; }
}

const keywords = new Set("abstract async await as break case catch chan class const continue def default defer do else enum export extends false finally fn for from func function go if impl import in interface let match mod mut new nil none not null of package pass pub raise range return self static struct super switch this throw trait true try type typeof undefined use var void while with yield and or elif".split(" "));
const sql = new Set("select distinct where join on having group order by desc asc limit insert into values update delete create table alter drop primary key left right inner outer union all is like count".split(" "));
const shell = new Set("echo fi then done esac local set sudo source exit export cd ls cat printf grep git npm curl mkdir rm cp mv".split(" "));
const lexeme = /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`|\$[\w]+|\b\d+(?:\.\d+)?|[\w-]+|[^\s\w]/;

function highlight(code, language, text) {
  if (/^(diff|patch)$/.test(language)) {
    for (const [index, line] of text.split("\n").entries()) {
      if (index) code.append("\n");
      const type = line.startsWith("+") ? "inserted diff-add" : line.startsWith("-") ? "deleted diff-remove" : line.startsWith("@@") ? "keyword diff-hunk" : "";
      code.append(type ? element("span", line, `token ${type}`) : line);
    }
    return;
  }
  if (!/^(js|jsx|javascript|ts|tsx|typescript|py|python|go|golang|rs|rust|sh|shell|bash|zsh|json|ya?ml|css|html|xml|svg|sql)$/.test(language) || text.length > 100000) {
    code.textContent = text;
    return;
  }
  const isShell = /^(sh|shell|bash|zsh)$/.test(language);
  const hash = isShell || /^(py|python|ya?ml)$/.test(language);
  const markup = /^(html|xml|svg|jsx|tsx)$/.test(language);
  let offset = 0;
  const comments = hash ? /#[^\n]*/ : language === "sql" ? /--[^\n]*|\/\*[\s\S]*?\*\// : /\/\/[^\n]*|\/\*[\s\S]*?\*\//;
  const tags = markup ? `${/<!--[\s\S]*?-->|<\/?[\w:-]+/.source}|` : "";
  const pattern = new RegExp(`${tags}${comments.source}|${lexeme.source}`, "g");
  for (let match; (match = pattern.exec(text));) {
    const [word] = match;
    const lower = word.toLowerCase();
    const keyword = language === "sql" ? sql.has(lower) || keywords.has(lower) :
      !/^(html|xml|svg|css)$/.test(language) && (keywords.has(lower) || (isShell && shell.has(word)));
    const next = text.slice(pattern.lastIndex, pattern.lastIndex + 32).trimStart()[0];
    const type = /^(\/\/|\/\*|<!--)/.test(word) || (language === "sql" && word.startsWith("--")) || (hash && word.startsWith("#")) ? "comment"
      : word.startsWith("<") && word.length > 1 ? "tag" : /^\$/.test(word) ? "variable"
      : next === ":" && /^[\w"'-]/.test(word) ? "property" : /^["'`]/.test(word) ? "string"
      : /^\d/.test(word) ? "number" : keyword ? "keyword"
      : markup && next === "=" ? "attr-name" : next === "(" && /^\w/.test(word) ? "function"
      : /^[{}()[\];,.]$/.test(word) ? "punctuation" : /^[+*/%=<>!&|:-]+$/.test(word) ? "operator" : "";
    if (!type) continue;
    if (offset < match.index) code.append(text.slice(offset, match.index));
    code.append(element("span", word, `token ${type}`));
    offset = pattern.lastIndex;
  }
  if (offset < text.length) code.append(text.slice(offset));
}

function previewFrame(text) {
  const frame = element("iframe", "", "md-preview");
  frame.title = "Preview";
  frame.setAttribute("sandbox", "");
  frame.referrerPolicy = "no-referrer";
  const allowed = /^<\/?(?:div|span|h[1-6]|p|em|b|i|u|strong|ul|ol|li|br|hr|pre|code|table|thead|tbody|tr|td|th|section|article|header|footer|main|button|style|svg|g|path|rect|circle|ellipse|polygon|polyline|line|text|tspan|defs|linearGradient|radialGradient|stop|title)(?:\s|\/?>)/i;
  const safe = text.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, "").replace(/<[^<>]*>|</g, (tag) => {
    if (!allowed.test(tag)) return "";
    return tag.replace(/\s(?:on\w+|(?:xlink:)?href|src|action|formaction)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "");
  });
  frame.srcdoc = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><style>body{font:14px system-ui;overflow-wrap:anywhere}svg{max-width:100%}</style>${safe}`;
  return frame;
}

function codeBlock({ lang, text }, options) {
  const language = lang?.trim().split(/\s+/, 1)[0] || tr("纯文本");
  const box = element("div", "", "code-block");
  const header = element("div", "", "code-head");
  const button = element("button", "", "copy-btn");
  button.type = "button";
  button.append(icon("copy"), tr("复制"));
  button.setAttribute("aria-label", tr("复制代码"));
  let timer;
  button.addEventListener("click", async () => {
    if (!options.copy || await options.copy(text) === false) return;
    button.textContent = `✓ ${tr("已复制。").replace(/[。.]+$/, "")}`;
    clearTimeout(timer);
    timer = setTimeout(() => button.replaceChildren(icon("copy"), tr("复制")), 1800);
  });
  header.append(element("span", language));
  const pre = element("pre");
  pre.tabIndex = 0;
  const code = element("code");
  highlight(code, language.toLowerCase(), text);
  if (/^(md|markdown|html|svg)$/i.test(language)) {
    const toggle = element("button", "Preview", "copy-btn");
    toggle.type = "button";
    let preview;
    toggle.addEventListener("click", () => {
      if (!preview) {
        preview = /^m/i.test(language) ? renderMarkdown(text, options) : previewFrame(text);
        preview.classList.add("md-preview");
        box.append(preview);
      }
      pre.hidden = !pre.hidden;
      preview.hidden = !pre.hidden;
      toggle.textContent = pre.hidden ? "Raw" : "Preview";
    });
    header.append(toggle);
  }
  header.append(button);
  pre.append(code);
  box.append(header, pre);
  return box;
}

function appendTokens(parent, tokens, options) {
  for (const token of tokens) {
    const { type, text, tokens: children } = token;
    if (type === "space") continue;
    if (type === "math") {
      parent.append(formula(token));
      continue;
    }
    if (type === "image") {
      const source = token.href;
      const kind = /^data:(image\/(?:png|jpeg|gif|webp|avif)|audio\/(?:mp3|mpeg|ogg|wav|webm|mp4)|video\/(?:mp4|ogg|webm));base64,[\da-z+/]+=*$/i.exec(source)?.[1].split("/")[0].toLowerCase();
      if (!kind) { parent.append(decodeHTML(text)); continue; }
      const media = element(kind === "image" ? "img" : kind, "", "md-media");
      if (kind === "image") { media.alt = decodeHTML(text); media.loading = "lazy"; }
      else { media.controls = true; media.preload = "none"; media.setAttribute("aria-label", decodeHTML(text)); }
      media.src = source;
      parent.append(media);
      continue;
    }
    if (type === "html" || type === "escape") {
      parent.append(text);
      continue;
    }
    if (type === "code") {
      parent.append(codeBlock(token, options));
      continue;
    }
    if (type === "table") {
      const wrap = element("div", "", "md-table");
      wrap.tabIndex = 0;
      wrap.setAttribute("role", "region");
      wrap.setAttribute("aria-label", tr("表格"));
      const table = element("table");
      table.createTHead().append(tableRow(token.header, true, options));
      table.createTBody().append(...token.rows.map((row) => tableRow(row, false, options)));
      wrap.append(table);
      parent.append(wrap);
      continue;
    }
    if (type === "list") {
      const list = element(token.ordered ? "ol" : "ul");
      if (token.ordered && token.start !== 1) list.start = token.start;
      for (const item of token.items) {
        const li = element("li");
        appendTokens(li, item.tokens, options);
        list.append(li);
      }
      parent.append(list);
      continue;
    }
    if (type === "checkbox") {
      const check = element("input");
      check.type = "checkbox";
      check.checked = token.checked;
      check.disabled = true;
      check.setAttribute("aria-label", token.checked ? tr("已完成") : tr("未完成"));
      parent.append(check, " ");
      continue;
    }
    if (type === "link") {
      const target = linkTarget(decodeHTML(token.href), options.cwd, { fileUris: options.fileUris });
      if (!target) {
        appendTokens(parent, children, options);
        continue;
      }
      const link = element("button", "", "md-link");
      link.type = "button";
      link.setAttribute("role", "link");
      link.title = target.value;
      appendTokens(link, children, options);
      link.addEventListener("click", () => void options.openLink(target));
      parent.append(link);
      continue;
    }
    const tag = type === "heading" ? `h${token.depth}` : {
      paragraph: "p", blockquote: "blockquote", strong: "strong", em: "em", del: "del",
      codespan: "code", br: "br", hr: "hr",
    }[type];
    const node = tag ? element(tag) : parent;
    if (children) appendTokens(node, children, options);
    else if (text) node.append(type === "codespan" ? text : decodeHTML(text));
    if (tag) parent.append(node);
  }
}

export function renderMarkdown(text, options = {}) {
  const root = element("div", "", "md");
  appendTokens(root, lexer(String(text || ""), { gfm: true, extensions }), options);
  return root;
}
