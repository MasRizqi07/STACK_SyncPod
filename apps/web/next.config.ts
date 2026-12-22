import fs from 'node:fs';
import path from 'node:path';
import type { NextConfig } from 'next';

// Load monorepo root .env in real/dev mode without overriding shell/CI env vars (D40).
if (process.env.NEXT_PUBLIC_REALTIME_MODE !== 'fake') {
  const rootEnvPath = path.resolve(process.cwd(), '../../.env');
  if (fs.existsSync(rootEnvPath) && typeof process.loadEnvFile === 'function') {
    process.loadEnvFile(rootEnvPath);
  }
}

const nextConfig: NextConfig = {
  reactStrictMode: true,
  transpilePackages: ['@syncpod/shared', '@syncpod/db'],
  env: {
    NEXT_PUBLIC_REALTIME_MODE: process.env.NEXT_PUBLIC_REALTIME_MODE ?? 'real',
    NEXT_PUBLIC_REALTIME_URL: process.env.NEXT_PUBLIC_REALTIME_URL ?? 'http://localhost:4000',
  },
  webpack: (config) => {
    config.resolve = config.resolve ?? {};
    config.resolve.extensionAlias = {
      ...(config.resolve.extensionAlias ?? {}),
      '.js': ['.ts', '.tsx', '.js'],
      '.mjs': ['.mts', '.mjs'],
    };
    return config;
  },
};

export default nextConfig;
