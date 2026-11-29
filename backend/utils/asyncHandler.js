/*
 * Crash protection for async route handlers.
 * ------------------------------------------------------------
 * Express 4 does not catch errors thrown inside async handlers: a
 * rejected promise (e.g. a database error) becomes an unhandled
 * rejection, and Node >= 15 exits the whole process on that.
 *
 * asyncHandler(fn) forwards any thrown error / rejected promise to
 * next(err), where the global error handler in server.js answers with
 * a generic 500 JSON response.
 *
 * asyncRouter(router) applies asyncHandler to every handler registered
 * on that router via get/post/put/patch/delete, so route files only
 * need one line:  const router = asyncRouter(express.Router());
 */

function asyncHandler(fn) {
  // Error-handling middleware (err, req, res, next) is left untouched.
  if (typeof fn !== 'function' || fn.length >= 4) return fn;
  return function wrapped(req, res, next) {
    try {
      const out = fn(req, res, next);
      if (out && typeof out.then === 'function') out.catch(next);
    } catch (err) {
      next(err);
    }
  };
}

const METHODS = ['get', 'post', 'put', 'patch', 'delete'];

function asyncRouter(router) {
  for (const m of METHODS) {
    const original = router[m].bind(router);
    router[m] = (path, ...handlers) => original(path, ...handlers.map(asyncHandler));
  }
  return router;
}

module.exports = { asyncHandler, asyncRouter };
