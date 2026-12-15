// Deliberate security probe: report observed behavior, never pretend it is a pass.
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { RoomServiceClient, AccessToken } from 'livekit-server-sdk';

const env = Object.fromEntries((await readFile(new URL('../infra/livekit/local/runtime.env', import.meta.url), 'utf8')).trim().split('\n').map(line => line.split('=')));
if (env.LIVEKIT_API_URL !== 'http://127.0.0.1:7880' || env.LIVEKIT_URL !== 'ws://127.0.0.1:7880') throw new Error('Probe допускает только локальный видеосервер');
const client = new RoomServiceClient(env.LIVEKIT_API_URL, env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET, {requestTimeout: 4, failover: false});
const room = `revocation-probe-${randomUUID()}`;
let first, second;
function join(token) {
  return new Promise(resolve => {
    const query = new URLSearchParams({access_token: token, protocol: '15', sdk: 'js', version: '2.9.9', auto_subscribe: '0'});
    const socket = new WebSocket(`${env.LIVEKIT_URL}/rtc?${query}`);
    let done = false;
    const timer = setTimeout(() => finish(false), 3000);
    const finish = accepted => {if (done) return; done = true; clearTimeout(timer); resolve({accepted, socket});};
    socket.addEventListener('message', () => finish(true), {once: true});
    socket.addEventListener('error', () => finish(false), {once: true});
    socket.addEventListener('close', () => finish(false), {once: true});
  });
}
try {
  await client.createRoom({name: room, emptyTimeout: 30, departureTimeout: 20});
  const access = new AccessToken(env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET, {identity: 'revocation-probe', ttl: 60});
  access.addGrant({room, roomJoin: true, canSubscribe: false, canPublish: false});
  const token = await access.toJwt();
  first = await join(token);
  if (!first.accepted) throw new Error('Не получен ответ signaling на первичный вход');
  await client.removeParticipant(room, 'revocation-probe');
  second = await join(token);
  console.log(JSON.stringify({server: 'v1.13.11', removedParticipant: true, cachedTokenAcceptedAfterRemoval: second.accepted, strictRevocationVerified: false, observation: second.accepted ? 'cached_token_still_valid' : 'rejoin_not_observed_requires_investigation', mediaVerified: false}));
} finally {
  first?.socket.close(); second?.socket.close();
  try {await client.deleteRoom(room);} catch {/* No secrets or tokenized URLs in error logs. */}
}
