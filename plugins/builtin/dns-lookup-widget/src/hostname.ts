const NON_ASCII = /[\u0080-\uffff]/;

/**
 * Converts an internationalized name to the punycode form the backend accepts (it takes ASCII names only).
 * A name that is already ASCII, or that the URL parser would not read as a bare host, is returned unchanged so the
 * backend reports it instead of the widget silently looking up a different name.
 */
export function toAsciiHostname(name: string): string {
  if (!NON_ASCII.test(name)) {
    return name;
  }

  try {
    const url = new URL(`http://${name}`);
    const bareHost = url.pathname === '/' && url.search === '' && url.hash === '' && url.port === ''
      && url.username === '' && url.password === '';

    return bareHost ? url.hostname : name;
  } catch {
    return name;
  }
}
