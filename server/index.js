import 'dotenv/config';
import express from 'express';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import authRouter, { avatarsDir } from './auth.js';
import musicRouter from './music.js';
import entriesRouter from './entries.js';
import socialRouter from './social.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3000;

// Limit accommodates base64-encoded avatar uploads (client downsizes to ~256px).
app.use(express.json({ limit: '3mb' }));

// User-uploaded profile pictures.
app.use('/avatars', express.static(avatarsDir));

app.use('/api/auth', authRouter);
app.use('/api', musicRouter);
app.use('/api', entriesRouter);
app.use('/api', socialRouter);

app.get('/api/health', (req, res) => res.json({ ok: true }));

// Serve the static frontend.
const publicDir = join(__dirname, '..', 'public');
app.use(express.static(publicDir));

// SPA fallback: send index.html for any non-API GET route.
app.get(/^(?!\/api\/).*/, (req, res) => {
  res.sendFile(join(publicDir, 'index.html'));
});

app.listen(PORT, () => {
  console.log(`\n  ♫  Sound-Check running at http://localhost:${PORT}\n`);
});
