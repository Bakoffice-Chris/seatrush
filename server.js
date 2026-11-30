const { createApp } = require('./app');
const { STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, ADMIN_PASSWORD, PORT = 3000 } = process.env;
if (!ADMIN_PASSWORD || ADMIN_PASSWORD.length < 10) { console.error('Set ADMIN_PASSWORD (10+ characters).'); process.exit(1); }
const { RAILWAY_ENVIRONMENT_NAME, RAILWAY_VOLUME_MOUNT_PATH, RAILWAY_PUBLIC_DOMAIN } = process.env;
// Without a volume, every redeploy would erase seats and sales.
if (RAILWAY_ENVIRONMENT_NAME && !RAILWAY_VOLUME_MOUNT_PATH) { console.error('Attach a Railway volume (mount path /data) before running.'); process.exit(1); }
const dbFile = process.env.DB_FILE || (RAILWAY_VOLUME_MOUNT_PATH ? `${RAILWAY_VOLUME_MOUNT_PATH}/seatrush.db` : 'seatrush.db');
const publicUrl = process.env.BASE_URL || (RAILWAY_PUBLIC_DOMAIN ? `https://${RAILWAY_PUBLIC_DOMAIN}` : `http://localhost:${PORT}`);
const { server, sweep } = createApp({
  stripe: STRIPE_SECRET_KEY ? require('stripe')(STRIPE_SECRET_KEY) : null,
  webhookSecret: STRIPE_WEBHOOK_SECRET,
  adminPassword: ADMIN_PASSWORD,
  baseUrl: publicUrl.replace(/\/$/, ''),
  dbFile: dbFile,
});
setInterval(sweep, 1000);
server.listen(PORT, () => console.log(`Buyers: http://localhost:${PORT}   Admin: http://localhost:${PORT}/admin`));
