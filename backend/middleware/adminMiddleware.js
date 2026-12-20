/* ======================================================
   ADMIN AUTHORIZATION MIDDLEWARE
   Ensures the user is authenticated, is an admin, and has
   the trust level this endpoint needs (utils/adminLevels.js).
   Every successful admin change is written to the activity log.
====================================================== */

import { effectiveAdminLevel, isOwnerUser, levelRank, requiredLevelFor, normalizeApiPath, LEVEL_LABELS } from '../utils/adminLevels.js';
import AdminAudit from '../models/adminAudit.js';

export default function adminMiddleware(req, res, next) {
  /* authMiddleware must run before this */
  if (!req.user) {
    return res.status(401).json({
      error: 'Authentication required',
    });
  }

  /* ROLE CHECK */
  if (String(req.user.role).toLowerCase() !== 'admin') {
    return res.status(403).json({
      error: 'Admin access required',
    });
  }

  /* OWNER (always full level) */
  req.isOwner = isOwnerUser(req.user);

  /* LEVEL CHECK */
  const level = effectiveAdminLevel(req.user);
  const required = requiredLevelFor(req.method, req.originalUrl);
  req.adminLevel = level;

  if (levelRank(level) < levelRank(required)) {
    return res.status(403).json({
      error: `This needs ${LEVEL_LABELS[required]} access. Your access level is ${LEVEL_LABELS[level] || level}.`,
      code: 'ADMIN_LEVEL',
      required,
      level,
    });
  }

  /* ACTIVITY LOG — successful changes only */
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS' && !req._s4lAuditHooked) {
    req._s4lAuditHooked = true;
    res.on('finish', () => {
      if (res.statusCode >= 400) return;
      AdminAudit.create({
        user: req.user._id,
        email: req.user.email || '',
        level,
        method: req.method,
        path: normalizeApiPath(req.originalUrl).slice(0, 300),
        status: res.statusCode,
      }).catch((err) => console.error('Admin audit log error:', err.message));
    });
  }

  next();
}
