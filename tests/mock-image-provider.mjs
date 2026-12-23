/* Test-only preload: stands in for Brave Image Search and Wikimedia Commons so the real server can run the image flow
   without the internet. A query containing "failcase" makes both providers fail, "emptycase" makes both answer with no
   pictures, and "bravefail" fails only Brave. Everything else (including the mock model API) is passed on untouched. */
const realFetch = globalThis.fetch;
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' ? input : input.url);
  if (url.hostname === 'api.search.brave.com' && url.pathname === '/res/v1/images/search') {
    if (init.headers?.['X-Subscription-Token'] !== 'test-brave-key') return json({}, 401);
    const q = url.searchParams.get('q') || '';
    if (/slowcase/.test(q)) await new Promise(r => setTimeout(r, 2500));
    if (/failcase|bravefail/.test(q)) return json({}, 500);
    if (/emptycase/.test(q)) return json({ results: [] });
    return json({ results: [1, 2, 3].map(n => ({
      title: `${q} photo ${n}`, url: `https://pictures${n}.example.test/${encodeURIComponent(q)}`, source: `pictures${n}.example.test`, confidence: 'high',
      thumbnail: { src: `https://imgs.search.brave.com/mock${n}/rs:fit:500:0:0/g:ce/img${n}`, width: 500, height: 300 + n * 40 },
      properties: { url: `https://pictures${n}.example.test/original${n}.jpg`, width: 2000, height: 1200 }
    })) });
  }
  if (url.hostname === 'commons.wikimedia.org') {
    const q = url.searchParams.get('gsrsearch') || '';
    if (/failcase/.test(q)) return json({}, 503);
    if (/emptycase/.test(q)) return json({ batchcomplete: true });
    return json({ query: { pages: [1, 2].map(n => ({ index: n, title: `File:Mock_${n}.jpg`, imageinfo: [{ mime: 'image/jpeg', thumburl: `https://upload.wikimedia.org/mock/${n}/800px-Mock_${n}.jpg`, thumbwidth: 800, thumbheight: 600, url: `https://upload.wikimedia.org/mock/${n}/Mock_${n}.jpg`, descriptionurl: `https://commons.wikimedia.org/wiki/File:Mock_${n}.jpg`, extmetadata: { LicenseShortName: { value: 'CC BY 4.0' }, Artist: { value: 'Sam Example' } } }] })) } });
  }
  return realFetch(input, init);
};
