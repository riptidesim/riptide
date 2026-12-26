// The page every HTML output shares: escaping, theme, the replay command block
// and the document shell. One self-contained file: the Content-Security-Policy
// allows inline styles, the one script below by its hash, and nothing from
// the network, so text that slipped past the escaping still could not load or
// run anything.

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Control, format and blank characters that show nothing or reorder what follows them; tab and line feed are left. */
const UNSEEN = /[\p{Cf}\p{Zl}\p{Zp}\u0000-\u0008\u000b-\u001f\u007f-\u009f\u034f\u115f\u1160\u17b4\u17b5\u3164\uffa0]/gu;

/**
 * Escape text for an element or a quoted attribute. Characters a reader cannot
 * see are shown as `\u202e`: a name that carries one could otherwise reorder
 * or hide part of what the reader sees.
 */
export function escapeHtml(text: string): string {
  return String(text)
    .replace(UNSEEN, (char) => `\\u${char.codePointAt(0)!.toString(16).padStart(4, "0")}`)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Markup that is safe to put in a page. Only `html`, `joined` and `trusted` make it, so plain text cannot pass for it. */
export class Markup {
  readonly #text: string;
  constructor(text: string) {
    this.#text = text;
  }
  toString(): string {
    return this.#text;
  }
}

type Part = Markup | string | number | readonly Part[];

/** A template whose every value is escaped, unless it is Markup already. A list is put end to end. */
export function html(strings: TemplateStringsArray, ...parts: Part[]): Markup {
  return new Markup(strings.reduce((out, string, index) => out + show(parts[index - 1]!) + string));
}

function show(part: Part): string {
  if (part instanceof Markup) return part.toString();
  return Array.isArray(part) ? part.map(show).join("") : escapeHtml(String(part));
}

export function joined(parts: readonly Part[], separator = "\n"): Markup {
  return new Markup(parts.map(show).join(separator));
}

/** Markup from this package's own files or its Markdown converter. Never pass it a value read from an Assessment. */
export function trusted(text: string): Markup {
  return new Markup(text);
}

export function code(text: string): Markup {
  return html`<code>${text}</code>`;
}

/** `100 or 95`, `100, 95 or 90`. */
export function anyOf(values: string[]): string {
  return listed(values, "or");
}

/** `100 and 95`, `100, 95 and 90`. */
export function allOf(values: string[]): string {
  return listed(values, "and");
}

function listed(values: string[], last: string): string {
  return values.length < 2 ? values.join("") : `${values.slice(0, -1).join(", ")} ${last} ${values[values.length - 1]}`;
}

export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** Characters a shell reads literally, so a command made only of them does what it says. */
const PLAIN_COMMAND = /^[A-Za-z0-9 _@%+=:,./-]+$/;

/**
 * A command to run, with a copy button. Axis names come from the program's
 * own Workspace, so a command holding a character a shell would act on is
 * shown without the button and says why.
 */
export function commandBlock(command: string, label: string): Markup {
  const shown = html`<pre class="cmd" tabindex="0" aria-label="${label}"><code>${command}</code></pre>`;
  return PLAIN_COMMAND.test(command)
    ? html`<div class="cmd-box">${shown}<button type="button" class="copy" hidden aria-label="Copy: ${label}">Copy</button></div>`
    : html`<div class="cmd-box">${shown}<p class="note">This command contains characters a shell acts on. Read it before you run it.</p></div>`;
}

const COPY_SCRIPT = `
for (const button of document.querySelectorAll("button.copy")) {
  button.hidden = false;
  button.addEventListener("click", async () => {
    const source = button.parentElement.querySelector("code");
    let done = true;
    try {
      await navigator.clipboard.writeText(source.textContent);
    } catch {
      getSelection().selectAllChildren(source);
      done = document.execCommand("copy");
    }
    button.textContent = done ? "Copied" : "Press Ctrl+C";
    document.getElementById("copy-status").textContent = done ? "Command copied" : "Command selected, press Control C to copy";
    setTimeout(() => { button.textContent = "Copy"; }, 2000);
  });
}
`.trim();

const COPY_SCRIPT_HASH = createHash("sha256").update(COPY_SCRIPT).digest("base64");

const CONTENT_SECURITY_POLICY =
  `default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'sha256-${COPY_SCRIPT_HASH}'; ` +
  "base-uri 'none'; form-action 'none'";

export interface PageOptions {
  title: string;
  /** Markup before `<main>`, such as the PDF's cover. */
  before?: Markup;
  /** Extra rules, after the shared ones. */
  styles?: string;
  /** Fix the theme rather than follow the reader's: the PDF prints dark. */
  theme?: "dark";
  body: Markup[];
}

export function renderPage(options: PageOptions): string {
  return [
    "<!DOCTYPE html>",
    `<html lang="en"${options.theme ? ` data-theme="${options.theme}"` : ""}>`,
    "<head>",
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${CONTENT_SECURITY_POLICY}">`,
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<meta name="color-scheme" content="${options.theme ?? "light dark"}">`,
    `<title>${escapeHtml(options.title)}</title>`,
    `<style>${PAGE_STYLES}${options.styles ?? ""}</style>`,
    "</head>",
    "<body>",
    '<a class="skip" href="#main">Skip to the result</a>',
    ...(options.before ? [options.before.toString()] : []),
    `<header class="top">${RIPTIDE_LOGO}</header>`,
    '<main id="main" tabindex="-1">',
    joined(options.body).toString(),
    "</main>",
    '<p id="copy-status" class="sr" role="status"></p>',
    `<script>${COPY_SCRIPT}</script>`,
    "</body>",
    "</html>",
    ""
  ].join("\n");
}

/**
 * Resolve a vendored brand asset (`cli/assets/brand/<file>`), probing the layouts
 * the module runs from: the source tree and the compiled dist.
 */
export function readBrandAsset(file: string): Buffer {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "..", "..", "..", "assets", "brand", file),
    path.resolve(here, "..", "..", "assets", "brand", file),
    path.resolve(here, "..", "assets", "brand", file)
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return readFileSync(candidate);
  }
  throw new Error(`brand asset not found: ${file} (looked in ${candidates.join(", ")})`);
}

/**
 * The Riptide logo, inlined. Its opaque backplate is stripped and its white
 * wordmark follows the text color, so it reads in both themes.
 */
export const RIPTIDE_LOGO = trusted(readBrandAsset("riptide-logo.svg")
  .toString("utf8")
  .trim()
  .replace(/<rect width="1200" height="270" fill="#070b11"\/>\s*/, "")
  .replace(
    /<svg\b[^>]*>/,
    '<svg class="rt-logo" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 270" role="img" aria-label="Riptide">'
  ));

const DARK_TOKENS = `
  color-scheme:dark;
  --bg:#070B11;--panel:#0F1720;--line:#2A3B4E;--line-soft:#1B2735;
  --ink:#E6EEF2;--text:#C3CFDA;--dim:#93A3B3;--accent:#2DD4CF;--focus:#22F0E6;
  --bad:#FF8A8A;--bad-bg:#3B1519;--bad-line:#8E3038;
  --ok:#C3CFDA;--ok-bg:#17212E;
  --warn:#F5B041;--warn-bg:#33260C;--warn-line:#7A5A17;
  --good:#5FD38D;--good-bg:#0F2C1C;--good-line:#24693F;`;

const PAGE_STYLES = `
:root{
  color-scheme:light;
  --bg:#FFFFFF;--panel:#F5F8FA;--line:#C3CED8;--line-soft:#E1E8ED;
  --ink:#0B141C;--text:#2C3A47;--dim:#566675;--accent:#0B7A78;--focus:#0B7A78;
  --bad:#A61B24;--bad-bg:#FDEAEA;--bad-line:#E3A3A6;
  --ok:#2C3A47;--ok-bg:#EDF2F5;
  --warn:#7A4B00;--warn-bg:#FFF3D9;--warn-line:#E0BE7A;
  --good:#17663A;--good-bg:#E4F5EA;--good-line:#9ACFAF;
  --sans:'Inter',ui-sans-serif,system-ui,-apple-system,'Segoe UI',sans-serif;
  --mono:'IBM Plex Mono',ui-monospace,'JetBrains Mono','SF Mono',Menlo,monospace;
}
@media (prefers-color-scheme:dark){:root{${DARK_TOKENS}}}
:root[data-theme=dark]{${DARK_TOKENS}}
*{box-sizing:border-box;}
html{-webkit-text-size-adjust:100%;}
body{margin:0;background:var(--bg);color:var(--text);font-family:var(--sans);font-size:16px;line-height:1.55;}
.top,main{max-width:960px;margin:0 auto;padding:0 24px;}
.top{padding-top:20px;}
.top .rt-logo{display:block;height:28px;width:auto;margin-left:-9px;}
.top .rt-logo [fill="#fefcfe"]{fill:var(--ink);}
.top .rt-logo [fill="#21fbf6"]{fill:var(--accent);}
main{padding-bottom:72px;outline:none;}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap;}
.skip{position:absolute;left:-9999px;}
.skip:focus{left:12px;top:12px;z-index:2;padding:8px 14px;background:var(--ink);color:var(--bg);}
a{color:var(--accent);text-underline-offset:3px;}
:focus-visible{outline:3px solid var(--focus);outline-offset:2px;}
h1,h2,h3,h4{color:var(--ink);line-height:1.2;font-weight:650;overflow-wrap:anywhere;}
h1{font-size:clamp(26px,5vw,38px);letter-spacing:-0.015em;margin:8px 0 12px;max-width:22em;text-wrap:balance;}
h2{font-size:22px;margin:48px 0 6px;}
h3{font-size:17px;margin:28px 0 8px;}
h4{font-size:15px;margin:18px 0 6px;}
p,ul,ol{margin:0 0 12px;max-width:44em;overflow-wrap:anywhere;}
.lede{font-size:18px;color:var(--text);}
.note{font-size:14px;color:var(--dim);}
.subject{margin:28px 0 0;color:var(--dim);font-size:15px;}
.subject strong{color:var(--ink);}
strong{color:var(--ink);font-weight:650;}
code{font-family:var(--mono);font-size:0.9em;font-variant-ligatures:none;overflow-wrap:anywhere;}
p code,li :not(pre)>code,li>code,td code,dd code,.lede code{color:var(--ink);background:var(--ok-bg);border-radius:4px;padding:1px 5px;}
.state{display:inline-block;margin:16px 0 4px;padding:3px 10px;border-radius:4px;font-size:14px;font-weight:650;border:1px solid;}
.state.bad{color:var(--bad);background:var(--bad-bg);border-color:var(--bad-line);}
.state.warn{color:var(--warn);background:var(--warn-bg);border-color:var(--warn-line);}
.state.quiet{color:var(--ink);background:var(--ok-bg);border-color:var(--line);}
.first{margin:22px 0 0;padding:16px 18px;background:var(--panel);border:1px solid var(--line-soft);border-radius:8px;}
.first h2{margin:0 0 8px;font-size:17px;}
.first p:last-child{margin-bottom:0;}
dl.facts{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px 24px;margin:22px 0;}
dl.facts dt{font-size:14px;color:var(--dim);}
dl.facts dd{margin:0;color:var(--ink);font-weight:600;overflow-wrap:anywhere;}
.cmd-box{position:relative;margin:0 0 12px;}
pre{margin:0 0 14px;padding:12px 14px;background:var(--panel);border:1px solid var(--line);border-radius:6px;
  color:var(--ink);font-size:13px;line-height:1.5;overflow-x:auto;font-family:var(--mono);}
pre.cmd{margin:0;padding-right:92px;white-space:pre-wrap;overflow-wrap:anywhere;}
.cmd-box .note{margin:6px 0 0;}
button.copy{position:absolute;top:6px;right:6px;min-width:76px;min-height:32px;padding:4px 12px;font:600 14px/1 var(--sans);
  color:var(--bg);background:var(--ink);border:0;border-radius:5px;cursor:pointer;}
.scroll{overflow-x:auto;margin:0 0 14px;}
table{border-collapse:collapse;font-size:14px;width:100%;}
caption{text-align:left;color:var(--dim);font-size:14px;padding:0 0 8px;}
th,td{text-align:left;vertical-align:top;padding:8px 10px;border-bottom:1px solid var(--line-soft);overflow-wrap:break-word;}
thead th{color:var(--dim);font-weight:600;border-bottom-color:var(--line);}
tbody th{color:var(--ink);font-weight:600;}
table.map{border-collapse:separate;border-spacing:3px;width:auto;min-width:min(100%,520px);}
table.map th,table.map td{border:0;}
table.map thead th{text-align:center;color:var(--ink);font-family:var(--mono);font-size:14px;padding:4px 8px;white-space:nowrap;}
table.map thead th:first-child{text-align:left;color:var(--dim);font-family:var(--sans);}
table.map tbody th{font-weight:500;padding:8px 12px 8px 0;min-width:130px;max-width:270px;}
table.map td{min-width:62px;text-align:center;border-radius:5px;padding:8px 6px;font-size:13px;line-height:1.25;}
table.map td .v{display:none;}
table.map td b{display:block;font-weight:650;}
.c-broke{color:var(--bad);background:var(--bad-bg);box-shadow:inset 0 0 0 1px var(--bad-line);}
.c-held{color:var(--ok);background:var(--ok-bg);}
.c-none{color:var(--warn);background:var(--warn-bg);box-shadow:inset 0 0 0 1px var(--warn-line);}
.c-fixed{color:var(--good);background:var(--good-bg);box-shadow:inset 0 0 0 1px var(--good-line);}
.c-blank{color:var(--dim);}
details{border-top:1px solid var(--line-soft);}
details:last-of-type{border-bottom:1px solid var(--line-soft);}
summary{cursor:pointer;padding:11px 2px;color:var(--ink);font-weight:600;overflow-wrap:anywhere;}
details>.in{padding:2px 2px 14px;}
.item{padding:16px 0 6px;border-top:1px solid var(--line-soft);}
.item h3{margin:0 0 8px;}
.gaps{list-style:none;padding:0;max-width:none;}
.gaps li{padding:12px 0;border-top:1px solid var(--line-soft);}
.gaps p{margin:4px 0 0;}
@media (max-width:560px){
  .top,main{padding-left:16px;padding-right:16px;}
  body{font-size:16px;}
  h2{margin-top:40px;}
  dl.facts{grid-template-columns:1fr 1fr;}
  pre.cmd{padding-right:14px;padding-bottom:50px;}
  button.copy{top:auto;bottom:6px;min-height:38px;}
  .cmd-box:has(.note) pre.cmd{padding-bottom:12px;}
  table.map{display:block;}
  table.map thead,table.map tbody{display:block;}
  table.map tr{display:flex;flex-wrap:wrap;gap:3px;}
  table.map caption{display:block;}
  table.map thead{display:none;}
  table.map tbody tr{padding:10px 0;border-top:1px solid var(--line-soft);}
  table.map tbody th{flex:0 0 100%;max-width:none;padding:0 0 6px;}
  table.map td{flex:1 0 64px;max-width:96px;}
  table.map td .v{display:block;font-family:var(--mono);color:var(--ink);font-size:13px;overflow-wrap:anywhere;}
}
@media (prefers-reduced-motion:no-preference){html{scroll-behavior:smooth;}}
@media print{
  .skip,button.copy{display:none;}
  details::details-content{content-visibility:visible;height:auto;}
  h2,h3{break-after:avoid;}
  tr,pre,.first,.item h3{break-inside:avoid;}
}
`;
