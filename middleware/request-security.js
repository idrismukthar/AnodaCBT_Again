const { rateLimit } = require("express-rate-limit");

function createLoginRateLimiters() {
  const windowMs = Number(process.env.LOGIN_RATE_LIMIT_WINDOW_MS || 15 * 60 * 1000);
  const max = Number(process.env.LOGIN_RATE_LIMIT_MAX || 30);
  if (!Number.isSafeInteger(windowMs) || windowMs < 60_000) {
    throw new Error("LOGIN_RATE_LIMIT_WINDOW_MS must be an integer of at least 60000.");
  }
  if (!Number.isSafeInteger(max) || max < 1 || max > 1000) {
    throw new Error("LOGIN_RATE_LIMIT_MAX must be an integer between 1 and 1000.");
  }
  const createLimiter = () => rateLimit({
    windowMs,
    limit: max,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: {
      success: false,
      message: "Too many sign-in attempts. Wait a little while, then try again.",
    },
  });
  return {
    studentLoginLimiter: createLimiter(),
    staffLoginLimiter: createLimiter(),
  };
}

function createSameOriginCsrfProtection() {
  const unsafeMethods = new Set(["POST", "PUT", "PATCH", "DELETE"]);
  return function sameOriginCsrfProtection(req, res, next) {
    if (!unsafeMethods.has(req.method.toUpperCase())) return next();

    const originHeader = req.get("origin");
    const refererHeader = req.get("referer");
    const source = originHeader || refererHeader;
    if (!source) {
      return res.status(403).json({
        success: false,
        message: "This request could not be verified. Reload the page and try again.",
      });
    }

    let sourceOrigin;
    try {
      sourceOrigin = new URL(source).origin;
    } catch {
      return res.status(403).json({
        success: false,
        message: "This request could not be verified. Reload the page and try again.",
      });
    }

    const expectedOrigin = `${req.protocol}://${req.get("host")}`;
    if (sourceOrigin !== expectedOrigin) {
      return res.status(403).json({
        success: false,
        message: "Cross-origin changes are not allowed.",
      });
    }
    return next();
  };
}

module.exports = { createLoginRateLimiters, createSameOriginCsrfProtection };
