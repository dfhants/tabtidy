import { GROUP_COLORS, type GroupColor, type Plan } from './schema';
import type { ExistingGroup } from './prompt';
import type { TabItem } from './tabs';

// Pure: groups tabs by site with no AI at all. Instant, works offline, and
// nothing is sent anywhere. Add hosts to SITE_NAMES to get nicer group titles.

/** Friendly group titles for well-known hosts. Hosts with the same title share a group. */
export const SITE_NAMES: Record<string, string> = {
  'docs.google.com': 'Google Docs',
  'drive.google.com': 'Google Drive',
  'mail.google.com': 'Gmail',
  'calendar.google.com': 'Calendar',
  'meet.google.com': 'Meet',
  'github.com': 'GitHub',
  'gist.github.com': 'GitHub',
  'gitlab.com': 'GitLab',
  'stackoverflow.com': 'Stack Overflow',
  'youtube.com': 'YouTube',
  'm.youtube.com': 'YouTube',
  'youtu.be': 'YouTube',
  'outlook.office.com': 'Outlook',
  'outlook.office365.com': 'Outlook',
  'outlook.live.com': 'Outlook',
  'teams.microsoft.com': 'Teams',
  'teams.cloud.microsoft': 'Teams',
  'app.slack.com': 'Slack',
  'claude.ai': 'Claude',
  'console.aws.amazon.com': 'AWS',
  'portal.azure.com': 'Azure',
  'linkedin.com': 'LinkedIn',
  'x.com': 'X',
  'twitter.com': 'X',
  'reddit.com': 'Reddit',
  'old.reddit.com': 'Reddit',
  'news.ycombinator.com': 'Hacker News',
  'amazon.com': 'Amazon',
  'amazon.co.uk': 'Amazon',
  'en.wikipedia.org': 'Wikipedia',
  'developer.mozilla.org': 'MDN',
  'developer.chrome.com': 'Chrome Docs',
};

/** Leading host labels that say nothing about the site. */
const GENERIC_LABELS = new Set(['www', 'app', 'apps', 'web', 'my', 'm', 'login', 'portal', 'secure', 'en']);

/** The host part of a shortened prompt URL ("github.com/a/b" → "github.com"). */
export function hostOf(promptUrl: string): string {
  const scheme = /^([a-z][a-z0-9+.-]*:)\/\/([^/]*)/i.exec(promptUrl);
  if (scheme) return `${scheme[1]}//${scheme[2]}`.toLowerCase();
  return (promptUrl.split('/')[0] ?? '').toLowerCase();
}

/** The group title a tab gets: "confluence.example.com" → "Confluence". */
export function siteTitle(promptUrl: string): string {
  const host = hostOf(promptUrl);
  const known = SITE_NAMES[host];
  if (known) return known;
  if (host.includes('://')) return host.split(':')[0]!.replace(/^chrome-extension$/, 'Extensions').replace(/^chrome$/, 'Chrome');
  if (/^[\d.]+(:\d+)?$/.test(host) || host.startsWith('localhost')) return 'Local';

  const labels = host.replace(/:\d+$/, '').split('.').filter(Boolean);
  // Drop the public suffix (last label, and a short second-level one like "co.uk").
  const last = labels.length - 1;
  const suffixLen = labels.length > 2 && (labels[last - 1]?.length ?? 0) <= 3 && (labels[last]?.length ?? 0) === 2 ? 2 : 1;
  const name = labels.slice(0, Math.max(1, labels.length - suffixLen));
  const label = name.find((l) => !GENERIC_LABELS.has(l)) ?? name[name.length - 1] ?? host;
  return label.charAt(0).toUpperCase() + label.slice(1);
}

/** Same title → same color, so a site keeps its color from run to run. */
export function colorFor(title: string): GroupColor {
  let h = 0;
  for (const ch of title.toLowerCase()) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return GROUP_COLORS[h % GROUP_COLORS.length]!;
}

/**
 * Puts each ungrouped tab with the other tabs from its site. A tab joins an
 * existing group when that group's title matches the site, or most of its
 * tabs are from that site. validatePlan() later drops groups that are too small.
 */
export function suggestGroupsByRules(items: TabItem[], groups: ExistingGroup[]): Plan {
  const existingBySite = new Map<string, ExistingGroup>();
  for (const g of groups) {
    const counts = new Map<string, number>();
    for (const t of g.tabs) counts.set(siteTitle(t.promptUrl), (counts.get(siteTitle(t.promptUrl)) ?? 0) + 1);
    const [top, n] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0] ?? ['', 0];
    if (top && n * 2 > g.tabs.length && !existingBySite.has(top)) existingBySite.set(top, g);
  }

  const bySite = new Map<string, number[]>();
  for (const item of items) {
    const title = siteTitle(item.promptUrl);
    bySite.set(title, [...(bySite.get(title) ?? []), item.i]);
  }

  return {
    groups: [...bySite.entries()].map(([title, tabs]) => {
      const existing = existingBySite.get(title);
      return existing
        ? { existingGroupId: existing.id, title: existing.title, color: existing.color as GroupColor, tabs }
        : { existingGroupId: null, title, color: colorFor(title), tabs };
    }),
  };
}
