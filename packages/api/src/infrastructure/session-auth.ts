import { randomBytes } from 'node:crypto';
import type {} from '@fastify/cookie';
import type { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';
import { isTrustedLocalConsoleRequest } from '../utils/loopback-request.js';

export function resolveSessionCookieName(env: NodeJS.ProcessEnv = process.env): string {
  const name = env.CAT_CAFE_SESSION_COOKIE_NAME?.trim() || 'cat_cafe_session';
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(name)) throw new Error('Invalid session cookie name');
  return name;
}
const COOKIE_NAME = resolveSessionCookieName();
const TOKEN_BYTES = 32;
const DEFAULT_USER_ID = 'default-user';
const UNPAIRED_USER_ID = 'unpaired-user';

declare module 'fastify' {
  interface FastifyRequest {
    sessionUserId?: string;
    /** Server-issued proof that this cookie was minted for the configured local owner. */
    sessionIsLocalOwner?: boolean;
    /** Browser-session-only CSRF secret. Never accepted from a caller-controlled identity header. */
    sessionCsrfToken?: string;
    /** Opaque issuance binding used to prove which browser session authorized an owner action. */
    sessionBindingId?: string;
    /** Revalidates the same cookie session after an async privileged operation. */
    assertSessionCurrent?: () => void;
  }
}

const DEFAULT_MAX_SESSIONS = 10_000;

export interface BrowserSessionRecord {
  userId: string;
  isLocalOwner?: boolean;
  csrfToken: string;
  bindingId: string;
}

export class SessionStore {
  private sessions = new Map<string, BrowserSessionRecord>();
  private maxSessions: number;

  constructor(opts?: { maxSessions?: number }) {
    this.maxSessions = opts?.maxSessions ?? DEFAULT_MAX_SESSIONS;
  }

  create(userId: string, options?: { localOwner?: boolean }): string {
    if (this.sessions.size >= this.maxSessions) {
      const oldest = this.sessions.keys().next().value;
      if (oldest !== undefined) this.sessions.delete(oldest);
    }
    const token = randomBytes(TOKEN_BYTES).toString('hex');
    this.sessions.set(token, {
      userId,
      ...(options?.localOwner ? { isLocalOwner: true } : {}),
      csrfToken: randomBytes(TOKEN_BYTES).toString('base64url'),
      bindingId: randomBytes(TOKEN_BYTES).toString('base64url'),
    });
    return token;
  }

  validate(token: string): string | null {
    return this.resolve(token)?.userId ?? null;
  }

  resolve(token: string): BrowserSessionRecord | null {
    if (!token) return null;
    const record = this.sessions.get(token);
    return record ? { ...record } : null;
  }
}

const globalStore = new SessionStore();

/** Read the same session principal used by HTTP; headers cannot replace it. */
export function sessionUserIdForCookies(cookies: Record<string, string | undefined>): string | null {
  const token = cookies[COOKIE_NAME];
  return token ? globalStore.validate(token) : null;
}

/** Resolve the complete server-issued browser session. Caller headers can never manufacture this record. */
export function browserSessionForCookies(cookies: Record<string, string | undefined>): BrowserSessionRecord | null {
  const token = cookies[COOKIE_NAME];
  return token ? globalStore.resolve(token) : null;
}

function sessionAuth(app: FastifyInstance, _opts: Record<string, never>, done: () => void) {
  app.decorateRequest('sessionUserId', undefined);
  app.decorateRequest('sessionIsLocalOwner', undefined);
  app.decorateRequest('sessionCsrfToken', undefined);
  app.decorateRequest('sessionBindingId', undefined);
  app.decorateRequest('assertSessionCurrent', undefined);

  app.addHook('onRequest', (request, _reply, next) => {
    const session = browserSessionForCookies(request.cookies ?? {});
    if (session) {
      request.sessionUserId = session.userId;
      request.sessionIsLocalOwner = session.isLocalOwner === true;
      request.sessionCsrfToken = session.csrfToken;
      request.sessionBindingId = session.bindingId;
      const cookies = { ...request.cookies };
      request.assertSessionCurrent = () => {
        const current = browserSessionForCookies(cookies);
        if (!current || current.userId !== session.userId || current.bindingId !== session.bindingId)
          throw new Error('Authenticated session is no longer current');
      };
    }
    next();
  });

  done();
}

export const sessionAuthPlugin = fp(sessionAuth, {
  name: 'session-auth',
  dependencies: ['@fastify/cookie'],
});

export interface SessionRouteOptions {
  ownerUserId?: string;
}

function sessionRoutePlugin(app: FastifyInstance, opts: SessionRouteOptions, done: () => void) {
  const ownerUserId = (opts.ownerUserId ?? DEFAULT_USER_ID).trim();
  if (!ownerUserId) throw new Error('[session-auth] ownerUserId must not be blank');

  app.get('/api/session', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    if (request.sessionUserId) {
      return {
        userId: request.sessionUserId,
        ...(request.sessionCsrfToken ? { csrfToken: request.sessionCsrfToken } : {}),
      };
    }

    const fwdProto = (request.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim().toLowerCase();
    const isSecure = request.protocol === 'https' || fwdProto === 'https';
    // The supported desktop topology proxies /api from the local page server; its
    // loopback forwarding headers are expected. Trust the same local-browser boundary
    // as P62 privileged routes so a local session is minted as the owner.
    const localOwner = isTrustedLocalConsoleRequest(request);
    const bootstrapUserId = localOwner
      ? ownerUserId
      : ownerUserId === DEFAULT_USER_ID
        ? UNPAIRED_USER_ID
        : DEFAULT_USER_ID;

    const token = globalStore.create(bootstrapUserId, { localOwner });
    const session = globalStore.resolve(token);
    if (!session) throw new Error('[session-auth] issued browser session disappeared');
    reply.setCookie(COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: 'strict',
      path: '/',
      ...(isSecure ? { secure: true } : {}),
    });
    return { userId: bootstrapUserId, csrfToken: session.csrfToken };
  });

  done();
}

export const sessionRoute = fp(sessionRoutePlugin, {
  name: 'session-route',
  dependencies: ['session-auth'],
});
