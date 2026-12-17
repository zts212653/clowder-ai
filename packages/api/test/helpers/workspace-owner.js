/**
 * Workspace routes answer only the local owner. Fixtures that exercise what the routes do, not who may
 * call them, identify as that owner the way a local non-browser caller does. To call anonymously, send
 * `x-cat-cafe-user: ''`.
 */
export function asLocalOwner(app) {
  app.addHook('onRequest', async (request) => {
    request.headers['x-cat-cafe-user'] ??= 'default-user';
  });
  return app;
}
