import { createApp } from './app.js';

const app = await createApp();
await app.start();

let closing = false;
async function shutdown(signal) {
  if (closing) return;
  closing = true;
  console.log(JSON.stringify({ t: new Date().toISOString(), level: 'info', msg: `received ${signal}, shutting down` }));
  const force = setTimeout(() => process.exit(1), 8000);
  force.unref?.();
  await app.close();
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (err) => {
  console.error(JSON.stringify({ level: 'error', msg: 'unhandledRejection', error: String(err?.stack || err) }));
});
