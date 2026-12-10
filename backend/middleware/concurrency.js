const activeAiRequests = new Map();

/**
 * Limit concurrent in-flight AI requests per authenticated user.
 */
export function limitConcurrentAi(maxConcurrent = 2) {
  return (req, res, next) => {
    const key = req.user?.id || req.ip;
    const current = activeAiRequests.get(key) || 0;

    if (current >= maxConcurrent) {
      return res.status(429).json({
        error: `Too many concurrent AI requests (max ${maxConcurrent}). Wait for an active response to finish or stop it first.`,
      });
    }

    activeAiRequests.set(key, current + 1);
    let decremented = false;

    const release = () => {
      if (decremented) return;
      decremented = true;
      const latest = activeAiRequests.get(key) || 0;
      if (latest <= 1) {
        activeAiRequests.delete(key);
      } else {
        activeAiRequests.set(key, latest - 1);
      }
    };

    res.on('finish', release);
    res.on('close', release);
    return next();
  };
}
