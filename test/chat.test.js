import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { boot, openWs, sleep } from './helpers.js';

let t;
before(async () => { t = await boot(); });
after(async () => { await t.close(); });

const say = (token, text) => t.call('POST', '/api/matches/demo/chat', { token, body: { text } });

test('chat requires auth and validates text', async () => {
  const f = await t.signup();
  assert.equal((await say(undefined, 'hello')).status, 401);
  assert.equal((await say(f.token, '')).status, 400);
  assert.equal((await say(f.token, '   ')).status, 400);
  assert.equal((await t.call('POST', '/api/matches/demo/chat', { token: f.token, body: { text: 42 } })).status, 400);
  assert.equal((await say(f.token, 'x'.repeat(301))).status, 400);
  assert.equal((await t.call('POST', '/api/matches/nope/chat', { token: f.token, body: { text: 'hi' } })).status, 404);
});

test('messages are stored, returned and pushed to everyone in the room in realtime', async () => {
  const f = await t.signup('Priya');
  const room = openWs(t.base);
  await room.opened;
  await room.waitFor((m) => m.type === 'hello');
  const other = openWs(t.base, 'matchId=archive-1');
  await other.opened;
  await other.waitFor((m) => m.type === 'hello');
  const r = await say(f.token, '  What a   six!  ');
  assert.equal(r.status, 201);
  assert.equal(r.body.message.text, 'What a six!', 'whitespace normalised');
  const pushed = await room.waitFor((m) => m.type === 'chat', 1000);
  assert.equal(pushed.text, 'What a six!');
  assert.equal(pushed.name, f.user.name);
  assert.equal(pushed.userId, f.user.id);
  await sleep(100);
  assert.equal(other.messages.filter((m) => m.type === 'chat').length, 0, 'rooms are per match');
  const hist = await t.call('GET', '/api/matches/demo/chat');
  assert.equal(hist.body.messages.at(-1).text, 'What a six!');
  room.close();
  other.close();
});

test('rate limit: 5 messages per 10 seconds per fan, sliding window, other fans unaffected', async () => {
  const f = await t.signup();
  const g = await t.signup();
  const codes = [];
  for (let i = 0; i < 7; i += 1) {
    const r = await say(f.token, `message number ${i}`);
    codes.push(r.status);
    if (r.status === 429) {
      assert.ok(Number(r.headers.get('retry-after')) >= 1);
      assert.equal(r.body.code, 'rate_limited');
    }
  }
  assert.deepEqual(codes, [201, 201, 201, 201, 201, 429, 429]);
  assert.equal((await say(g.token, 'I am a different fan')).status, 201);
});

test('abuse is blocked with HTTP 422 (rules layer), and a blocked message does not use a rate-limit slot', async () => {
  const f = await t.signup();
  const abusive = ['you are a stupid idiot', 'f u c k this', 'I will kill you', 'sh1t umpire, you worthless trash', 'chutiya umpire'];
  for (const text of abusive) {
    const r = await say(f.token, text);
    assert.equal(r.status, 422, text);
    assert.equal(r.body.code, 'message_blocked');
    assert.ok(r.body.category);
  }
  // none of those counted against the 5-per-10s allowance
  for (let i = 0; i < 5; i += 1) assert.equal((await say(f.token, `clean message ${i}`)).status, 201);
  const hist = (await t.call('GET', '/api/matches/demo/chat')).body.messages.map((m) => m.text);
  assert.ok(!hist.some((x) => /idiot|kill|chutiya/.test(x)), 'blocked messages are never stored or shown');
});

test('passionate banter and innocent words are not blocked (no Scunthorpe problem)', async () => {
  const f = await t.signup();
  const ok = ['What a SIX!!! Come on Hawks!', 'Terrible shot selection honestly', 'classic assistant coach move', 'Umpire needs glasses lol'];
  for (const text of ok) assert.equal((await say(f.token, text)).status, 201, text);
});

test('LLM moderation catches what rules cannot, and fails OPEN when the provider is down', async () => {
  const verdictFor = (text) => (/vermin/.test(text) ? { block: true, category: 'hate', reason: 'dehumanising language' } : { block: false, category: 'none', reason: '' });
  let down = false;
  const fetchImpl = async (url, init) => {
    if (down) throw new Error('provider down');
    const user = JSON.parse(init.body).messages[1].content;
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(verdictFor(user)) } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const ai = await boot({ cfg: { llm: { apiKey: 'k', baseUrl: 'http://llm.test/v1', model: 'm', timeoutMs: 1000 } }, fetchImpl });
  try {
    const f = await ai.signup();
    const sendAi = (text) => ai.call('POST', '/api/matches/demo/chat', { token: f.token, body: { text } });
    const blocked = await sendAi('those fans are all subhuman vermin');
    assert.equal(blocked.status, 422);
    assert.equal(blocked.body.moderation, 'llm');
    assert.equal((await sendAi('lovely cover drive from the captain')).status, 201);
    down = true;
    assert.equal((await sendAi('another sensible cricket comment')).status, 201, 'chat keeps flowing when the LLM is down');
    assert.equal((await sendAi('you absolute idiot')).status, 422, 'local rules still protect the room while the LLM is down');
  } finally {
    await ai.close();
  }
});
