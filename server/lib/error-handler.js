// The last middleware on both servers (SPOOL-66), so a request that fails before or
// outside a route gets the same JSON error from each, never the JSON parser's own text
// or an HTML page.
const BODY_ERRORS = {
  "entity.parse.failed": "Invalid JSON body",
  "entity.too.large": "Request body exceeds 1 MiB",
};

// Express tells error handlers apart by their four arguments.
export function handleError(err, req, res, next) {
  if (res.headersSent) return next(err);
  const status = err.status >= 400 && err.status < 500 ? err.status : 500;
  if (status === 500) {
    console.error(err);
    return res.status(500).json({ error: "Internal server error" });
  }
  res.status(status).json({ error: BODY_ERRORS[err.type] ?? err.message });
}
