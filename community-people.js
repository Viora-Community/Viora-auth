/* Everyone who has signed up, for Community's friend list. Accounts are already saved under users/ at sign-up,
   so this only reads them: every account is listed (no cap), only new or old records are re-read, and a failed
   read keeps the copy from last time instead of dropping the person. */
export function createPeopleList({ listKeys, getJson, now = () => Date.now(), maxAge = 10 * 60e3 }) {
  const cache = new Map(); // object key -> { row, at }
  async function people() {
    const keys = [];
    let token = '';
    do {
      const page = await listKeys('users/', token, 1000);
      keys.push(...page.keys);
      token = page.truncated ? page.nextToken : '';
    } while (token);
    const present = new Set(keys);
    for (const key of cache.keys()) if (!present.has(key)) cache.delete(key); // deleted accounts leave the list
    const due = keys.filter(key => !cache.has(key) || now() - cache.get(key).at > maxAge);
    for (let i = 0; i < due.length; i += 25) {
      await Promise.all(due.slice(i, i + 25).map(async key => {
        try { cache.set(key, { row: await getJson(key), at: now() }); } catch {}
      }));
    }
    return [...cache.values()].map(x => x.row).filter(row => row?.email && row.status !== 'suspended')
      .map(row => ({ email: row.email, name: row.name || '', bio: row.bio || '', picture: row.picture || '', pictureRemoved: !!row.pictureRemoved }));
  }
  people.forget = key => { cache.delete(key); }; // read again after a profile change
  return people;
}
