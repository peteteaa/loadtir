import DOMPurify from "dompurify";
import { marked } from "marked";

/** Report text is untrusted (it can quote the target's own docs): render, then sanitize. */
export function renderMarkdown(md: string): string {
  const html = marked.parse(md, { async: false }) as string;
  return DOMPurify.sanitize(html, { USE_PROFILES: { html: true } });
}

export function Markdown({ md }: { md: string }) {
  return <div className="report" dangerouslySetInnerHTML={{ __html: renderMarkdown(md) }} />;
}
