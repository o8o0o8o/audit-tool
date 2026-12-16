import type { ReactNode } from 'react';

import { SiteFooter } from './components/SiteFooter';
import { SiteHeader } from './components/SiteHeader';
import './fr-ui.css';
import './globals.css';
import type { Metadata } from 'next';
import { SITE_DESCRIPTION, SITE_NAME, SITE_TITLE, SITE_URL } from '../lib/site';

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: SITE_TITLE,
  description: SITE_DESCRIPTION,
  applicationName: SITE_NAME,
  openGraph: {
    type: 'website',
    siteName: SITE_NAME,
    title: SITE_TITLE,
    description: SITE_DESCRIPTION,
    url: '/',
    locale: 'en_US',
  },
  twitter: { card: 'summary_large_image', title: SITE_TITLE, description: SITE_DESCRIPTION },
};

// Same shell as focusreactive.com (src/_layouts/redesignPage.njk): main-wrapper > header, main, footer.
// UI styles and assets come from that site via scripts/sync-fr-ui.mjs; favicon is app/favicon.ico.
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        {['SemiBold', 'Regular', 'Medium'].map((face) => (
          <link
            key={face}
            rel="preload"
            href={`/assets/fonts/InterDisplay-${face}.subset.woff2`}
            as="font"
            type="font/woff2"
            crossOrigin=""
          />
        ))}
      </head>
      <body>
        <div className="main-wrapper">
          <SiteHeader />
          <main className="main">{children}</main>
          <SiteFooter />
        </div>
      </body>
    </html>
  );
}
