import { createRequire } from 'node:module';
import { signRealtimeToken } from '../packages/shared/dist/server/realtime-token.js';
import { createRealtimeServer } from '../apps/realtime/dist/server.js';
import { MemoryRealtimeStore } from '../apps/realtime/dist/store/memory-store.js';

const requireFromRealtime = createRequire(new URL('../apps/realtime/package.json', import.meta.url));
const { io: createIoClient } = requireFromRealtime('socket.io-client');

const POD_COUNT = 5;
const CLIENTS_PER_POD = 4;
const PINGS_PER_CLIENT = 10;
const P95_TARGET_MS = 200;
const SECRET = 'syncpod-nfr1-load-test-secret-minimum-32-chars-ok';

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx];
}

function emitAck(socket, event, payload) {
  return new Promise((resolve) => {
    const start = performance.now();
    socket.emit(event, payload, (res) => {
      resolve({ res, rttMs: performance.now() - start });
    });
  });
}

async function run() {
  const store = new MemoryRealtimeStore();
  const server = await createRealtimeServer({
    port: 0,
    webOrigin: 'http://localhost:3000',
    jwtSecret: SECRET,
    store,
    matchIntervalMs: 0,
    geminiMock: true,
  });

  const sockets = [];
  const rtts = [];

  try {
    for (let p = 0; p < POD_COUNT; p += 1) {
      const podId = `load-pod-${p + 1}`;
      const members = [];
      for (let c = 0; c < CLIENTS_PER_POD; c += 1) {
        const uid = `load-u-${p + 1}-${c + 1}`;
        store.registerUser({
          id: uid,
          email: `${uid}@demo.syncpod.local`,
          name: `Student ${p + 1}-${c + 1}`,
          universityName: 'ITATS',
        });
        members.push({
          userId: uid,
          name: `Student ${p + 1}-${c + 1}`,
          universityName: 'ITATS',
          role: c === 0 ? 'LEADER' : 'MEMBER',
          status: 'IN_FOCUS',
          focusedSec: 0,
          joinedAt: Date.now() + c,
        });
      }

      store.seedPod({
        podId,
        module: {
          id: 'mod-dijkstra',
          title: 'Traversal Graf dan Dijkstra',
          path: ['Struktur Data', 'Graf', 'Traversal Graf dan Dijkstra'],
        },
        phase: 'FOCUS',
        round: 1,
        phaseEndsAt: Date.now() + 600_000,
        pausedRemainingMs: null,
        focusDurationSec: 600,
        breakDurationSec: 120,
        leaderId: members[0].userId,
        notesSnapshot: '',
        yjsState: null,
        startedAt: Date.now(),
        endedAt: null,
        members,
        questions: [],
      });

      for (const m of members) {
        const { token } = await signRealtimeToken({ userId: m.userId, secret: SECRET });
        const socket = await new Promise((resolve, reject) => {
          const s = createIoClient(`http://127.0.0.1:${server.port}`, {
            transports: ['websocket'],
            auth: { token },
            reconnection: false,
          });
          s.once('connect', () => resolve(s));
          s.once('connect_error', reject);
        });
        sockets.push({ socket, podId, userId: m.userId });
        const joinRes = await emitAck(socket, 'pod:join', { podId });
        if (!joinRes.res?.ok) {
          throw new Error(`Join failed for ${m.userId}: ${JSON.stringify(joinRes.res)}`);
        }
        rtts.push(joinRes.rttMs);
      }
    }

    await Promise.all(
      sockets.map(async ({ socket, podId }) => {
        for (let i = 0; i < PINGS_PER_CLIENT; i += 1) {
          const status = i % 2 === 0 ? 'TAKING_NOTES' : 'IN_FOCUS';
          const out = await emitAck(socket, 'presence:set', { podId, status });
          if (!out.res?.ok) {
            throw new Error(`presence:set failed: ${JSON.stringify(out.res)}`);
          }
          rtts.push(out.rttMs);
        }
      }),
    );

    rtts.sort((a, b) => a - b);
    const p50 = percentile(rtts, 50);
    const p95 = percentile(rtts, 95);
    const max = rtts[rtts.length - 1] ?? 0;

    console.log('=== SYNCPOD NFR-1 LOAD TEST (5 pods x 4 clients = 20 concurrent clients) ===');
    console.log(`Samples: ${rtts.length}`);
    console.log(`p50 RTT: ${p50.toFixed(2)} ms`);
    console.log(`p95 RTT: ${p95.toFixed(2)} ms (target < ${P95_TARGET_MS} ms)`);
    console.log(`max RTT: ${max.toFixed(2)} ms`);

    if (p95 >= P95_TARGET_MS) {
      console.error(`FAIL: p95 RTT (${p95.toFixed(2)} ms) exceeded ${P95_TARGET_MS} ms`);
      process.exitCode = 1;
    } else {
      console.log('RESULT: PASS');
    }
  } finally {
    for (const { socket } of sockets) socket.close();
    await server.close();
  }
}

await run();
