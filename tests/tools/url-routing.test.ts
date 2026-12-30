import { beforeEach, describe, expect, it, vi } from 'vitest';
import { siteManager } from '../../src/config/site-manager.js';
import { makeWordPressRequest } from '../../src/wordpress.js';
import { unifiedContentHandlers as tools } from '../../src/tools/unified-content.js';
import { contentSummaryHandlers } from '../../src/tools/content-summary.js';

vi.mock('../../src/wordpress.js', () => ({
  makeWordPressRequest: vi.fn(),
  logToFile: vi.fn(),
}));
vi.mock('fs-extra', () => ({
  ensureDir: async () => {},
  pathExists: async () => false,
  writeJson: async () => {},
}));

const request = vi.mocked(makeWordPressRequest);
const url = 'https://DOCS.example.org/documentation/tutorials/example/?ref=blog.example.org';
const post = { id: 42, content: { raw: 'Original' } };
const sites = [
  { id: 'blog', url: 'https://blog.example.org' },
  { id: 'docs', url: 'https://docs.example.org/wp-json/wp/v2/' },
].map(site => ({ ...site, username: 'test', password: '' }));

beforeEach(() => {
  vi.spyOn(siteManager, 'getSite').mockImplementation(id => sites.find(s => s.id === (id ?? 'blog'))!);
  vi.spyOn(siteManager, 'getAllSites').mockReturnValue(sites);
  request.mockImplementation(async (method, endpoint, data, options) => {
    const docs = options?.siteId === 'docs';
    if (endpoint === 'types') return { documentation: { rest_base: docs ? 'guides' : 'articles' } };
    if (endpoint === 'guides' && docs) return [post];
    if (endpoint === 'guides/42' && docs) return options?.rawResponse ? { data: post } : post;
    if (endpoint === 'posts' && !docs) return [{ id: 99 }];
    return [];
  });
});

describe('content URL routing', () => {
  it('uses the URL site even with a warm default-site cache and a duplicate slug', async () => {
    await tools.discover_content_types({ refresh_cache: true });
    request.mockClear();
    const res = await tools.find_content_by_url({ url, include_raw_content: true });
    expect(JSON.parse(res.toolResult.content[0].text)).toMatchObject({
      site_id: 'docs', content_id: 42, content_raw: 'Original',
    });
    expect(request.mock.calls.every(call => call[3]?.siteId === 'docs')).toBe(true);
  });

  it('keeps the write and readback on the resolved site', async () => {
    const res = await tools.find_content_by_url({
      url, include_raw_content: false, update_fields: { title: 'Edited' },
    });
    expect(res.toolResult.isError).toBe(false);
    expect(request).toHaveBeenCalledWith('POST', 'guides/42', { title: 'Edited' }, { siteId: 'docs' });
    expect(request.mock.calls.every(call => call[3]?.siteId === 'docs')).toBe(true);
  });

  it('uses the same site for the summary fetch by ID', async () => {
    const res = await contentSummaryHandlers.get_content_summary({ url, content_type: 'post' });
    expect(JSON.parse(res.toolResult.content[0].text)).toMatchObject({ id: 42, site_id: 'docs' });
    expect(request).toHaveBeenCalledWith('GET', 'guides/42', undefined, { siteId: 'docs', rawResponse: true });
  });

  it('identifies the selected site on a miss without searching other sites', async () => {
    request.mockResolvedValue([]);
    const res = await tools.find_content_by_url({ url, include_raw_content: false });
    expect(res.toolResult.isError).toBe(true);
    expect(res.toolResult.content[0].text).toContain("site 'docs'");
    expect(request.mock.calls.every(call => call[3]?.siteId === 'docs')).toBe(true);
  });

  it.each([
    [url, 'blog'],
    ['http://docs.example.org/example/', undefined],
    ['https://docs.example.org.evil.test/example/', undefined],
    ['https://docs.example.org:8443/example/', 'docs'],
  ])('refuses unmatched or conflicting site for %s before any request', async (target, site_id) => {
    const res = await tools.find_content_by_url({
      url: target!, site_id, include_raw_content: false, update_fields: { title: 'Edited' },
    });
    expect(res.toolResult.isError).toBe(true);
    expect(request).not.toHaveBeenCalled();
  });

  it('ignores a malformed sibling and distinguishes HTTP from HTTPS', async () => {
    vi.mocked(siteManager.getAllSites).mockReturnValue([
      { ...sites[0], url: 'missing-scheme.example.org' },
      { ...sites[0], url: 'http://docs.example.org/documentation/' },
      sites[1],
    ]);
    const res = await tools.find_content_by_url({ url, include_raw_content: false });
    expect(JSON.parse(res.toolResult.content[0].text).site_id).toBe('docs');
  });

  it('chooses the most specific site path and requires an ID for identical roots', async () => {
    const nested = { ...sites[1], url: 'https://blog.example.org/help' };
    vi.mocked(siteManager.getAllSites).mockReturnValue([sites[0], nested]);
    const input = { url: 'https://blog.example.org/%68elp/documentation/example/', include_raw_content: false };
    const res = await tools.find_content_by_url(input);
    expect(JSON.parse(res.toolResult.content[0].text).site_id).toBe('docs');
    vi.mocked(siteManager.getAllSites).mockReturnValue([nested, { ...nested, id: 'other' }]);
    expect((await tools.find_content_by_url(input)).toolResult.isError).toBe(true);
    expect((await tools.find_content_by_url({ ...input, site_id: 'docs' })).toolResult.isError).toBe(false);
  });
});
