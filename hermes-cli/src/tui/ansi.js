const ESC = "\x1b[";

export const RESET = `${ESC}0m`;
export const BOLD = `${ESC}1m`;
export const DIM = `${ESC}2m`;
export const INVERSE = `${ESC}7m`;

export const FG = {
  white: `${ESC}97m`,
  text: `${ESC}38;5;252m`,
  muted: `${ESC}38;5;244m`,
  dim: `${ESC}38;5;239m`,
  purple: `${ESC}38;5;141m`,
  violet: `${ESC}38;5;99m`,
  cyan: `${ESC}38;5;81m`,
  blue: `${ESC}38;5;75m`,
  green: `${ESC}38;5;114m`,
  yellow: `${ESC}38;5;221m`,
  orange: `${ESC}38;5;215m`,
  red: `${ESC}38;5;203m`,
  pink: `${ESC}38;5;212m`,
};

export const BG = {
  header: `${ESC}48;5;235m`,
  panel: `${ESC}48;5;234m`,
  selected: `${ESC}48;5;60m`,
  tabActive: `${ESC}48;5;97m`,
  tabIdle: `${ESC}48;5;236m`,
  ok: `${ESC}48;5;22m`,
  warn: `${ESC}48;5;94m`,
  err: `${ESC}48;5;88m`,
};

export const SCREEN = {
  enterAlt: "\x1b[?1049h",
  leaveAlt: "\x1b[?1049l",
  hideCursor: "\x1b[?25l",
  showCursor: "\x1b[?25h",
  clearHome: "\x1b[2J\x1b[H",
  home: "\x1b[H",
  clearLine: "\x1b[2K",
};

const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;

export function stripAnsi(str) {
  return String(str ?? "").replace(ANSI_RE, "");
}

export function visibleLen(str) {
  return stripAnsi(str).length;
}

export function style(text, ...codes) {
  if (!codes.length) return String(text ?? "");
  return `${codes.join("")}${text ?? ""}${RESET}`;
}

export function clip(str, maxWidth) {
  const s = String(str ?? "");
  if (maxWidth <= 0) return "";
  if (visibleLen(s) <= maxWidth) return s;

  let out = "";
  let vis = 0;
  const limit = maxWidth > 1 ? maxWidth - 1 : maxWidth;
  let i = 0;
  while (i < s.length && vis < limit) {
    if (s[i] === "\x1b" && s[i + 1] === "[") {
      const m = s.slice(i).match(/^\x1b\[[0-9;?]*[A-Za-z]/);
      if (m) {
        out += m[0];
        i += m[0].length;
        continue;
      }
    }
    out += s[i];
    vis += 1;
    i += 1;
  }
  if (maxWidth > 1) out += "…";
  return out + RESET;
}

export function pad(str, width, align = "left") {
  const clipped = clip(str, width);
  const gap = Math.max(0, width - visibleLen(clipped));
  if (align === "right") return " ".repeat(gap) + clipped;
  if (align === "center") {
    const left = Math.floor(gap / 2);
    return " ".repeat(left) + clipped + " ".repeat(gap - left);
  }
  return clipped + " ".repeat(gap);
}

export function severityColor(usedPct) {
  const n = Number(usedPct) || 0;
  if (n >= 90) return FG.red;
  if (n >= 70) return FG.yellow;
  return FG.green;
}

export function progressBar(usedPct, width = 18, mode = "used") {
  const clampedUsed = Math.max(0, Math.min(100, Number(usedPct) || 0));
  const fillPct = mode === "remaining" ? 100 - clampedUsed : clampedUsed;
  const filled = Math.round((fillPct / 100) * width);
  const empty = Math.max(0, width - filled);
  const color = severityColor(clampedUsed);
  return `${color}${"█".repeat(filled)}${FG.dim}${"░".repeat(empty)}${RESET}`;
}

export function hr(width, char = "─", color = FG.dim) {
  return `${color}${char.repeat(Math.max(0, width))}${RESET}`;
}

export function sectionTitle(title, rightText = "", width = 80) {
  const left = `${BOLD}${FG.purple}▸ ${title}${RESET}`;
  const right = rightText ? `${FG.muted}${rightText}${RESET}` : "";
  const used = visibleLen(left) + visibleLen(right) + 2;
  const dashes = Math.max(1, width - used);
  return `${left} ${FG.dim}${"─".repeat(dashes)}${RESET}${right ? " " + right : ""}`;
}

export function pill(text, color = FG.cyan, bg = "") {
  return `${bg}${BOLD}${color}[${text}]${RESET}`;
}

export function composeRow(left, right, width) {
  const rLen = visibleLen(right);
  const lMax = Math.max(0, width - rLen - (rLen > 0 ? 1 : 0));
  const lClip = clip(left, lMax);
  const gap = Math.max(0, width - visibleLen(lClip) - rLen);
  return `${lClip}${" ".repeat(gap)}${right}`;
}
