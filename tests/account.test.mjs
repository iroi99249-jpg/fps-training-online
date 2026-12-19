import { test } from 'node:test';
import assert from 'node:assert/strict';
import { signSession, verifySession, AccountStore, accountConfig } from '../server/account.js';

test('session sign/verify roundtrip and tamper rejection', () => {
  const token = signSession({ id: '123', name: 'tomo', exp: Date.now() + 60000 }, 'secret');
  assert.equal(verifySession(token, 'secret').id, '123');
  assert.equal(verifySession(token, 'wrong'), null);
  assert.equal(verifySession(token + 'x', 'secret'), null);
  const expired = signSession({ id: '123', exp: Date.now() - 1 }, 'secret');
  assert.equal(verifySession(expired, 'secret'), null);
});

test('memory account store records match stats and settings', async () => {
  const store = new AccountStore(accountConfig({}));
  await store.recordMatch([{ id: '1', name: 'a', kills: 20, deaths: 5, won: true }]);
  await store.recordMatch([{ id: '1', name: 'a', kills: 10, deaths: 20, won: false }]);
  await store.saveSettings('1', { sens: 1.5 });
  const acc = await store.getAccount('1', 'a');
  assert.equal(acc.kills, 30);
  assert.equal(acc.deaths, 25);
  assert.equal(acc.wins, 1);
  assert.equal(acc.matches, 2);
  assert.equal(acc.settings.sens, 1.5);
});
