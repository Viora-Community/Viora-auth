import test from 'node:test';
import assert from 'node:assert/strict';
import { buildResearchContext, searchWeb } from '../web-search.js';

const bookFeed = `<?xml version="1.0"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/terms">
  <entry>
    <id>http://www.google.com/books/feeds/volumes/Q5qDEAAAQBAJ</id>
    <title type="text">Fancy Bear Goes Phishing</title>
    <dc:creator>Scott J. Shapiro</dc:creator>
    <dc:description>Scott J. Shapiro draws on his popular Yale University class about hacking to expose the secrets of the digital age.</dc:description>
    <dc:publisher>Farrar, Straus and Giroux</dc:publisher>
    <dc:date>2023-05-23</dc:date>
  </entry>
</feed>`;

const bookDetailsFeed = bookFeed.replace(
  'Scott J. Shapiro draws on his popular Yale University class about hacking to expose the secrets of the digital age.',
  'Scott J. Shapiro explains how hackers exploit people and systems through five extraordinary hacks. The stories include Robert Morris, the Bulgarian Dark Avenger, a teenager who took control of Paris Hilton’s cell phone, and Russian intelligence officers who sought to influence a US election.'
);
const rss = items => `<?xml version="1.0"?><rss><channel>${items.map(item => `<item><title>${item.title}</title><link>${item.url}</link><description>${item.description}</description></item>`).join('')}</channel></rss>`;
const response = (body, status = 200) => new Response(body, { status, headers: { 'content-type': 'application/xml' } });

test('book-content search retrieves the matching Google Books record and passes its citation evidence to the model', async () => {
  const requestedUrls = [];
  const fetchImpl = async url => {
    requestedUrls.push(String(url));
    if (String(url).includes('google.com/books/feeds/volumes/Q5qDEAAAQBAJ')) return response(bookDetailsFeed);
    if (String(url).includes('google.com/books/feeds/volumes')) return response(bookFeed);
    if (String(url).includes('bing.com')) return response(rss([
      { title: 'Fancy Liftestyle & Clothing Co.', url: 'https://shopfancy.example/', description: 'Fancy clothes and lifestyle products.' },
      { title: 'Microsoft SharePoint security', url: 'https://learn.microsoft.com/sharepoint/security', description: 'Microsoft phishing protection for SharePoint.' }
    ]));
    throw new Error('Unexpected search provider');
  };
  const result = await searchWeb('Search the internet for the content of Fancy Bear Goes Phishing.', 'quick', null, fetchImpl);

  assert.equal(result.status.outcome, 'sources_retrieved');
  assert.equal(result.status.executed, true);
  assert.equal(result.status.providerSucceeded, true);
  assert.equal(result.sources.length, 1);
  assert.match(result.sources[0].title, /Fancy Bear Goes Phishing.*Scott J\. Shapiro/);
  assert.equal(result.sources[0].url, 'https://books.google.com/books?id=Q5qDEAAAQBAJ');
  assert.match(result.sources[0].snippet, /Paris Hilton/i);
  assert.ok(requestedUrls.some(url => url.endsWith('/Q5qDEAAAQBAJ')));
  assert.ok(requestedUrls.some(url => url.includes('intitle%3AFancy%20Bear%20Goes%20Phishing')));

  const prompt = buildResearchContext(result.status, result.sources);
  assert.match(prompt, /LIVE WEB SEARCH SUCCEEDED/);
  assert.match(prompt, /never say that you cannot browse/);
  assert.match(prompt, /Do not invent chapter lists/);
  assert.match(prompt, /Scott J\. Shapiro/);
  assert.match(prompt, /https:\/\/books\.google\.com\/books\?id=Q5qDEAAAQBAJ/);
  assert.match(prompt, /five extraordinary hacks/i);
});

test('book search rejects unrelated keyword matches and reports that sources were not found', async () => {
  const unrelatedFeed = bookFeed.replace('<title type="text">Fancy Bear Goes Phishing</title>', '<title type="text">Fancy Bear Fashion Guide</title>');
  const fetchImpl = async url => {
    if (String(url).includes('google.com/books/feeds/volumes/Q5qDEAAAQBAJ')) return response(bookDetailsFeed.replace('Fancy Bear Goes Phishing', 'Fancy Bear Fashion Guide'));
    if (String(url).includes('google.com/books/feeds/volumes')) return response(unrelatedFeed);
    if (String(url).includes('bing.com')) return response(rss([
      { title: 'Shop Fancy', url: 'https://shopfancy.example/', description: 'Lifestyle clothing by Fancy.' },
      { title: 'SharePoint security overview', url: 'https://learn.microsoft.com/sharepoint/security', description: 'Protection against phishing in Microsoft SharePoint.' }
    ]));
    if (String(url).includes('duckduckgo.com')) return response('<html><body>Verify you are human</body></html>');
    throw new Error('Unexpected search provider');
  };
  const result = await searchWeb('Search the internet for the content of Fancy Bear Goes Phishing.', 'quick', null, fetchImpl);

  assert.deepEqual(result.sources, []);
  assert.equal(result.status.outcome, 'no_relevant_sources');
  assert.equal(result.status.executed, true);
  assert.equal(result.status.providerSucceeded, true);
  assert.ok(result.status.providerErrors.some(error => /CAPTCHA/.test(error)));
  const prompt = buildResearchContext(result.status, result.sources);
  assert.match(prompt, /search ran but found no relevant results/);
  assert.doesNotMatch(prompt, /cannot browse/);
});

test('provider failures retain concrete errors instead of looking like an empty successful search', async () => {
  const fetchImpl = async () => response('provider unavailable', 503);
  const result = await searchWeb('Search the internet for the content of Fancy Bear Goes Phishing.', 'quick', null, fetchImpl);

  assert.deepEqual(result.sources, []);
  assert.equal(result.status.outcome, 'failed');
  assert.equal(result.status.executed, true);
  assert.equal(result.status.providerSucceeded, false);
  assert.match(result.status.error, /Google Books: HTTP 503/);
  assert.match(result.status.error, /Bing RSS: HTTP 503/);
  assert.match(buildResearchContext(result.status, []), /LIVE WEB SEARCH FAILED/);
  assert.match(buildResearchContext(result.status, []), /HTTP 503/);
});

test('a requested search with no query is reported as not executed, not as provider failure', async () => {
  const result = await searchWeb('', 'quick', null, async () => {
    throw new Error('No provider should be called');
  });
  assert.equal(result.status.requested, true);
  assert.equal(result.status.executed, false);
  assert.equal(result.status.outcome, 'not_executed');
  assert.equal(result.status.error, '');
  assert.match(buildResearchContext(result.status, []), /no search query could be executed/);
});

test('deep research preserves sources matched to later focused queries', async () => {
  const fetchImpl = async rawUrl => {
    const url = new URL(String(rawUrl));
    if (url.hostname === 'www.bing.com') {
      const query = url.searchParams.get('q') || '';
      if (query.startsWith('React performance')) return response(rss([
        { title: 'React performance guide', url: 'https://react.example/performance', description: 'A guide to React application performance.' }
      ]));
      if (query.startsWith('Vue performance')) return response(rss([
        { title: 'Vue performance guide', url: 'https://vue.example/performance', description: 'A guide to Vue application performance.' }
      ]));
      return response(rss([]));
    }
    if (url.hostname === 'html.duckduckgo.com') return response('<html><body>Verify you are human</body></html>');
    throw new Error('Unexpected search provider');
  };
  const result = await searchWeb('Compare React and Vue on performance', 'deep', null, fetchImpl);
  assert.ok(result.sources.some(source => source.url === 'https://react.example/performance'));
  assert.ok(result.sources.some(source => source.url === 'https://vue.example/performance'));
});

test('quick search refines once when the first query returns no relevant results', async () => {
  const requestedQueries = [];
  const fetchImpl = async rawUrl => {
    const url = new URL(String(rawUrl));
    if (url.hostname === 'www.bing.com') {
      const query = url.searchParams.get('q') || '';
      requestedQueries.push(query);
      return query === 'battery charging regulation'
        ? response(rss([]))
        : response(rss([
          { title: 'Battery charging regulation guidance', url: 'https://energy.example/charging', description: 'Official battery charging regulation and safety guidance.' }
        ]));
    }
    if (url.hostname === 'html.duckduckgo.com') return response('<html><body>Verify you are human</body></html>');
    throw new Error('Unexpected search provider');
  };
  const result = await searchWeb('battery charging regulation', 'quick', null, fetchImpl);

  assert.equal(requestedQueries.length, 2);
  assert.equal(requestedQueries[0], 'battery charging regulation');
  assert.match(requestedQueries[1], /primary sources evidence/);
  assert.equal(result.queries.length, 2);
  assert.equal(result.sources.length, 1);
});


test('Brave LLM Context supplies extracted page evidence and source metadata when configured', async () => {
  const previousKey = process.env.BRAVE_SEARCH_API_KEY;
  process.env.BRAVE_SEARCH_API_KEY = 'test-brave-key';
  const requested = [];
  const fetchImpl = async (rawUrl, options = {}) => {
    const url = new URL(String(rawUrl));
    requested.push({ url, headers: options.headers || {} });
    if (url.hostname === 'api.search.brave.com') {
      assert.equal(url.pathname, '/res/v1/llm/context');
      assert.equal(url.searchParams.get('safesearch'), 'strict');
      assert.equal(url.searchParams.get('context_threshold_mode'), 'balanced');
      return new Response(JSON.stringify({
        grounding: { generic: [{
          url: 'https://www.raspberrypi.com/documentation/computers/raspberry-pi.html',
          title: 'Raspberry Pi computer documentation',
          snippets: ['Raspberry Pi 5 technical specifications and hardware documentation.']
        }] },
        sources: {
          'https://www.raspberrypi.com/documentation/computers/raspberry-pi.html': {
            title: 'Raspberry Pi computer documentation',
            hostname: 'raspberrypi.com',
            age: ['November 25, 2026', '2026-11-25', '1 day ago', '2026-11-25T12:00:00Z']
          }
        }
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.hostname === 'www.bing.com') return response(rss([]));
    throw new Error('Unexpected search provider: ' + url.hostname);
  };
  try {
    const result = await searchWeb('Raspberry Pi 5 hardware specifications', 'quick', null, fetchImpl);
    assert.equal(result.status.outcome, 'sources_retrieved');
    assert.ok(result.sources.some(source => source.url.includes('raspberrypi.com/documentation')));
    const braveAttempt = result.attempts.find(attempt => attempt.provider === 'Brave LLM Context');
    assert.equal(braveAttempt?.succeeded, true);
    assert.equal(new URL(requested[0].url).searchParams.get('maximum_number_of_tokens'), '8192');
    assert.equal(requested[0].headers['X-Subscription-Token'], 'test-brave-key');
  } finally {
    if (previousKey === undefined) delete process.env.BRAVE_SEARCH_API_KEY;
    else process.env.BRAVE_SEARCH_API_KEY = previousKey;
  }
});

test('research context carries today\'s date and rules for "latest" questions', () => {
  const status = { providerSucceeded: true, executed: true };
  const sources = [{ title: 'Example video', url: 'https://example.com/v', snippet: 'A video', relevance: 'high' }];
  const prompt = buildResearchContext(status, sources, new Date('2026-12-01T12:00:00Z'));
  assert.match(prompt, /TODAY'S DATE: 2026-12-01/);
  assert.match(prompt, /"latest", "newest" or "most recent"/);
  assert.match(prompt, /Never fill that gap/);
});

test('Tavily supplies sources when TAVILY_API_KEY is configured, and failures fall back to RSS', async () => {
  const previousKey = process.env.TAVILY_API_KEY;
  process.env.TAVILY_API_KEY = 'tvly-test-key';
  const query = 'Raspberry Pi 5 hardware specifications';
  try {
    let seen;
    const ok = async (rawUrl, options = {}) => {
      const url = new URL(String(rawUrl));
      if (url.hostname === 'api.tavily.com') {
        seen = { method: options.method, auth: options.headers.Authorization, body: JSON.parse(options.body) };
        return new Response(JSON.stringify({ results: [{ title: 'Raspberry Pi 5 specifications', url: 'https://www.raspberrypi.com/products/raspberry-pi-5/', content: 'Raspberry Pi 5 hardware specifications: quad-core Cortex-A76 processor.', score: 0.9, published_date: '2026-11-25' }] }), { status: 200 });
      }
      return response(rss([]));
    };
    const result = await searchWeb(query, 'deep', null, ok);
    assert.equal(result.status.outcome, 'sources_retrieved');
    assert.equal(seen.method, 'POST');
    assert.equal(seen.auth, 'Bearer tvly-test-key');
    assert.equal(seen.body.search_depth, 'advanced');
    assert.ok(result.sources.some(s => s.url.includes('raspberrypi.com/products')));
    assert.equal(result.attempts.find(a => a.provider === 'Tavily')?.succeeded, true);

    const failing = async (rawUrl) => new URL(String(rawUrl)).hostname === 'api.tavily.com'
      ? new Response('{}', { status: 401 })
      : response(rss([{ title: 'Raspberry Pi 5 hardware specifications', url: 'https://example.com/pi5', description: 'Raspberry Pi 5 hardware specifications overview' }]));
    const fallback = await searchWeb(query, 'quick', null, failing);
    assert.equal(fallback.attempts.find(a => a.provider === 'Tavily')?.error, 'HTTP 401');
    assert.ok(fallback.sources.length >= 1);
  } finally {
    if (previousKey === undefined) delete process.env.TAVILY_API_KEY;
    else process.env.TAVILY_API_KEY = previousKey;
  }
});

test('a handle query such as Mr-A-Hacker rejects pages that only share the generic word "hacker"', async () => {
  const fresh = new Date().toUTCString();
  const fetchImpl = async url => String(url).includes('bing.com')
    ? response(rss([
        { title: 'Man sentenced after beating elderly relative', url: 'https://news.example/assault', description: 'Local news. Related: how a hacker stole data. Beating of an elderly man.', pubDate: fresh },
        { title: 'Mr-A-Hacker - GitHub', url: 'https://github.com/Mr-A-Hacker', description: 'Mr-A-Hacker has 3 repositories available.' }
      ]))
    : response('', 404);
  const result = await searchWeb('Mr-A-Hacker', 'quick', null, fetchImpl);
  assert.deepEqual(result.sources.map(source => source.url), ['https://github.com/Mr-A-Hacker']);
});

test('a handle query with no matching page reports no relevant sources instead of unrelated news', async () => {
  const fetchImpl = async url => String(url).includes('bing.com')
    ? response(rss([{ title: 'Teen arrested over robbery', url: 'https://news.example/robbery', description: 'A hacker was also mentioned in this article about a beating.' }]))
    : response('', 404);
  const result = await searchWeb('Mr-A-Hacker', 'quick', null, fetchImpl);
  assert.equal(result.sources.length, 0);
  assert.equal(result.status.outcome, 'no_relevant_sources');
});

test('deep research runs its focused queries at the same time and Tavily is asked for news on news questions', async () => {
  const { searchWeb } = await import('../web-search.js');
  const calls = []; let live = 0, peak = 0;
  const saved = process.env.TAVILY_API_KEY; process.env.TAVILY_API_KEY = 'test-key';
  try {
    const fetchImpl = async (url, init = {}) => {
      live++; peak = Math.max(peak, live);
      await new Promise(done => setTimeout(done, 15));
      live--;
      if (String(url).includes('api.tavily.com')) {
        const body = JSON.parse(init.body); calls.push(body);
        return new Response(JSON.stringify({ results: [{ title: 'Battery news today', url: 'https://example.com/battery-' + calls.length, content: 'latest battery news today about solid state batteries', score: 0.9 }] }), { status: 200 });
      }
      return new Response('<rss><channel></channel></rss>', { status: 200 });
    };
    await searchWeb('latest solid state battery news today', 'deep', null, fetchImpl);
  } finally { if (saved === undefined) delete process.env.TAVILY_API_KEY; else process.env.TAVILY_API_KEY = saved; }
  assert.ok(calls.length >= 2, 'deep mode searches more than one query');
  assert.ok(calls.every(call => call.topic === 'news'), 'news questions ask Tavily for the news topic');
  assert.ok(peak >= 2, 'queries overlap in time instead of running one by one');
});

test('Wikipedia keyless search supplies sources when the scraped engines return nothing', async () => {
  const saved = { t: process.env.TAVILY_API_KEY, b: process.env.BRAVE_SEARCH_API_KEY };
  delete process.env.TAVILY_API_KEY; delete process.env.BRAVE_SEARCH_API_KEY;
  try {
    const fake = async url => {
      if (String(url).includes('wikipedia.org')) return new Response(JSON.stringify({ query: { search: [
        { title: 'Raspberry Pi', snippet: 'The <span class="searchmatch">Raspberry</span> Pi is a series of small single-board computers', timestamp: '2026-11-01T00:00:00Z' },
        { title: 'Raspberry Pi OS', snippet: 'Raspberry Pi OS is a Debian-based operating system for the Raspberry Pi', timestamp: '2026-10-01T00:00:00Z' }] } }), { status: 200 });
      throw new Error('blocked');
    };
    const result = await searchWeb('what is a Raspberry Pi single-board computer', 'quick', null, fake);
    assert.ok(result.sources.length >= 1);
    assert.ok(result.sources.every(s => s.url.startsWith('https://en.wikipedia.org/wiki/')));
    assert.equal(result.status.providerSucceeded, true);
  } finally {
    if (saved.t) process.env.TAVILY_API_KEY = saved.t; if (saved.b) process.env.BRAVE_SEARCH_API_KEY = saved.b;
  }
});
