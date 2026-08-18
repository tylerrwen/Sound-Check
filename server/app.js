import 'dotenv/config';
import express from 'express';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import authRouter, { avatarsDir } from './auth.js';
import musicRouter from './music.js';
import entriesRouter from './entries.js';
import socialRouter from './social.js';
import listsRouter from './lists.js';
import discoverRouter from './discover.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = express();

// Limit accommodates base64-encoded avatar uploads (client downsizes to ~256px).
app.use(express.json({ limit: '3mb' }));

// User-uploaded profile pictures.
app.use('/avatars', express.static(avatarsDir));

app.use('/api/auth', authRouter);
app.use('/api', musicRouter);
app.use('/api', entriesRouter);
app.use('/api', socialRouter);
app.use('/api', listsRouter);
app.use('/api', discoverRouter);

app.get('/api/health', (req, res) => res.json({ ok: true }));

// Serve the static frontend.
const publicDir = join(__dirname, '..', 'public');
app.use(express.static(publicDir));

// SPA fallback: send index.html for any non-API GET route.
app.get(/^(?!\/api\/).*/, (req, res) => {
  res.sendFile(join(publicDir, 'index.html'));
});

// Central error handler — returns clean JSON instead of leaking HTML/stacks.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Payload too large.' });
  }
  if (err.type === 'entity.parse.failed' || err instanceof SyntaxError) {
    return res.status(400).json({ error: 'Invalid JSON in request body.' });
  }
  console.error(err);
  res.status(500).json({ error: 'Something went wrong.' });
});

export default app;
