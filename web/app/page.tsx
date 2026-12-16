import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { botCheckConfigured, publicScansOpen } from '../lib/core/public';
import { CHECK_GROUPS, FAQ, SITE_DESCRIPTION, SITE_NAME, SITE_URL } from '../lib/site';
import { PublicScanForm } from './components/PublicScanForm';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = { alternates: { canonical: '/' } };

const jsonLd = {
  '@context': 'https://schema.org',
  '@graph': [
    {
      '@type': 'WebApplication',
      '@id': `${SITE_URL}/#app`,
      name: SITE_NAME,
      url: SITE_URL,
      description: SITE_DESCRIPTION,
      applicationCategory: 'DeveloperApplication',
      operatingSystem: 'Any',
      isAccessibleForFree: true,
      offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
      featureList: CHECK_GROUPS.map((g) => g.title),
      provider: { '@type': 'Organization', name: 'FocusReactive', url: 'https://focusreactive.com/' },
    },
    {
      '@type': 'FAQPage',
      mainEntity: FAQ.map((f) => ({ '@type': 'Question', name: f.q, acceptedAnswer: { '@type': 'Answer', text: f.a } })),
    },
  ],
};

/**
 * The public site (design §7): a quick scan or a single-page audit, no options. While it is not
 * switched on (`PUBLIC_SCANS=on`, or the bot check's keys) `/` leads to the internal app.
 */
export default function PublicPage() {
  if (!publicScansOpen()) redirect('/internal');
  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd).replace(/</g, '\\u003c') }} />
      <section className="section contacts" aria-labelledby="scan-heading">
        <div className="container">
          <div className="contacts__wrap">
            <div className="contacts__wrap-left">
              <div className="contacts__header">
                <h1 className="section__title section__title--sm" id="scan-heading">
                  Free Website Audit
                </h1>
                <p className="contacts__text">
                  Find the SEO, performance, accessibility, security and UX problems on any website in a few minutes. The
                  scan only reads pages the site publishes, and the report opens here when it is done.
                </p>
              </div>
              <ul className="contacts__list list-arrow">
                <li>Up to 25 pages, or one page</li>
                <li>Prioritised findings with examples</li>
                <li>Free, no account needed</li>
              </ul>
            </div>
            <div className="contacts__wrap-right">
              <PublicScanForm siteKey={botCheckConfigured() ? process.env.TURNSTILE_SITE_KEY! : null} />
            </div>
          </div>
        </div>
      </section>

      <section className="section public-info" aria-labelledby="checks-heading">
        <div className="container">
          <h2 className="section__title section__title--sm" id="checks-heading">
            What the audit checks
          </h2>
          <ul className="public-checks">
            {CHECK_GROUPS.map((g) => (
              <li key={g.title} className="public-checks__item">
                <h3>{g.title}</h3>
                <p className="muted">{g.text}</p>
              </li>
            ))}
          </ul>
        </div>
      </section>

      <section className="section public-info" aria-labelledby="faq-heading">
        <div className="container">
          <h2 className="section__title section__title--sm" id="faq-heading">
            Questions
          </h2>
          <div className="public-faq">
            {FAQ.map((f) => (
              <details key={f.q} className="public-faq__item">
                <summary>{f.q}</summary>
                <p className="muted">{f.a}</p>
              </details>
            ))}
          </div>
        </div>
      </section>
    </>
  );
}
