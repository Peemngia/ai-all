const path = require('path'), { createApp } = require('./app'), Cloud = require('./lib/cloudbackup'), { applyEnv } = require('./lib/bootstrap');
(async () => {
  const dataDir = path.resolve(process.env.DATA_DIR || './data'), cfg = Cloud.configFromEnv();
  await Cloud.restoreIfMissing({ dataDir, cfg });   // temporary-disk hosts: bring the database back before anything opens it (throws if the download fails)
  const app = createApp({ dataDir });
  // Hosting helpers: platforms like Render/Fly sit behind a proxy, so these can be switched on with env vars instead of opening Admin -> Settings on a fresh deploy.
  if (process.env.TRUST_PROXY === '1') app.S.set('security.trust_proxy', true);
  if (process.env.COOKIE_SECURE === '1') app.S.set('security.cookie_secure', true);
  applyEnv(app);
  app.cloudBackup = Cloud.createBackup({ dataDir, cfg }); app.cloudBackup.start();
  const port = await app.start(); console.log(`listening on port ${port}${cfg ? ' (cloud backup on)' : ''}`);
  app.cloudBackup.restoreFiles().catch(e => console.error('cloud files restore failed:', e.message)); // in the background: the site is already up
  // Render/Fly stop containers with SIGTERM: save the latest data first
  let bye = false; for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, async () => { if (bye) return; bye = true; try { await Promise.race([app.cloudBackup.run({ force: true }), new Promise(r => setTimeout(r, 20000))]); } finally { process.exit(0); } });
})().catch(e => { console.error('startup failed:', e.message); process.exit(1); });
