/* Links typed into a chat message are opened here, so the model answers from the page instead of saying it
   cannot browse. The caller supplies the reader, which must refuse private addresses. */
const LINK = /\bhttps?:\/\/[^\s<>"'`]+/gi;
const MAX_LINKS = 2, PAGE_CHARS = 12000, SHORT_FOLLOW_UP = 400;

function linksIn(text) {
  const plain = String(text || '').replace(/```[\s\S]*?(```|$)/g, ' ').replace(/`[^`\n]*`/g, ' ');
  return [...new Set((plain.match(LINK) || []).map(raw => {
    let url = raw.replace(/[.,;:!?\]}]+$/, '');
    while (url.endsWith(')') && url.split(')').length > url.split('(').length) url = url.slice(0, -1).replace(/[.,;:!?]+$/, '');
    return url;
  }))].slice(0, MAX_LINKS);
}

/** Links in the latest message. A short follow-up ("what kind of feedback?") reuses the link from just before. */
export function findLinks(messages) {
  const asked = (messages || []).filter(m => m.role === 'user').map(m => String(m.content || '')).reverse();
  if (!asked.length) return [];
  const latest = linksIn(asked[0]);
  if (latest.length || asked[0].length > SHORT_FOLLOW_UP) return latest;
  for (const earlier of asked.slice(1, 4)) { const found = linksIn(earlier); if (found.length) return found; }
  return [];
}

/** A news-style link usually carries its headline in the address. When the page itself cannot be read (MSN and many others
    render in the browser), those words are a far better search than the user's "what happened here?". Null when there are none. */
export function slugQuery(url) {
  let path;
  try { path = decodeURIComponent(new URL(url).pathname); } catch { return null; }
  const best = path.split('/').map(seg => seg.replace(/\.(?:html?|php|aspx?)$/i, '')).filter(seg => /[a-z]/i.test(seg) && seg.includes('-') && !/^(?:vi|ar|ss|bb|bb[a-z0-9]+)-[a-z0-9]{5,}$/i.test(seg))
    .map(seg => seg.split('-').filter(w => w && !/^\d{6,}$/.test(w))).sort((a, b) => b.length - a.length)[0];
  if (!best || best.length < 3) return null;
  const words = best.join(' ').replace(/(\w) s\b/g, "$1's").replace(/\s+/g, ' ').trim();
  return words.length >= 12 ? words.slice(0, 150) : null;
}

/** Returns { page, note, searchQuery }: page is null when nothing could be read; note goes into the system prompt. */
export async function readLinks(links, read) {
  const results = await Promise.all(links.map(async url => {
    try {
      const { title, text } = await read(url);
      if (!text) throw new Error('The page had no readable text.');
      return { url, title, text: text.slice(0, PAGE_CHARS) };
    } catch (e) {
      return { url, error: String(e?.message || 'error').replace(/https?:\/\/\S+/gi, 'the address').slice(0, 160) };
    }
  }));
  const ok = results.filter(r => r.text), bad = results.filter(r => !r.text);
  const notes = [];
  if (ok.length) notes.push('The server opened the link(s) in the message, and the page text is included below. Answer from it, and never say that you cannot open or browse links. If the page does not say something that was asked, say that the page does not say it, then offer your own suggestion and label it as yours.');
  const searchQuery = !ok.length ? bad.map(r => slugQuery(r.url)).find(Boolean) || '' : '';
  if (bad.length) notes.push('These links could not be opened: ' + bad.map(r => r.url + ' (' + r.error + ')').join('; ') + (searchQuery ? `. The server is searching the web for the headline taken from the address ("${searchQuery}"). Use only sources that are really about that story, say that the linked page itself could not be read, and do not guess what it contained.` : '. Say so plainly, do not guess what they contain, and ask the user to paste the text.'));
  return {
    page: ok.length ? { title: (ok[0].title || ok[0].url).replace(/["<>]/g, ''), text: ok.map(r => 'Source: ' + r.url + '\n' + r.text.replace(/<<<\/?(END )?PAGE[^>]*>>>/g, '')).join('\n\n') } : null,
    note: notes.join('\n'),
    searchQuery
  };
}
