import { type NextRequest, NextResponse } from 'next/server';

import { isAttachmentPreviewRequest } from './lib/attachment-preview';
import cliPackage from './packages/cli/package.json';

/** The CLI release this server documents; older CLIs warn their user. */
export const CLI_VERSION_HEADER = 'Kanby-Cli-Version';

const contentSecurityPolicy = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'self' https://github.com",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "img-src 'self' data: blob: https://avatars.githubusercontent.com https://github.com",
  "connect-src 'self'",
  'upgrade-insecure-requests',
].join('; ');

export function proxy(request?: NextRequest) {
  const response = NextResponse.next();
  // An attachment preview is framed by the board and sets its own sandboxing
  // policy; the site-wide one would forbid the frame.
  const preview = request
    ? isAttachmentPreviewRequest(new URL(request.url))
    : false;
  if (!preview)
    response.headers.set('Content-Security-Policy', contentSecurityPolicy);
  response.headers.set(CLI_VERSION_HEADER, cliPackage.version);
  response.headers.set(
    'Strict-Transport-Security',
    'max-age=31536000; includeSubDomains',
  );
  response.headers.set('X-Content-Type-Options', 'nosniff');
  if (!preview) response.headers.set('X-Frame-Options', 'DENY');
  response.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  response.headers.set(
    'Permissions-Policy',
    'camera=(), microphone=(), geolocation=()',
  );
  return response;
}

export const config = {
  matcher: '/:path*',
};
