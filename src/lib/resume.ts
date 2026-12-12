import manpageHtml from '../data/resume.man?raw';

/**
 * The resume manual page. The source file is the page body: preformatted text
 * where `<b>` marks headings and `<a>` marks links.
 */
export const resumeHtml = manpageHtml.trimEnd();

const ENTITIES: Record<string, string> = { '&lt;': '<', '&gt;': '>', '&amp;': '&', '&quot;': '"' };

/** The same manual page with markup removed, for `curl` and `text/plain` readers. */
export const resumeText = `${resumeHtml
  .replace(/<[^>]+>/g, '')
  .replace(/&(?:lt|gt|amp|quot);/g, (entity) => {
    const text = ENTITIES[entity];
    if (text === undefined) throw new Error(`Unhandled entity in resume: ${entity}`);
    return text;
  })}\n`;
