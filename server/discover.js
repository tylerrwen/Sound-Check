import { Router } from 'express';
import db from './db.js';
import { authOptional } from './auth.js';

const router = Router();

// Shared projection: one row per rated item with its community tallies. Title /
// artist / cover are denormalized identically across a source's entries, so MAX()
// just picks the consistent value while letting us GROUP BY source_id.
const ITEM_AGG = `
  SELECT source_id, item_type,
         MAX(title) AS title, MAX(artist) AS artist,
         MAX(image_url) AS image_url, MAX(release_date) AS release_date,
         COUNT(*) AS rating_count,
         ROUND(AVG(rating), 2) AS average
    FROM entries`;

// Most-rated items across the community (popularity first, then quality).
function trending(limit = 12) {
  return db
    .prepare(`${ITEM_AGG} GROUP BY source_id ORDER BY rating_count DESC, average DESC, title ASC LIMIT ?`)
    .all(limit);
}

// Best-loved items with at least a couple of ratings, so a lone 5★ can't top it.
function topRated(limit = 12) {
  return db
    .prepare(
      `${ITEM_AGG} GROUP BY source_id HAVING rating_count >= 2
        ORDER BY average DESC, rating_count DESC, title ASC LIMIT ?`
    )
    .all(limit);
}

// Simple item-based collaborative filtering: find users who also rated highly
// the things you rated highly, then surface *their* highly-rated items that you
// haven't logged yet — ranked by how many such "peers" endorse each one.
function recommendedFor(userId, limit = 12) {
  return db
    .prepare(
      `WITH my_high AS (
         SELECT source_id FROM entries WHERE user_id = @me AND rating >= 4
       ),
       peers AS (
         SELECT DISTINCT e.user_id
           FROM entries e JOIN my_high m ON m.source_id = e.source_id
          WHERE e.user_id <> @me AND e.rating >= 4
       )
       SELECT e.source_id, e.item_type,
              MAX(e.title) AS title, MAX(e.artist) AS artist,
              MAX(e.image_url) AS image_url, MAX(e.release_date) AS release_date,
              COUNT(*) AS rating_count,
              ROUND(AVG(e.rating), 2) AS average
         FROM entries e
         JOIN peers p ON p.user_id = e.user_id
        WHERE e.rating >= 4
          AND e.source_id NOT IN (SELECT source_id FROM entries WHERE user_id = @me)
        GROUP BY e.source_id
        ORDER BY rating_count DESC, average DESC, title ASC
        LIMIT @limit`
    )
    .all({ me: userId, limit });
}

// GET /api/discover  — recommendation shelves. Personalized when signed in.
router.get('/discover', authOptional, (req, res) => {
  const sections = {
    trending: trending(),
    topRated: topRated(),
    recommended: req.user ? recommendedFor(req.user.id) : [],
  };
  res.json(sections);
});

export default router;
