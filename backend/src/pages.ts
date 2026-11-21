import type { IncomingMessage, ServerResponse } from 'node:http';

export function page(section: string, content: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>libnutri · ${section}</title><meta property="og:title" content="libnutri">
<meta name="application-name" content="libnutri"><meta name="apple-mobile-web-app-title" content="libnutri">
<meta name="theme-color" content="#0b0b0b"><meta name="color-scheme" content="dark">
<link rel="manifest" href="/site.webmanifest"><link rel="icon" href="/favicon.png"><link rel="stylesheet" href="/technical.css">
</head><body><a class="skip" href="#content">Skip to content</a><main id="content">
<header><img src="/favicon.png" width="64" height="64" alt=""><p>libnutri</p><p>Nutrition tracker</p></header>
${content}</main><footer><a href="https://avx.so">avx.so</a></footer></body></html>`;
}

export function browserError(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  endpoint?: URL,
) {
  const accept = req.headers.accept || '';
  if (
    !['GET', 'HEAD'].includes(req.method || '') ||
    !accept.includes('text/html') ||
    /application\/json|text\/event-stream/.test(accept)
  )
    return false;
  const [section, message] =
    status >= 500
      ? ['unavailable', 'The service is temporarily unavailable. Try again in a minute.']
      : status === 401
        ? ['sign in required', 'Sign in through libauth in your client to connect.']
        : status === 404
          ? ['not found', 'This page could not be found.']
          : status === 403
            ? ['access denied', 'You do not have access to this page.']
            : status === 429
              ? ['too many requests', 'Please wait a moment and try again.']
              : ['request error', 'This request could not be completed.'];
  const connection =
    endpoint && status === 401
      ? `<p>Connect your MCP client to this address.</p><code id="endpoint">${endpoint.href}</code>
<button class="btn" type="button" id="copy" hidden>Copy</button><script src="/copy.js" defer></script>`
      : '';
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy':
      "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; manifest-src 'self'; base-uri 'none'; frame-ancestors 'none'",
  });
  res.end(
    req.method === 'HEAD'
      ? undefined
      : page(
          section,
          `<h1 class="display">${status}</h1><p>${message}</p>${connection}<p><a class="btn primary" href="/">Back to libnutri</a></p>`,
        ),
  );
  return true;
}
