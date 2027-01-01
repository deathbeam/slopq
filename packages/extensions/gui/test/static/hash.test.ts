import assert from 'node:assert/strict';
import test from 'node:test';

import { parseHash, sessionHash, sessionUrl } from '../../static/url.ts';

test('hash parsing and building keep session and item params', () => {
  assert.deepEqual(parseHash(''), { token: null, sessionId: null, itemId: null });
  assert.deepEqual(parseHash('#session=s1'), {
    token: null,
    sessionId: 's1',
    itemId: null,
  });
  assert.deepEqual(parseHash('#session=s1&item=m1%3A0'), {
    token: null,
    sessionId: 's1',
    itemId: 'm1:0',
  });
  assert.equal(sessionHash('s1'), '#session=s1');
  assert.equal(sessionHash('s1', 'm1:0'), '#session=s1&item=m1%3A0');
  assert.equal(sessionHash(null, 'm1:0'), '');
});

test('rebuilt hashes drop the token and keep session and item params', () => {
  const parsed = parseHash('#token=secret&session=s1&item=m1%3A0');
  assert.deepEqual(parsed, {
    token: 'secret',
    sessionId: 's1',
    itemId: 'm1:0',
  });
  assert.equal(sessionHash(parsed.sessionId, parsed.itemId), '#session=s1&item=m1%3A0');
  const tokenOnly = parseHash('#token=secret');
  assert.equal(sessionHash(tokenOnly.sessionId, tokenOnly.itemId), '');
});

test('session urls never contain the token', () => {
  Object.assign(globalThis, {
    location: {
      origin: 'http://127.0.0.1:1',
      pathname: '/',
      hash: '#token=secret',
    },
  });
  const url = sessionUrl('s1', 'm1:0');
  assert.equal(url, 'http://127.0.0.1:1/#session=s1&item=m1%3A0');
  assert.ok(!url.includes('token'));
  assert.ok(!url.includes('secret'));
});
