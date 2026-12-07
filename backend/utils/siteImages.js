// Housekeeping for images uploaded through POST /api/images (table site_images).
// An uploaded image is removed once no offer and no branch uses it any more.
const { deleteImage } = require('./imageUpload');
const { isMissingTable } = require('./dbErrors');
const { OWN_IMAGE } = require('./validate');

async function inUse(db, table, url) {
  try {
    return !!(await db.prepare(`SELECT image_url FROM ${table} WHERE image_url = ?`).get(url));
  } catch (e) {
    if (isMissingTable(e)) return false; // that table isn't set up, so nothing uses the image there
    throw e;
  }
}

async function dropSiteImageIfUnused(db, url) {
  const m = OWN_IMAGE.exec(url || '');
  if (!m) return; // https URLs are not ours to delete
  if ((await inUse(db, 'offers', url)) || (await inUse(db, 'branches', url))) return;
  await deleteImage(db, 'site_images', Number(m[1]));
}

module.exports = { dropSiteImageIfUnused };
