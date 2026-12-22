import fs from 'node:fs';
import path from 'node:path';
import { db } from '@syncpod/db';
import { getEnv } from './env.js';
import { acquireInstanceLock } from './lock/instance-lock.js';
import { createRealtimeServer } from './server.js';

// Load monorepo root .env when running from apps/realtime without overriding shell env vars.
const rootEnvPath = path.resolve(process.cwd(), '../../.env');
if (fs.existsSync(rootEnvPath) && typeof process.loadEnvFile === 'function') {
  process.loadEnvFile(rootEnvPath);
}

const env = getEnv();

// C1.6c: Refuse to boot a second realtime instance against the same PostgreSQL database.
const instanceLock = await acquireInstanceLock(db);

const server = await createRealtimeServer({
  port: env.REALTIME_PORT,
  webOrigin: env.WEB_ORIGIN,
  jwtSecret: env.REALTIME_JWT_SECRET,
  focusDurationSec: env.FOCUS_SECONDS,
  breakDurationSec: env.BREAK_SECONDS,
  maxRounds: env.MAX_ROUNDS,
  podIdleMinutes: env.POD_IDLE_MINUTES,
  appTimezone: env.APP_TIMEZONE,
  demoMode: env.DEMO_MODE === 'true',
  geminiMock: env.GEMINI_MOCK === 'true',
  geminiModel: env.GEMINI_MODEL,
  geminiApiKey: env.GEMINI_API_KEY,
  yjsMaxDocBytes: env.YJS_MAX_DOC_BYTES,
  recoverOnStart: true,
});

console.log(`SyncPod realtime server listening on http://localhost:${server.port}`);

const shutdown = async (): Promise<void> => {
  try {
    await server.close();
  } finally {
    await instanceLock.release().catch(() => undefined);
    await db.$disconnect().catch(() => undefined);
  }
  process.exit(0);
};

process.on('SIGINT', () => {
  void shutdown();
});
process.on('SIGTERM', () => {
  void shutdown();
});
