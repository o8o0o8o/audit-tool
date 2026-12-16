import { CHECK_GROUPS, FAQ, SITE_DESCRIPTION, SITE_NAME, SITE_URL } from '../../lib/site';

export const dynamic = 'force-static';

export function GET() {
  const body = [
    `# ${SITE_NAME}`,
    '',
    `> ${SITE_DESCRIPTION}`,
    '',
    `Run a scan at ${SITE_URL}/ : enter a website address, choose a quick scan (up to 25 pages) or a single page, and the report opens when it is done.`,
    '',
    '## What it checks',
    '',
    ...CHECK_GROUPS.map((g) => `- ${g.title}: ${g.text}`),
    '',
    '## FAQ',
    '',
    ...FAQ.flatMap((f) => [`### ${f.q}`, '', f.a, '']),
    '## Links',
    '',
    `- [Run a free website audit](${SITE_URL}/)`,
    '- [FocusReactive](https://focusreactive.com/): the agency behind the tool',
    '',
  ].join('\n');
  return new Response(body, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
}
