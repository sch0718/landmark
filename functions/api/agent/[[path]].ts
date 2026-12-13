import { defaultDeps } from '@sch0718/firebase-session/worker';
import { handleAgent } from '../../../src/server/agent/router';
import type { SyncContext } from '../../../src/server/library-sync/env';
const deps = defaultDeps();
export const onRequest = (ctx: SyncContext): Promise<Response> => handleAgent(ctx, deps);
