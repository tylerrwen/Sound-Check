// Express 4 ignores a rejected promise from an async handler, and Node exits on
// an unhandled rejection. Wrap every async route in this so a failure reaches the
// central error handler instead of taking the server down.
export const asyncRoute = (handler) => (req, res, next) =>
  Promise.resolve(handler(req, res, next)).catch(next);
