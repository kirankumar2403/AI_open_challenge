import { buildApp } from './app.ts';
import { config } from './config.ts';
import { closeAll, migrate } from './db.ts';
import { seedAdmin } from './auth.ts';
import { startWorker, stopWorker } from './dispatch.ts';
import { closeEvents } from './events.ts';

await migrate();
await seedAdmin();
const app = await buildApp();

if (config.role !== 'worker') await app.listen({ port: config.port, host: '0.0.0.0' });
if (config.role !== 'api') {
  startWorker(app.log);
  app.log.info({ concurrency: config.dispatchConcurrency }, 'dispatch worker started');
}

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sig, async () => {
    app.log.info(`${sig}: shutting down`);
    await app.close();
    await stopWorker();
    await closeEvents();
    await closeAll();
    process.exit(0);
  });
}
