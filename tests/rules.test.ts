import { describe, it, expect } from 'vitest';
import { hostOf, siteTitle, colorFor, suggestGroupsByRules } from '../src/lib/rules';
import { validatePlan } from '../src/lib/schema';
import { parsePlan } from '../src/lib/nano';
import { toItems } from '../src/lib/tabs';
import type { ExistingGroup } from '../src/lib/prompt';

const tabs = (urls: string[]) =>
  toItems(urls.map((url, id) => ({ id: id + 100, url, title: `T${id}`, groupId: -1 })));

describe('hostOf', () => {
  it('takes the host from a shortened URL', () => {
    expect(hostOf('github.com/a/b')).toBe('github.com');
    expect(hostOf('chrome://extensions')).toBe('chrome://extensions');
  });
});

describe('siteTitle', () => {
  it('uses the friendly name for known hosts', () => {
    expect(siteTitle('docs.google.com/document/d/x')).toBe('Google Docs');
    expect(siteTitle('mail.google.com/mail/u/0')).toBe('Gmail');
  });

  it('uses the first meaningful label for other hosts', () => {
    expect(siteTitle('confluence.example.com/display/X')).toBe('Confluence');
    expect(siteTitle('app.datadoghq.com/dash')).toBe('Datadoghq');
    expect(siteTitle('bbc.co.uk/news')).toBe('Bbc');
    expect(siteTitle('example.com')).toBe('Example');
  });

  it('labels local and browser pages', () => {
    expect(siteTitle('localhost:5173/x')).toBe('Local');
    expect(siteTitle('127.0.0.1:8080')).toBe('Local');
    expect(siteTitle('chrome://settings')).toBe('Chrome');
  });
});

describe('colorFor', () => {
  it('is stable for a title', () => {
    expect(colorFor('GitHub')).toBe(colorFor('github'));
  });
});

describe('suggestGroupsByRules', () => {
  it('groups tabs by site and drops single-tab sites after validation', () => {
    const items = tabs([
      'https://github.com/a/b',
      'https://example.com',
      'https://github.com/c/d',
      'https://docs.google.com/document/d/1',
      'https://docs.google.com/document/d/2',
    ]);
    const resolved = validatePlan(suggestGroupsByRules(items, []), items, [], 2);
    expect(resolved.map((g) => [g.title, g.tabIds])).toEqual([
      ['GitHub', [100, 102]],
      ['Google Docs', [103, 104]],
    ]);
  });

  it('joins an existing group made mostly of that site, even with one tab', () => {
    const items = tabs(['https://github.com/x/y', 'https://example.com']);
    const groups: ExistingGroup[] = [{
      id: 7,
      title: 'Code',
      color: 'blue',
      size: 2,
      tabs: [{ title: 'a', promptUrl: 'github.com/a' }, { title: 'b', promptUrl: 'github.com/b' }],
    }];
    const resolved = validatePlan(suggestGroupsByRules(items, groups), items, groups, 2);
    expect(resolved).toEqual([{ existingGroupId: 7, title: 'Code', color: 'blue', tabIds: [100] }]);
  });
});

describe('parsePlan', () => {
  it('reads a valid JSON plan', () => {
    const plan = parsePlan('{"groups":[{"existingGroupId":null,"title":"A","color":"red","tabs":[0,1]}]}');
    expect(plan.groups[0]?.title).toBe('A');
  });

  it('rejects bad JSON and wrong shapes', () => {
    expect(() => parsePlan('not json')).toThrow(/could not be read/);
    expect(() => parsePlan('{"groups":[{"title":"A"}]}')).toThrow(/could not be read/);
  });
});
