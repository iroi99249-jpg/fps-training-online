import test from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { startServer } from '../server/server.js';

function waitForOpen(ws) {
  if (ws.readyState === WebSocket.OPEN) return Promise.resolve();
  return new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
}

function waitForMessage(ws, type) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for WebSocket message: ${type}`));
    }, 3000);
    const onMessage = (data) => {
      let message;
      try { message = JSON.parse(data.toString()); } catch { return; }
      if (message.type !== type) return;
      cleanup();
      resolve(message);
    };
    const onError = (error) => {
      cleanup();
      reject(error);
    };
    function cleanup() {
      clearTimeout(timer);
      ws.off('message', onMessage);
      ws.off('error', onError);
    }
    ws.on('message', onMessage);
    ws.on('error', onError);
  });
}

test('replacing a socket during reconnect does not disconnect the new socket', async () => {
  const account = {
    handle: async () => false,
    sessionFromRequest: () => null,
    isOwner: () => false,
    store: { recordMatch: async () => {} },
  };
  const server = await startServer({ port: 0, account });
  const first = new WebSocket(`ws://127.0.0.1:${server.port}`);
  let second;

  try {
    await waitForOpen(first);
    const firstJoinedPromise = waitForMessage(first, 'joined');
    first.send(JSON.stringify({ type: 'createRoom', name: 'first', isPublic: true }));
    const firstJoined = await firstJoinedPromise;

    second = new WebSocket(`ws://127.0.0.1:${server.port}`);
    await waitForOpen(second);
    const oldSocketClosed = new Promise((resolve) => first.once('close', resolve));
    const secondJoinedPromise = waitForMessage(second, 'joined');
    second.send(JSON.stringify({ type: 'reconnect', token: firstJoined.you.token }));
    await secondJoinedPromise;
    await oldSocketClosed;

    const room = [...server.rooms.rooms.values()][0];
    const member = room.members.get(firstJoined.you.id);
    assert.equal(member.connected, true, 'stale socket close must not mark the member offline');

    const pongPromise = waitForMessage(second, 'pong');
    second.send(JSON.stringify({ type: 'ping', t: 'new-socket-alive' }));
    const pong = await pongPromise;
    assert.equal(pong.t, 'new-socket-alive');
  } finally {
    if (first.readyState === WebSocket.OPEN || first.readyState === WebSocket.CONNECTING) first.terminate();
    if (second && (second.readyState === WebSocket.OPEN || second.readyState === WebSocket.CONNECTING)) second.terminate();
    await server.close();
  }
});
