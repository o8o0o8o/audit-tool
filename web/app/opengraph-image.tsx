import { ImageResponse } from 'next/og';
import { CHECK_GROUPS } from '../lib/site';

export const alt = 'Free Website Audit by FocusReactive: SEO, performance, accessibility and security';
export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';

// Brand theme of the report (lib/reports/sections/design-tokens.ts): dark, #00E56D accent.
export default function OgImage() {
  return new ImageResponse(
    (
      <div
        style={{
          width: '100%',
          height: '100%',
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'space-between',
          padding: '72px 80px',
          background: '#0b0b0b',
          color: '#ffffff',
          fontFamily: 'sans-serif',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', fontSize: 30, color: '#00E56D', letterSpacing: 2 }}>
          FOCUSREACTIVE
        </div>
        <div style={{ display: 'flex', flexDirection: 'column' }}>
          <div style={{ fontSize: 92, lineHeight: 1.05 }}>Free Website Audit</div>
          <div style={{ fontSize: 36, color: '#b5b5b5', marginTop: 24, maxWidth: 960 }}>
            Up to 25 pages or one page. Prioritised findings with examples. No account needed.
          </div>
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14 }}>
          {CHECK_GROUPS.map((g) => (
            <div
              key={g.title}
              style={{
                display: 'flex',
                fontSize: 26,
                padding: '10px 22px',
                border: '2px solid #00E56D',
                borderRadius: 999,
                color: '#00E56D',
              }}
            >
              {g.title}
            </div>
          ))}
        </div>
      </div>
    ),
    size,
  );
}
