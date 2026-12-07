import { Fragment, type ReactNode } from "react";
import { berthApi } from "../../api/client";
import { t, useI18n } from "../../i18n";

function resolveHref(raw: string, repo?: string, defaultBranch?: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (trimmed.startsWith("//")) return `https:${trimmed}`;
  if (!repo) return null;
  const branch = defaultBranch || "HEAD";
  const cleaned = trimmed.replace(/^\.?\//, "");
  return `https://github.com/${repo}/blob/${branch}/${cleaned}`;
}

function renderInline(text: string, repo?: string, defaultBranch?: string): ReactNode[] {
  const out: ReactNode[] = [];
  // 匹配：行内代码、Markdown 链接、粗体、斜体、裸 https 链接（跳过图片语法以免在桌面端发起不可控外链图片请求）
  const pattern = /(`[^`\n]+`)|(!?\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\))|(\*\*([^*\n]+)\*\*)|(\*([^*\n]+)\*)|(https?:\/\/[^\s<>()]+)/g;
  let last = 0;
  let idx = 0;
  let m: RegExpExecArray | null;
  while ((m = pattern.exec(text)) !== null) {
    if (m.index > last) {
      out.push(text.slice(last, m.index));
    }
    if (m[1]) {
      out.push(<code key={idx++}>{m[1].slice(1, -1)}</code>);
    } else if (m[2]) {
      const isImage = m[2].startsWith("!");
      const label = m[3];
      const href = resolveHref(m[4], repo, defaultBranch);
      if (isImage) {
        out.push(
          <span key={idx++} className="collection-note">
            [{label || t("common.md.imageFallback")}]
          </span>,
        );
      } else if (href) {
        out.push(
          <a
            key={idx++}
            href={href}
            onClick={(e) => {
              e.preventDefault();
              void berthApi.openExternalURL(href);
            }}
          >
            {label}
          </a>,
        );
      } else {
        out.push(label);
      }
    } else if (m[5]) {
      out.push(<strong key={idx++}>{m[6]}</strong>);
    } else if (m[7]) {
      out.push(<em key={idx++}>{m[8]}</em>);
    } else if (m[9]) {
      const url = m[9];
      out.push(
        <a
          key={idx++}
          href={url}
          onClick={(e) => {
            e.preventDefault();
            void berthApi.openExternalURL(url);
          }}
        >
          {url}
        </a>,
      );
    }
    last = pattern.lastIndex;
  }
  if (last < text.length) {
    out.push(text.slice(last));
  }
  return out;
}

function isTableSeparator(line: string): boolean {
  return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
}

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

/**
 * 零依赖、安全转义的轻量 Markdown 阅读原语。
 * 供 GitHub README 预览及其他文档片段统一复用，样式全走 tokens.css 语义变量。
 */
export function MarkdownView({
  content,
  repo,
  defaultBranch,
}: {
  content: string;
  repo?: string;
  defaultBranch?: string;
}) {
  useI18n();
  // 去掉简单 HTML 注释（常见于 README 徽章区块注释），保留纯文本安全渲染
  const normalized = content.replace(/\r\n/g, "\n").replace(/<!--[\s\S]*?-->/g, "");
  const lines = normalized.split("\n");
  const blocks: ReactNode[] = [];
  let i = 0;
  let key = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // 围栏代码块
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      const fence = trimmed.slice(0, 3);
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence)) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push(
        <pre key={key++}>
          <code>{codeLines.join("\n")}</code>
        </pre>,
      );
      continue;
    }

    // 分割线
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push(<hr key={key++} />);
      i++;
      continue;
    }

    // 标题
    const heading = trimmed.match(/^(#{1,4})\s+(.+?)\s*#*$/);
    if (heading) {
      const level = heading[1].length;
      const body = renderInline(heading[2], repo, defaultBranch);
      if (level === 1) blocks.push(<h1 key={key++}>{body}</h1>);
      else if (level === 2) blocks.push(<h2 key={key++}>{body}</h2>);
      else if (level === 3) blocks.push(<h3 key={key++}>{body}</h3>);
      else blocks.push(<h4 key={key++}>{body}</h4>);
      i++;
      continue;
    }

    // 引用块
    if (trimmed.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ""));
        i++;
      }
      blocks.push(
        <blockquote key={key++}>
          {quoteLines.map((ql, qi) => (
            <Fragment key={qi}>
              {qi > 0 ? <br /> : null}
              {renderInline(ql, repo, defaultBranch)}
            </Fragment>
          ))}
        </blockquote>,
      );
      continue;
    }

    // 表格
    if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      blocks.push(
        <div key={key++} className="md-table" role="table">
          <div className="md-table-head" role="rowgroup">
            <div role="row">
              {headers.map((h, hi) => (
                <div key={hi} role="columnheader">
                  {renderInline(h, repo, defaultBranch)}
                </div>
              ))}
            </div>
          </div>
          <div className="md-table-body" role="rowgroup">
            {rows.map((row, ri) => (
              <div key={ri} role="row">
                {row.map((cell, ci) => (
                  <div key={ci} role="cell">
                    {renderInline(cell, repo, defaultBranch)}
                  </div>
                ))}
              </div>
            ))}
          </div>
        </div>,
      );
      continue;
    }

    // 无序列表
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*+]\s+/, ""));
        i++;
      }
      blocks.push(
        <ul key={key++}>
          {items.map((item, ii) => (
            <li key={ii}>{renderInline(item, repo, defaultBranch)}</li>
          ))}
        </ul>,
      );
      continue;
    }

    // 有序列表
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ""));
        i++;
      }
      blocks.push(
        <ol key={key++}>
          {items.map((item, ii) => (
            <li key={ii}>{renderInline(item, repo, defaultBranch)}</li>
          ))}
        </ol>,
      );
      continue;
    }

    // 跳过纯 HTML 标签行（如 <p align="center">、<img ...>、</p>），提取内部可读文字
    if (/^<\/?[a-zA-Z][^>]*>$/.test(trimmed)) {
      i++;
      continue;
    }

    // 普通段落
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !lines[i].trim().startsWith("```") &&
      !lines[i].trim().startsWith("~~~") &&
      !/^#{1,4}\s+/.test(lines[i].trim()) &&
      !lines[i].trim().startsWith(">") &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !/^(-{3,}|\*{3,}|_{3,})$/.test(lines[i].trim())
    ) {
      const stripped = lines[i].trim().replace(/<\/?[a-zA-Z][^>]*>/g, "").trim();
      if (stripped) paraLines.push(stripped);
      i++;
    }
    if (paraLines.length > 0) {
      blocks.push(<p key={key++}>{renderInline(paraLines.join(" "), repo, defaultBranch)}</p>);
    }
  }

  return <div className="md-view">{blocks}</div>;
}
