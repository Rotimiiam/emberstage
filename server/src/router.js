// Ordered route table. Registration order is the matching order; the request
// pipeline asks this table for the first method+path match.
const routes = [];

export function addRoute(method, pathPattern, handler, rolesAllowed = null, authRequired = true, authKind = 'web') {
  const regexPattern = '^' + pathPattern.replace(/:[a-zA-Z0-9_]+/g, '([^/]+)') + '$';
  const paramNames = (pathPattern.match(/:[a-zA-Z0-9_]+/g) || []).map(p => p.slice(1));
  routes.push({
    method,
    regex: new RegExp(regexPattern),
    paramNames,
    handler,
    rolesAllowed,
    authRequired,
    authKind
  });
}

export function matchRoute(method, pathname) {
  const route = routes.find(r => r.method === method && r.regex.test(pathname));
  if (!route) return null;
  const result = route.regex.exec(pathname);
  const params = {};
  route.paramNames.forEach((name, idx) => {
    params[name] = result[idx + 1];
  });
  return { route, params };
}
