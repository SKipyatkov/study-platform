import { createHmac, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';

const values = Object.fromEntries((await readFile(new URL('../infra/livekit/local/runtime.env', import.meta.url), 'utf8')).trim().split('\n').map(line => line.split('=')));
const api = values.LIVEKIT_API_URL, url = values.LIVEKIT_URL;
if (api !== 'http://127.0.0.1:7880' || url !== 'ws://127.0.0.1:7880') throw new Error('Smoke разрешён только для локального loopback LiveKit');
const room = `protocol-smoke-${randomUUID()}`;
const rotatedRoom = `${room}-rotated`;
function token(video) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000), body = `${encode({alg: 'HS256', typ: 'JWT'})}.${encode({iss: values.LIVEKIT_API_KEY, sub: 'local-protocol-smoke', nbf: now - 1, exp: now + 60, video})}`;
  return `${body}.${createHmac('sha256', values.LIVEKIT_API_SECRET).update(body).digest('base64url')}`;
}
const serviceToken = token({roomCreate: true, roomList: true, roomAdmin: true, room});
const joinToken = token({roomJoin: true, room, canPublish: false, canSubscribe: false});
async function rpc(method, body) {
  const r = await fetch(`${api}/twirp/livekit.RoomService/${method}`, {method: 'POST', headers: {'content-type': 'application/json', authorization: `Bearer ${serviceToken}`}, body: JSON.stringify(body), signal: AbortSignal.timeout(5000)});
  assert.ok(r.ok, `${method} HTTP ${r.status}`); return r.json();
}
function signalConnect(accessToken = joinToken) {
  return new Promise(resolve => {
    const query = new URLSearchParams({access_token: accessToken, auto_subscribe: '0', protocol: '15', sdk: 'js', version: '2.9.9'});
    const socket = new WebSocket(`${url}/rtc?${query}`);
    let finished = false;
    const finish = connected => {if (finished) return; finished = true; clearTimeout(timer); socket.close(); resolve(connected);};
    const timer = setTimeout(() => finish(false), 5000);
    socket.addEventListener('open', () => finish(true));
    socket.addEventListener('error', () => finish(false));
    socket.addEventListener('close', () => finish(false));
  });
}
try {
  const health = await fetch(api, {signal: AbortSignal.timeout(5000)}); assert.ok(health.ok, `health HTTP ${health.status}`);
  assert.equal(await signalConnect(), false, 'Join JWT must not auto-create a missing room');
  await rpc('CreateRoom', {name: room, max_participants: 9, empty_timeout: 60});
  assert.ok((await rpc('ListRooms', {names: [room]})).rooms.some(r => r.name === room));
  assert.equal(await signalConnect(), true, 'Valid room token must complete a signaling WebSocket handshake');
  await rpc('DeleteRoom', {room});
  assert.equal(await signalConnect(), false, 'Cached valid JWT must not recreate the deleted room');
  await rpc('CreateRoom', {name: rotatedRoom, max_participants: 9, empty_timeout: 60});
  const rotatedToken = token({roomJoin: true, room: rotatedRoom, canPublish: false, canSubscribe: false});
  assert.equal(await signalConnect(), false, 'An old generation token must remain denied while a differently named room exists');
  assert.equal(await signalConnect(rotatedToken), true, 'The new generation room must accept only its own token');
  console.log(JSON.stringify({status: 'passed', health: true, createListDelete: true, signalingHandshake: true, missingRoomDenied: true, cachedTokenAfterDeleteDenied: true, rotatedRoomTokenSeparation: true, mediaVerified: false, recordingVerified: false}));
} finally {
  for (const name of [room, rotatedRoom]) {
    try {await rpc('DeleteRoom', {room: name});} catch {/* No token or error details printed. */}
  }
}
