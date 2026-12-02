import 'dotenv/config';
import express from 'express';
import http from 'node:http';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import { Server } from 'socket.io';
import { authRouter } from './routes/auth';
import { chatRouter } from './routes/chat';
import { attachSocketHandlers } from './sockets';
import { originGuard } from './lib/origin';
import { HttpError } from './lib/http-error';
import { prisma } from './lib/prisma';
import { cleanupTemporaryMediaFiles } from './services/media-storage';
import { cleanupAbandonedUploads } from './services/chunked-upload';

const app = express();
const server = http.createServer(app);
const allowedOrigins = (process.env.WEB_ORIGIN || 'http://localhost:3000')
  .split(',')
  .map((value) => value.trim())
  .filter(Boolean);

app.set('trust proxy', Number(process.env.TRUST_PROXY || 1));
app.disable('x-powered-by');
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    // Next.js uses inline bootstrap scripts; CSP is handled at the reverse proxy.
    contentSecurityPolicy: false
  })
);
app.use(
  cors({
    origin: (origin, callback) => {
      // Do not throw here: a rejected origin should fall through to the CSRF
      // guard below so it gets a clean 403 instead of a 500 error page.
      return callback(null, !origin || allowedOrigins.includes(origin));
    },
    credentials: true
  })
);
const jsonParser = express.json({ limit: '32kb' });
const chunkPutPattern = /^\/api\/chat\/media\/uploads\/[^/]+\/chunks\/\d+$/;
app.use((req, res, next) => {
  // Media uploads stream their raw body to disk; the JSON parser must not
  // consume or buffer it, even if a client labels the file application/json.
  if (req.method === 'POST' && req.path === '/api/chat/media') return next();
  // Chunk bodies are raw bytes too, and each one is small by design.
  if (req.method === 'PUT' && chunkPutPattern.test(req.path)) return next();
  return jsonParser(req, res, next);
});
app.use(cookieParser());
app.use(originGuard);

const health = (_req: express.Request, res: express.Response) =>
  res.json({
    ok: true,
    service: 'private-duo-api',
    version: process.env.npm_package_version || '1.0.0',
    time: new Date().toISOString()
  });

app.get('/health', health);
app.get('/api/health', health);
app.use('/api/auth', authRouter);
app.use('/api/chat', chatRouter);

app.use((_req, res) => res.status(404).json({ error: 'Not found' }));

app.use(
  (
    error: unknown,
    _req: express.Request,
    res: express.Response,
    _next: express.NextFunction
  ) => {
    const status = error instanceof HttpError ? error.status : 500;
    const message =
      error instanceof HttpError ? error.message : 'Unexpected server error';
    if (status >= 500) console.error('API error', error);
    if (!res.headersSent) res.status(status).json({ error: message });
  }
);

const io = new Server(server, {
  cors: { origin: allowedOrigins, credentials: true },
  maxHttpBufferSize: 1_000_000,
  transports: ['websocket', 'polling'],
  pingTimeout: 25_000,
  pingInterval: 20_000
});

attachSocketHandlers(io);
app.set('io', io);

const port = Number(process.env.PORT || 4000);
server.requestTimeout = 1_800_000;
server.headersTimeout = 120_000;

let uploadCleanupTimer: ReturnType<typeof setInterval> | null = null;

void Promise.all([cleanupTemporaryMediaFiles(), cleanupAbandonedUploads()])
  .then(() => {
    uploadCleanupTimer = setInterval(() => {
      void cleanupAbandonedUploads().catch((error: unknown) => {
        console.error('Failed to clean up abandoned media uploads', error);
      });
    }, 60 * 60 * 1000);
    uploadCleanupTimer.unref();
    server.listen(port, () => {
      console.log(`Study with Game API listening on ${port}`);
      console.log(`Allowed web origins: ${allowedOrigins.join(', ')}`);
    });
  })
  .catch((error: unknown) => {
    console.error('Failed to prepare private media storage', error);
    process.exitCode = 1;
  });

async function shutdown(signal: string) {
  console.log(`Received ${signal}; shutting down.`);
  if (uploadCleanupTimer) clearInterval(uploadCleanupTimer);
  io.close();
  server.close(async () => {
    await prisma.$disconnect().catch(() => undefined);
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
