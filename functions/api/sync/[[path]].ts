import { defaultDeps } from '@sch0718/firebase-session/worker';
import { handleSync } from '../../../src/server/library-sync/router';
import type { SyncContext } from '../../../src/server/library-sync/env';
const deps = defaultDeps();
export const onRequest = (ctx: SyncContext): Promise<Response> => handleSync(ctx, deps);
