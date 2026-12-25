import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertPublicOperationalContentSnapshot,
  assertPublicWebsiteBuildMetadata,
  containsPrivateOperationalContentField,
  containsUnapprovedChapterMedia,
  PUBLIC_WEBSITE_BUILD_METADATA_ROUTE,
  toPublicOperationalContentSnapshot,
  toPublicWebsiteBuildMetadata,
} from '@greenpill-network/shared/public-content';
import { formatContentDate } from '../packages/website/src/lib/content-dates.ts';
import { chapterPageSlugs, hasChapterPage } from '../packages/website/src/lib/chapter-pages.ts';
import {
  buildDirectusOperationalPermissionPlan,
} from './directus-operational-content-setup.ts';
import {
  GARDEN_NEWSLETTER_PARAGRAPH_HREF,
  gardenHeroCta,
  gardenRampSteps,
  gardenSignupFallback,
  gardenStepHref,
  isGardenSignupStep,
} from '../packages/website/src/lib/garden-ramp.ts';
import {
  NEWSLETTER_AGENT_ORIGIN,
  NEWSLETTER_LOCAL_AGENT_ORIGIN,
  newsletterSignupView,
  newsletterSubscribeUrl,
} from '../packages/website/src/lib/newsletter-signup.ts';
import { featuredEpisodeView } from '../packages/website/src/lib/featured-episode.ts';
import { isSitePath } from '../packages/website/src/lib/public-routes.ts';
import {
  durationLabel,
  isYouTubeId,
  parseTimestamp,
  youtubeEmbedUrl,
  youtubeWatchUrl,
} from '../packages/website/src/lib/youtube.ts';
import {
  loadChapterEnrichment,
} from './directus-chapter-enrichment.ts';
import {
  loadOperationalEnrichment,
} from './directus-operational-enrichment.ts';
import { readOperationalSeedCollection } from './operational-content-seed.ts';
import {
  minimumRecentEpisodes,
  parseFeed,
  snapshotProblems,
  writeSnapshotFromFeed,
} from './podcast-feed-snapshot.ts';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const editorialContentDir = join(rootDir, 'packages/website/src/content');
const operationalSeedDir = join(rootDir, 'packages/website/src/data/operational-content-seed');
const websitePagesDir = join(rootDir, 'packages/website/src/pages');
const websiteShellDir = join(rootDir, 'packages/website/src/components/shell');
const repoGuidancePaths = [
  join(rootDir, 'AGENTS.md'),
  join(rootDir, 'CLAUDE.md'),
  join(rootDir, 'README.md'),
];
const keystaticConfigPath = join(rootDir, 'packages/website/keystatic.config.ts');
const astroContentConfigPath = join(rootDir, 'packages/website/src/content.config.ts');
const snapshotPath = join(rootDir, 'packages/website/src/data/operational-content-snapshot.json');
const podcastSnapshotPath = join(rootDir, 'packages/website/src/data/podcast-feed-snapshot.json');
const operationalContentScriptPath = join(rootDir, 'scripts/operational-content.ts');
const operationalContentLibraryPath = join(rootDir, 'packages/website/src/lib/operational-content.ts');
const homePagePath = join(rootDir, 'packages/website/src/pages/index.astro');
const libraryPagePath = join(rootDir, 'packages/website/src/pages/library/index.astro');
const storyDetailPagePath = join(rootDir, 'packages/website/src/pages/stories/[slug].astro');
const storiesIndexPagePath = join(rootDir, 'packages/website/src/pages/stories/index.astro');
const chapterPagePath = join(rootDir, 'packages/website/src/pages/chapters/[slug].astro');
const chapterInitiativesMigrationPath = join(rootDir, 'packages/agent/migrations/010_chapter_initiatives_operational_content.sql');
const chapterImageUploadsMigrationPath = join(rootDir, 'packages/agent/migrations/022_chapter_image_uploads.sql');
const contentPublishHealthMigrationPath = join(rootDir, 'packages/agent/migrations/028_content_publish_health.sql');
const chapterImageAltCreditMigrationPath = join(rootDir, 'packages/agent/migrations/029_chapter_image_alt_credit.sql');
const snapshotAlertEpisodesMigrationPath = join(rootDir, 'packages/agent/migrations/030_snapshot_alert_episodes.sql');
const activeChapterEnrichmentSlugs = [
  'brasil',
  'c-te-d-ivoire',
  'cape-town',
  'germany',
  'greensofa',
  'kenya',
  'koh-pha-ngan',
  'london-ontario',
  'new-york-city',
  'nigeria',
  'ottawa',
  'toronto',
];
const requiredEnrichedInitiativeSlugs = [
  'greensofa-ethereum-localism-public-goods-tooling',
  'kenya-regenerative-agriculture-hub',
];
// Initiatives the qa-chapters change set (PRD-625) marked inactive because
// they finished. They stay published, and the enrichment leaves them alone.
const inactiveInitiativeSlugs = [
  'cape-town-ethereum-at-10',
  'germany-refi-community-activation',
  'ottawa-reimagining-our-future',
  'toronto-local-impact-web3-solutions',
];

async function readJson(relativePath) {
  return JSON.parse(await readFile(join(editorialContentDir, relativePath), 'utf8'));
}

async function readCollection(collection) {
  const entries = new Map();
  const operationalCollections = ['themes', 'people', 'chapters', 'chapter-initiatives', 'guilds', 'projects'];
  const dir = join(
    operationalCollections.includes(collection)
      ? operationalSeedDir
      : editorialContentDir,
    collection
  );
  for (const file of await readdir(dir)) {
    if (!file.endsWith('.json')) continue;
    entries.set(file.replace(/\.json$/, ''), JSON.parse(await readFile(join(dir, file), 'utf8')));
  }
  return entries;
}

async function readAstroFiles(dir) {
  const files = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...await readAstroFiles(fullPath));
    } else if (entry.name.endsWith('.astro')) {
      files.push(fullPath);
    }
  }
  return files;
}

async function readFilesWithExtensions(dir, extensions) {
  const files = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...await readFilesWithExtensions(fullPath, extensions));
    } else if (extensions.some((extension) => entry.name.endsWith(extension))) {
      files.push(fullPath);
    }
  }
  return files;
}

function walk(value, visit, path = '$') {
  if (Array.isArray(value)) {
    value.forEach((item, index) => walk(item, visit, `${path}[${index}]`));
    return;
  }
  if (!value || typeof value !== 'object') return;
  visit(value, path);
  for (const [key, nested] of Object.entries(value)) {
    walk(nested, visit, `${path}.${key}`);
  }
}

function collectReferences(data, path) {
  const references = [];
  walk(data, (value, valuePath) => {
    if (value.collection === 'stories' && typeof value.slug === 'string' && value.slug) {
      references.push({ collection: 'stories', slug: value.slug, path: `${valuePath}.slug` });
    }
    if (value.collection === 'chapters' && typeof value.slug === 'string' && value.slug) {
      references.push({ collection: 'chapters', slug: value.slug, path: `${valuePath}.slug` });
    }
    if (typeof value.storySlug === 'string' && value.storySlug) {
      references.push({ collection: 'stories', slug: value.storySlug, path: `${valuePath}.storySlug` });
    }
    for (const key of ['storySlugs', 'featuredStorySlugs']) {
      if (!Array.isArray(value[key])) continue;
      value[key].forEach((slug, index) => {
        if (typeof slug === 'string' && slug) {
          references.push({ collection: 'stories', slug, path: `${valuePath}.${key}[${index}]` });
        }
      });
    }
    for (const key of ['relatedChapterSlugs', 'featuredChapterSlugs']) {
      if (!Array.isArray(value[key])) continue;
      value[key].forEach((slug, index) => {
        if (typeof slug === 'string' && slug) {
          references.push({ collection: 'chapters', slug, path: `${valuePath}.${key}[${index}]` });
        }
      });
    }
  }, path);
  return references;
}

test('public content references only generated chapters and published stories', async () => {
  const chapters = await readCollection('chapters');
  const stories = await readCollection('stories');
  const publicFiles = [
    'home-page.json',
    'chapters-index.json',
    'library.json',
    'stories-index.json',
    'garden.json',
  ];

  const references = [];
  for (const file of publicFiles) {
    references.push(...collectReferences(await readJson(file), file));
  }
  for (const [slug, chapter] of chapters) {
    if (chapter.seo?.noindex) continue;
    references.push(...collectReferences(chapter, `chapters/${slug}.json`));
  }

  const problems = [];
  for (const reference of references) {
    if (reference.collection === 'chapters') {
      const chapter = chapters.get(reference.slug);
      if (!chapter) {
        problems.push(`${reference.path} points at missing chapter '${reference.slug}'`);
      } else if (chapter.seo?.noindex) {
        problems.push(`${reference.path} points at noindex chapter '${reference.slug}'`);
      }
    }
    if (reference.collection === 'stories') {
      const story = stories.get(reference.slug);
      if (!story) {
        problems.push(`${reference.path} points at missing story '${reference.slug}'`);
      } else if (story.status !== 'published' || story.seo?.noindex) {
        problems.push(`${reference.path} points at unpublished story '${reference.slug}'`);
      }
    }
  }

  assert.deepEqual(problems, []);
});

test('the Garden ramp is left out, not broken, when garden.json has no steps', () => {
  // garden.json without a steps list, with an empty list, and with null.
  for (const configured of [undefined, [], null]) {
    const steps = gardenRampSteps(configured);
    assert.deepEqual(steps, []);
    // "Start with Step 1" would point at an anchor the page no longer has.
    assert.equal(gardenHeroCta({ label: 'Start with Step 1', href: '#step-1' }, steps.length), null);
    assert.equal(gardenHeroCta(undefined, steps.length), null);
  }
  // A hero button that leads elsewhere still renders.
  assert.deepEqual(gardenHeroCta({ label: 'Browse chapters', href: '/chapters' }, 0), {
    label: 'Browse chapters',
    href: '/chapters',
  });
});

test('the Garden ramp keeps configured steps and takes the Telegram invite and booking link from social links', () => {
  const links = {
    telegram: 'https://t.me/+approvalGatedInvite',
    stewardCall: 'https://calendar.example/steward',
  };
  const configured = [
    { level: 1, surfaceType: 'email', cta: { label: 'Subscribe on Paragraph', href: 'https://paragraph.com/@greenpill/subscribe' } },
    { level: 2, surfaceType: 'telegram', cta: { label: 'Open Telegram', href: 'https://t.me/+staleInvite' } },
    { level: 4, surfaceType: 'steward-call', cta: { label: 'Book a call', href: 'https://calendar.example/stale' } },
  ];
  const steps = gardenRampSteps(configured);

  assert.deepEqual(steps, configured);
  // A URL left on the Telegram or steward call step is ignored.
  assert.deepEqual(
    steps.map((step) => gardenStepHref(step, links)),
    ['https://paragraph.com/@greenpill/subscribe', links.telegram, links.stewardCall],
  );
  // The steward call step takes the booking link wherever an editor moves it,
  // and a step 4 of another kind keeps its own button.
  assert.equal(gardenStepHref({ level: 2, surfaceType: 'steward-call', cta: { href: '' } }, links), links.stewardCall);
  assert.equal(gardenStepHref({ level: 4, surfaceType: 'garden', cta: { href: '/garden' } }, links), '/garden');
  assert.deepEqual(gardenHeroCta({ label: 'Start with Step 1', href: '#step-1' }, steps.length), {
    label: 'Start with Step 1',
    href: '#step-1',
  });
  assert.deepEqual(gardenHeroCta(undefined, steps.length), { label: 'Start with Step 1', href: '#step-1' });
});

test('the Garden email step shows the signup form and falls back to Paragraph', async () => {
  const garden = await readJson('garden.json');
  const signupSteps = garden.steps.filter((step) => isGardenSignupStep(step));
  assert.equal(signupSteps.length, 1, 'one email step carries the form');
  assert.equal(signupSteps[0].level, 1);
  assert.deepEqual(gardenSignupFallback(signupSteps[0]), {
    label: 'Subscribe on Paragraph',
    href: GARDEN_NEWSLETTER_PARAGRAPH_HREF,
  });
  assert.equal(GARDEN_NEWSLETTER_PARAGRAPH_HREF, 'https://paragraph.com/@greenpill/subscribe');

  // Only the email step, wherever an editor moves it.
  assert.equal(isGardenSignupStep({ level: 3, surfaceType: 'email' }), true);
  assert.equal(isGardenSignupStep({ level: 1, surfaceType: 'telegram' }), false);
  assert.equal(isGardenSignupStep({ level: 1 }), false);

  // A step without its own link still offers Paragraph's page.
  assert.deepEqual(gardenSignupFallback({ surfaceType: 'email', cta: { label: 'Join', href: '  ' } }), {
    label: 'Subscribe on Paragraph',
    href: GARDEN_NEWSLETTER_PARAGRAPH_HREF,
  });
  assert.deepEqual(gardenSignupFallback({ surfaceType: 'email', cta: null }), {
    label: 'Subscribe on Paragraph',
    href: GARDEN_NEWSLETTER_PARAGRAPH_HREF,
  });
  assert.deepEqual(gardenSignupFallback({ surfaceType: 'email', cta: { href: 'https://paragraph.com/@greenpill' } }), {
    label: 'Subscribe on Paragraph',
    href: 'https://paragraph.com/@greenpill',
  });
});

test('the newsletter form posts to the agent and shows every answer', async () => {
  assert.equal(NEWSLETTER_AGENT_ORIGIN, 'https://agent.greenpill.network');
  assert.equal(NEWSLETTER_LOCAL_AGENT_ORIGIN, 'http://127.0.0.1:3303');
  // Only the hosts of the agent's local CORS origins use the local agent.
  // Any other host posts to the live agent, whose CORS answers for itself.
  const agentApp = await readFile(join(rootDir, 'packages/agent/src/app.ts'), 'utf8');
  for (const hostname of ['localhost', '127.0.0.1']) {
    assert.equal(newsletterSubscribeUrl(hostname), `${NEWSLETTER_LOCAL_AGENT_ORIGIN}/newsletter/subscribe`);
    assert.ok(agentApp.includes(`'http://${hostname}:3301'`), `the agent allows http://${hostname}:3301`);
  }
  for (const hostname of ['greenpill.network', 'www.greenpill.network', '0.0.0.0', '[::1]']) {
    assert.equal(newsletterSubscribeUrl(hostname), `${NEWSLETTER_AGENT_ORIGIN}/newsletter/subscribe`);
  }

  assert.deepEqual(newsletterSignupView({ ok: true, status: 'subscribed' }), {
    state: 'done',
    title: "You're subscribed.",
    body: 'New Greenpill posts will arrive in your inbox.',
  });
  assert.deepEqual(newsletterSignupView({ ok: true, status: 'already_subscribed' }), {
    state: 'done',
    title: "You're already subscribed.",
    body: 'That address is already on the list, so new posts keep coming.',
  });

  // The address is the problem: mark the field, no Paragraph link.
  for (const outcome of ['empty_email', { ok: false, error: 'invalid_email' }] as const) {
    const view = newsletterSignupView(outcome);
    assert.equal(view.state, 'error');
    assert.equal(view.state === 'error' && view.fieldError, true);
    assert.equal(view.state === 'error' && view.offerParagraph, false);
  }

  // This page cannot finish the signup now: offer Paragraph's own page.
  for (const outcome of [
    'network_error',
    { ok: false, error: 'newsletter_not_configured' },
    { ok: false, error: 'newsletter_unavailable' },
    { ok: false, error: 'newsletter_rate_limited' },
  ] as const) {
    const view = newsletterSignupView(outcome);
    assert.equal(view.state, 'error');
    assert.equal(view.state === 'error' && view.fieldError, false);
    assert.equal(view.state === 'error' && view.offerParagraph, true, JSON.stringify(outcome));
  }
});

test('the newsletter form keeps addresses out of URLs and the honeypot out of reach', async () => {
  const source = await readFile(join(rootDir, 'packages/website/src/components/page-sections/NewsletterSignup.astro'), 'utf8');
  const markup = source.slice(source.indexOf('<div class:list'), source.indexOf('<script>'));

  // Without JavaScript a submit goes to Paragraph's page, carrying no field.
  assert.match(markup, /<form[^>]*action=\{fallbackHref\}[^>]*method="get"/s);
  assert.match(markup, /<EmailInput[^>]*name=\{null\}/s);
  assert.doesNotMatch(markup, /<input[^>]*\sname=/s);

  // EmailInput keeps that null: its 'email' default is a destructuring
  // default, which applies only to undefined, and Astro drops a null
  // attribute. A `name ?? 'email'` or `name || 'email'` would put the address
  // back into the URL.
  const emailInput = await readFile(join(rootDir, 'packages/website/src/components/ui/EmailInput.astro'), 'utf8');
  assert.match(emailInput, /const \{[^}]*\bname = 'email',[^}]*\} = Astro\.props;/s);
  assert.match(emailInput, /<input type="email" name=\{name\}/);
  assert.doesNotMatch(emailInput, /name\s*(?:\?\?|\|\|)/);

  // The honeypot is hidden from assistive technology and the tab order.
  assert.match(markup, /class="gp-newsletter-trap" aria-hidden="true"/);
  assert.match(markup, /<input[^>]*tabindex="-1"[^>]*data-newsletter-trap/s);

  // One polite live region holds every answer, and the no-JavaScript link is there.
  assert.equal((markup.match(/role="status"/g) ?? []).length, 1);
  assert.match(markup, /<noscript>[\s\S]*href=\{fallbackHref\}[\s\S]*<\/noscript>/);
});

test('the newsletter form has no note of its own, so Subscribe ends a home ramp card', async () => {
  // Afo (November 2026): the Garden step's text above the field already says
  // the posts come from Paragraph, and a note under the form lifted Subscribe
  // above the other ramp buttons on the homepage.
  const source = await readFile(join(rootDir, 'packages/website/src/components/page-sections/NewsletterSignup.astro'), 'utf8');
  const form = source.slice(source.indexOf('<form'), source.indexOf('</form>'));
  assert.doesNotMatch(form, /<p\b/, 'no text block inside the signup form');
});

test('operational content snapshot is public-safe and derived from approved operational collections', async () => {
  const snapshot = assertPublicOperationalContentSnapshot(
    JSON.parse(await readFile(snapshotPath, 'utf8'))
  );

  assert.equal(snapshot.version, 1);
  assert.equal(snapshot.chapters.length > 0, true);
  assert.equal(snapshot.chapterInitiatives.length > 0, true);
  assert.equal(snapshot.locations.length > 0, true);
  assert.equal(Array.isArray(snapshot.impactSourceBindings.chapters), true);
  assert.equal(containsPrivateOperationalContentField(snapshot), false);
});

test('website build metadata exposes only static public snapshot freshness timestamps', async () => {
  const snapshot = JSON.parse(await readFile(snapshotPath, 'utf8'));
  const metadata = toPublicWebsiteBuildMetadata({
    builtAt: '2026-08-11T18:30:00.000Z',
    operationalSnapshotGeneratedAt: snapshot.generatedAt,
  });

  assert.equal(PUBLIC_WEBSITE_BUILD_METADATA_ROUTE, '/build-metadata.json');
  assert.deepEqual(metadata, {
    version: 1,
    builtAt: '2026-08-11T18:30:00.000Z',
    operationalSnapshot: {
      generatedAt: snapshot.generatedAt,
    },
  });
  assert.deepEqual(assertPublicWebsiteBuildMetadata(metadata), metadata);
  assert.equal(containsPrivateOperationalContentField(metadata), false);
  assert.throws(
    () =>
      assertPublicWebsiteBuildMetadata({
        ...metadata,
        stewardEmail: 'private@example.org',
      }),
    /private fields/
  );
});

test('publish-health migration stores durable state and reuses the deduplicated review queue', async () => {
  const migration = await readFile(contentPublishHealthMigrationPath, 'utf8');

  assert.match(migration, /create table if not exists content\.publish_health/);
  assert.match(migration, /deployed_build_at timestamptz/);
  assert.match(migration, /deployed_snapshot_generated_at timestamptz/);
  assert.match(migration, /stale_alert_active boolean/);
  assert.match(migration, /build_failed_alert_active boolean/);
  assert.match(migration, /publish_health_status in \('active', 'recovered'\)/);
  assert.match(migration, /content_review_notification_event_key_idx/);
  assert.doesNotMatch(migration, /email|ip_address|user_agent|steward_notes/);
});

test('Keystatic and Astro content configs expose editorial collections only', async () => {
  const [keystaticConfig, astroContentConfig] = await Promise.all([
    readFile(keystaticConfigPath, 'utf8'),
    readFile(astroContentConfigPath, 'utf8'),
  ]);
  const astroCollections = astroContentConfig.match(/export const collections = \{([\s\S]*?)\n\};/)?.[1] ?? '';

  for (const collection of ['themes', 'people', 'chapters', 'chapterInitiatives', 'chapter_initiatives', 'guilds', 'projects']) {
    assert.doesNotMatch(keystaticConfig, new RegExp(`\\b${collection}:\\s*collection\\(`));
    assert.doesNotMatch(astroCollections, new RegExp(`\\b${collection}\\b`));
  }
  assert.doesNotMatch(keystaticConfig, /Operational Project Slug|relatedProjectSlugs|value: 'projects'|chapterInitiatives|chapter_initiatives/);
  assert.doesNotMatch(astroContentConfig, /relatedProjectSlugs/);

  for (const collection of ['stories', 'resources', 'books']) {
    assert.match(keystaticConfig, new RegExp(`\\b${collection}:\\s*collection\\(`));
    assert.match(astroCollections, new RegExp(`\\b${collection}\\b`));
  }
});

test('editorial content does not carry project reference metadata', async () => {
  const problems = [];
  for (const filePath of await readFilesWithExtensions(editorialContentDir, ['.json'])) {
    const source = await readFile(filePath, 'utf8');
    if (/"collection"\s*:\s*"projects"|relatedProjectSlugs/.test(source)) {
      problems.push(filePath.replace(`${rootDir}/`, ''));
    }
  }

  assert.deepEqual(problems, []);
});

test('chapter initiatives are operational records and projects stay guild-owned', async () => {
  const snapshot = assertPublicOperationalContentSnapshot(
    JSON.parse(await readFile(snapshotPath, 'utf8'))
  );
  const chapterSlugs = new Set(snapshot.chapters.map((chapter) => chapter.slug));
  const guildSlugs = new Set(snapshot.guilds.map((guild) => guild.slug));
  const chapterInitiativeSeed = await readCollection('chapter-initiatives');

  assert.equal(chapterInitiativeSeed.size, snapshot.chapterInitiatives.length);
  for (const initiative of snapshot.chapterInitiatives) {
    assert.equal(typeof initiative.chapterSlug, 'string');
    assert.equal(chapterSlugs.has(initiative.chapterSlug), true);
    assert.equal(Object.hasOwn(initiative, 'guild'), false);
    assert.equal(Object.hasOwn(initiative, 'guildSlug'), false);
  }

  for (const project of snapshot.projects) {
    assert.equal(typeof project.guild, 'string');
    assert.equal(guildSlugs.has(project.guild), true);
    assert.equal(Object.hasOwn(project, 'chapterSlug'), false);
  }

  const projected = toPublicOperationalContentSnapshot({
    guilds: [{ slug: 'dev-guild', name: 'Dev Guild' }],
    projects: [
      { slug: 'valid-project', name: 'Valid Project', guild: 'dev-guild' },
      { slug: 'missing-guild-project', name: 'Missing Guild Project', guild: 'missing-guild' },
      { slug: 'blank-guild-project', name: 'Blank Guild Project', guild: '' },
    ],
  });
  assert.deepEqual(projected.projects.map((project) => project.slug), ['valid-project']);
});

test('chapter initiative cards do not render dead links when no URL is present', async () => {
  const source = await readFile(chapterPagePath, 'utf8');

  // Card renders an <article> when there is no href, and a link otherwise.
  assert.match(source, /<Card href=\{href \|\| undefined\} as="article"/);
  assert.doesNotMatch(source, /href=\{href \|\| '#'\}/);
});

test('cards on every page come from the Card primitive and do not move on hover', async () => {
  // Website QA, November 2026, finding 9: one card treatment. Pages place cards
  // and lay out what sits inside them; the surface (border, radius, card tone,
  // hover) lives in components/ui/Card.astro. The standalone map edit and
  // moderation pages use Card too (PRD-1422).
  const pageFiles = (await readdir(websitePagesDir, { recursive: true }))
    .map((file) => String(file).replaceAll('\\', '/'))
    .filter((file) => file.endsWith('.astro'));
  const sourcePaths = [
    ...pageFiles.map((file) => join(websitePagesDir, file)),
    join(rootDir, 'packages/website/src/components/page-sections/GardenAssessment.astro'),
    join(rootDir, 'packages/website/src/components/page-sections/BookDialog.astro'),
  ];
  const problems = [];
  for (const path of sourcePaths) {
    const source = await readFile(path, 'utf8');
    const styles = [...source.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((match) => match[1]).join('\n');
    for (const [, selectorText, body] of styles.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const selector = selectorText.trim().replace(/\s+/g, ' ');
      if (/background:\s*var\(--gp-card(-elev)?\)/.test(body) && /border-radius:/.test(body)) {
        problems.push(`${path}: ${selector} repeats the card surface; use Card`);
      }
      if (/:hover/.test(selector) && /transform:/.test(body)) {
        problems.push(`${path}: ${selector} moves on hover (DESIGN.md Motion)`);
      }
    }
  }
  assert.deepEqual(problems, []);

  const card = await readFile(join(rootDir, 'packages/website/src/components/ui/Card.astro'), 'utf8');
  const cardStyles = card.slice(card.indexOf('<style>'));
  assert.doesNotMatch(cardStyles, /transform\s*:|box-shadow:\s*var\(--gp-shadow-card-lg\)/);
  assert.match(cardStyles, /\.gp-card\[hidden\]/, 'a filtered card must still hide');
  assert.match(card, /const Tag = href \? 'a' : \(as \?\? 'div'\);/);
});

test('a focused primary button keeps the focus ring under its glow', async () => {
  // DESIGN.md: the lime focus ring marks every interactive element. The ring is
  // a box-shadow in gp-tokens.css, and the primary glow would replace it, so the
  // primary button's focus-visible state keeps both.
  const button = await readFile(join(rootDir, 'packages/website/src/components/ui/Button.astro'), 'utf8');
  assert.match(
    button,
    /\.gp-button\.is-primary:focus-visible\s*\{[^}]*box-shadow:\s*var\(--gp-shadow-focus\),\s*var\(--gp-shadow-pill\)/
  );
});

// A stylesheet's top-level `selector { declarations }` rules, by selector.
// Rules inside at-rule blocks (@container, @media and so on) are left out.
function topLevelCssRules(css) {
  const rules = new Map();
  let depth = 0;
  let start = 0;
  let selector = '';
  for (let index = 0; index < css.length; index += 1) {
    if (css[index] === '{') {
      if (depth === 0) {
        selector = css.slice(start, index).trim();
        start = index + 1;
      }
      depth += 1;
    } else if (css[index] === '}') {
      depth -= 1;
      if (depth === 0) {
        if (!selector.startsWith('@')) rules.set(selector, css.slice(start, index));
        start = index + 1;
      }
    }
  }
  return rules;
}

test('the standalone map pages reset the body margin that GpLayout resets elsewhere', async () => {
  for (const [page, bodyClass] of [['map/edit.astro', 'map-edit-root'], ['map/moderate.astro', 'moderation-root']]) {
    const source = await readFile(join(websitePagesDir, page), 'utf8');
    assert.match(source, new RegExp(`<body class="gp-root ${bodyClass}">`), `${page} body classes`);
    // Only a live top-level rule counts: not one in a comment or inside an
    // @container or @media block that might not apply.
    const css = [...source.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)]
      .map((match) => match[1].replace(/\/\*[\s\S]*?\*\//g, ''))
      .join('\n');
    const bodyRule = topLevelCssRules(css).get(`.${bodyClass}`) ?? '';
    assert.match(bodyRule, /(^|;)\s*margin:\s*0\s*(;|$)/, `${page} resets the body margin`);
  }
});

test('noindex chapters keep their own page while staying out of discovery', async () => {
  const [librarySource, chapterPage] = await Promise.all([
    readFile(operationalContentLibraryPath, 'utf8'),
    readFile(chapterPagePath, 'utf8'),
  ]);

  assert.match(
    librarySource,
    /getOperationalChapterPages\(\)[\s\S]*?getOperationalCollection\('chapters'\)/
  );
  assert.match(
    librarySource,
    /getOperationalChapters\(\)[\s\S]*?getOperationalChapterPages\(\)[\s\S]*?!hasNoindex/
  );
  assert.match(
    chapterPage,
    /getStaticPaths\(\)[\s\S]*?getOperationalChapterPages\(\)/
  );
  assert.match(chapterPage, /noindex=\{data\.seo\?\.noindex\}/);
});

test('inactive and archived chapters get no page anywhere; forming and active chapters keep theirs', async () => {
  assert.equal(hasChapterPage({ status: 'active' }), true);
  assert.equal(hasChapterPage({ status: 'forming' }), true);
  assert.equal(hasChapterPage({}), true);
  assert.equal(hasChapterPage({ status: 'inactive' }), false);
  assert.equal(hasChapterPage({ status: ' Archived ' }), false);

  // The page route, the chapter index, the home map, the sitemap and related
  // chapters all read chapters through getOperationalChapterPages, so the
  // rule has to live there for no link to point at a page that is not built.
  const librarySource = await readFile(operationalContentLibraryPath, 'utf8');
  assert.match(
    librarySource,
    /getOperationalChapterPages\(\)[\s\S]*?getOperationalCollection\('chapters'\)[\s\S]*?hasChapterPage\(item\.data\)/
  );
});

test('locations and impact-source feeds only list chapters that get a page', async () => {
  assert.deepEqual(
    [...chapterPageSlugs([
      { slug: 'open', status: 'active' },
      { slug: 'starting', status: 'forming' },
      { slug: 'paused', status: 'inactive' },
      { slug: 'closed', status: 'archived' },
      { status: 'active' },
    ])].sort(),
    ['open', 'starting']
  );

  // The snapshot's precomputed locations and impact-source bindings leave out
  // only noindex chapters, and both link to /chapters/<slug>, so the website
  // filters them against the chapters that get a page.
  const librarySource = await readFile(operationalContentLibraryPath, 'utf8');
  assert.match(
    librarySource,
    /getOperationalLocations\(\)[\s\S]*?chapterPageSlugs\(snapshot\.chapters\)[\s\S]*?locations\.filter\(/
  );
  assert.match(
    librarySource,
    /getOperationalImpactSourceBindings\(\)[\s\S]*?chapterPageSlugs\(snapshot\.chapters\)[\s\S]*?bindings\.chapters\.filter\(/
  );
});

test('chapter pages render approved media and steward avatar cards', async () => {
  const [chapterPage, chapterIndexPage] = await Promise.all([
    readFile(chapterPagePath, 'utf8'),
    readFile(join(websitePagesDir, 'chapters/index.astro'), 'utf8'),
  ]);

  assert.match(chapterPage, /import Avatar from/);
  assert.match(chapterPage, /media\.reviewStatus === 'approved'/);
  assert.match(chapterPage, /data\.image \|\| media\.image/);
  assert.match(chapterPage, /gp-chapter-hero-media/);
  assert.match(chapterPage, /gp-chapter-steward-card/);
  assert.match(chapterIndexPage, /import AvatarStack from/);
  assert.match(chapterIndexPage, /approvedImageFor/);
  assert.match(chapterIndexPage, /chapter\.data\.image \|\| media\.image/);
  assert.match(chapterIndexPage, /gp-chapters-card-stewards/);
});

test('story pages render markdown lists and use authored featured ordering', async () => {
  const [storyDetailPage, storiesIndexPage, homePage] = await Promise.all([
    readFile(storyDetailPagePath, 'utf8'),
    readFile(storiesIndexPagePath, 'utf8'),
    readFile(homePagePath, 'utf8'),
  ]);

  assert.match(storyDetailPage, /kind: 'ul'/);
  assert.match(storyDetailPage, /kind: 'ol'/);
  assert.match(storyDetailPage, /<li>/);
  assert.match(storyDetailPage, /linkifyText/);
  assert.match(storyDetailPage, /gp-story-hero-media/);
  assert.match(storiesIndexPage, /featuredStoryRank/);
  assert.match(storiesIndexPage, /gp-stories-feature-media/);
  assert.match(storiesIndexPage, /gp-stories-card-media/);
  assert.match(homePage, /homeStoryRank/);
  assert.doesNotMatch(homePage, /Meta items=\{\['Chapter', region\]\}/);
});

test('published stories carry local image metadata', async () => {
  const stories = await readCollection('stories');
  const problems = [];

  for (const [slug, story] of stories) {
    if (story.status !== 'published' || story.seo?.noindex) continue;
    const image = story.image || '';
    const media = story.media ?? {};
    const seo = story.seo ?? {};

    if (!image) problems.push(`${slug} is missing image`);
    if (media.image !== image) problems.push(`${slug} media.image does not match image`);
    if (!media.imageAlt) problems.push(`${slug} is missing media.imageAlt`);
    if (media.ogImage !== image) problems.push(`${slug} media.ogImage does not match image`);
    if (seo.ogImage !== image) problems.push(`${slug} seo.ogImage does not match image`);

    if (image.startsWith('/images/')) {
      await readFile(join(rootDir, 'packages/website/public', image)).catch(() => {
        problems.push(`${slug} points at missing public image ${image}`);
      });
    }
  }

  assert.deepEqual(problems, []);
});

test('YouTube timestamps, durations and links read the way chapters and the player need', () => {
  assert.equal(parseTimestamp('02:40'), 160);
  assert.equal(parseTimestamp('48:54'), 2934);
  assert.equal(parseTimestamp('1:02:03'), 3723);
  assert.equal(parseTimestamp(' 00:05 '), 5);
  for (const unreadable of ['60:00', '2:4', '02:40:', 'two minutes', '', undefined]) {
    assert.equal(parseTimestamp(unreadable), undefined, `${unreadable} is not a timestamp`);
  }

  assert.equal(durationLabel('48:54'), '49 min');
  assert.equal(durationLabel('00:20'), '1 min');
  assert.equal(durationLabel('1:00:00'), '1 hr');
  assert.equal(durationLabel('1:02:03'), '1 hr 2 min');
  assert.equal(durationLabel('soon'), '');

  assert.ok(isYouTubeId('L6BZkCXhBAY'));
  for (const notAnId of ['L6BZkCXhBA', 'L6BZkCXhBAY1', 'L6BZkCXhBA!', '', undefined]) {
    assert.equal(isYouTubeId(notAnId), false, `${notAnId} is not a video ID`);
  }

  assert.equal(youtubeWatchUrl('L6BZkCXhBAY'), 'https://www.youtube.com/watch?v=L6BZkCXhBAY');
  assert.equal(youtubeWatchUrl('L6BZkCXhBAY', 160), 'https://www.youtube.com/watch?v=L6BZkCXhBAY&t=160s');

  // Posters and band links must stay on this site the way a browser reads them.
  for (const path of ['/images/stories/greenpill-irl-ep1.jpg', '/garden', '/garden#steps']) {
    assert.ok(isSitePath(path), `${path} is a site path`);
  }
  for (const elsewhere of ['https://example.com/a.jpg', '//example.com/a.jpg', '/\\example.com/a.jpg', '/\t/example.com', 'images/a.jpg', '', undefined]) {
    assert.equal(isSitePath(elsewhere), false, `${JSON.stringify(elsewhere)} is not a site path`);
  }

  const embed = new URL(youtubeEmbedUrl('L6BZkCXhBAY', 160));
  assert.equal(embed.origin, 'https://www.youtube-nocookie.com');
  assert.equal(embed.pathname, '/embed/L6BZkCXhBAY');
  assert.equal(embed.searchParams.get('autoplay'), '1');
  assert.equal(embed.searchParams.get('start'), '160');
  assert.equal(new URL(youtubeEmbedUrl('L6BZkCXhBAY')).searchParams.has('start'), false);
});

test('video stories name a YouTube video, a site-hosted poster and chapters in time order', async () => {
  const stories = await readCollection('stories');
  const problems = [];
  let videoStories = 0;

  for (const [slug, story] of stories) {
    const video = story.video ?? {};
    if (!video.youtubeId && !video.duration && !(video.chapters ?? []).length) continue;
    videoStories += 1;

    if (!isYouTubeId(video.youtubeId)) problems.push(`${slug} video.youtubeId is not an 11-character YouTube ID`);
    const poster = story.media?.image || story.image || '';
    if (!poster.startsWith('/images/')) problems.push(`${slug} needs a site-hosted poster under /images/, not "${poster}"`);

    const duration = parseTimestamp(video.duration);
    if (duration === undefined) problems.push(`${slug} video.duration "${video.duration ?? ''}" is not mm:ss or h:mm:ss`);

    let previousStart = -1;
    (video.chapters ?? []).forEach((chapter, index) => {
      const where = `${slug} chapter ${index + 1} (${chapter.start})`;
      const start = parseTimestamp(chapter.start);
      if (start === undefined) {
        problems.push(`${where} is not mm:ss or h:mm:ss`);
        return;
      }
      if (!chapter.label?.trim()) problems.push(`${where} has no label`);
      if (start <= previousStart) problems.push(`${where} does not come after the chapter before it`);
      if (duration !== undefined && start >= duration) problems.push(`${where} starts after the video ends`);
      previousStart = start;
    });
  }

  assert.deepEqual(problems, []);
  assert.ok(videoStories > 0, 'at least one story carries a video, so this check is not empty');
});

test('the featured-episode band names a published story with a video, and hides rather than break', async () => {
  const [homePage, stories] = await Promise.all([readJson('home-page.json'), readCollection('stories')]);
  const entries = [...stories].map(([id, data]) => ({ id, data }));
  const config = homePage.featuredEpisode;

  // An empty slug hides the band on purpose; a filled one must resolve.
  if (config?.storySlug) {
    const view = featuredEpisodeView(config, entries);
    assert.ok(view, `featuredEpisode.storySlug "${config.storySlug}" names a published story with a video and a poster`);
    assert.equal(view.storyHref, `/stories/${config.storySlug}`);
    if (config.cta?.label || config.cta?.href) {
      assert.ok(view.cta, 'featuredEpisode.cta has a label and a site path or https address');
    }
  }

  const story = {
    id: 'an-episode',
    data: {
      title: 'An episode',
      status: 'published',
      publishDate: '2026-11-05',
      dek: 'The story dek.',
      image: '/images/stories/an-episode.jpg',
      media: { image: '/images/stories/an-episode.jpg' },
      video: { youtubeId: 'L6BZkCXhBAY', duration: '48:54' },
    },
  };
  const withData = (data) => [{ ...story, data: { ...story.data, ...data } }];
  const band = { storySlug: 'an-episode', overline: 'Podcast · Series · Episode 1', title: '', dek: '' };

  const view = featuredEpisodeView(band, [story]);
  assert.deepEqual(view?.overline, ['Podcast', 'Series', 'Episode 1']);
  assert.equal(view?.title, 'An episode', 'an empty band title falls back to the story title');
  assert.equal(view?.dek, 'The story dek.');
  assert.equal(view?.durationLabel, '49 min');
  assert.deepEqual(view?.video, {
    id: 'L6BZkCXhBAY',
    title: 'An episode',
    duration: '48:54',
    poster: '/images/stories/an-episode.jpg',
  });

  assert.equal(featuredEpisodeView({ ...band, storySlug: '' }, [story]), undefined);
  assert.equal(featuredEpisodeView({ ...band, storySlug: 'missing' }, [story]), undefined);
  assert.equal(featuredEpisodeView(band, withData({ status: 'draft' })), undefined);
  assert.equal(featuredEpisodeView(band, withData({ seo: { noindex: true } })), undefined);
  assert.equal(featuredEpisodeView(band, withData({ video: { youtubeId: 'not-an-id' } })), undefined);
  assert.equal(featuredEpisodeView(band, withData({ image: '', media: { image: '' } })), undefined);
  // A poster on another host would load before play, so the band stays hidden.
  const remote = 'https://example.com/episode.jpg';
  assert.equal(featuredEpisodeView(band, withData({ image: remote, media: { image: remote } })), undefined);

  const ctaFor = (href) => featuredEpisodeView({ ...band, cta: { label: 'Discuss', href } }, [story])?.cta;
  assert.deepEqual(ctaFor('https://hub.regencoordination.xyz/t/478'), { label: 'Discuss', href: 'https://hub.regencoordination.xyz/t/478' });
  assert.deepEqual(ctaFor('/garden'), { label: 'Discuss', href: '/garden' });
  // Browsers read the backslash and the tab forms as links to example.com.
  for (const unsafe of ['javascript:alert(1)', 'http://example.com', '//example.com', '/\\example.com/path', '/\t/example.com', 'garden', '']) {
    assert.equal(ctaFor(unsafe), undefined, `${JSON.stringify(unsafe)} is left out`);
  }
});

test('the site embeds video only through the click-to-load player', async () => {
  const websiteSrc = join(rootDir, 'packages/website/src');
  const playerPath = join(websiteSrc, 'components/ui/YouTubePlayer.astro');
  const youtubeLibPath = join(websiteSrc, 'lib/youtube.ts');
  // src/data holds snapshots of outside text (the podcast feed, Directus
  // content); the build copies their images, and pages print their words.
  const generatedDataDir = join(websiteSrc, 'data');
  const problems = [];

  const sourceFiles = (await readFilesWithExtensions(websiteSrc, ['.astro', '.ts', '.mjs', '.json', '.css']))
    .filter((file) => !file.startsWith(`${generatedDataDir}/`));
  for (const file of sourceFiles) {
    const source = await readFile(file, 'utf8');
    const name = file.slice(rootDir.length + 1);
    if (/i\.ytimg\.com|img\.youtube\.com/.test(source)) problems.push(`${name} loads a YouTube thumbnail; copy the poster into public/images`);
    if (/youtube\.com\/embed/.test(source)) problems.push(`${name} embeds youtube.com; use YouTubePlayer (youtube-nocookie, on click)`);
    if (/<iframe\b/i.test(source)) problems.push(`${name} has an iframe that loads with the page`);
    if (/https:\/\/(?:www\.)?youtube-nocookie\.com/.test(source) && file !== youtubeLibPath) {
      problems.push(`${name} builds embed URLs outside src/lib/youtube.ts`);
    }
    if (/createElement\(\s*['"]iframe['"]/.test(source) && file !== playerPath) problems.push(`${name} creates an iframe outside YouTubePlayer`);
  }
  assert.deepEqual(problems, []);

  const [player, homePage, storyPage, keystaticConfig, astroContentConfig] = await Promise.all([
    readFile(playerPath, 'utf8'),
    readFile(homePagePath, 'utf8'),
    readFile(storyDetailPagePath, 'utf8'),
    readFile(keystaticConfigPath, 'utf8'),
    readFile(astroContentConfigPath, 'utf8'),
  ]);

  // The player renders only with a poster this site serves (builds do not run
  // this test, so the component holds the rule itself). The poster stays a
  // link to YouTube, and only a plain click plays here.
  assert.match(player, /\{isYouTubeId\(videoId\) && isSitePath\(poster\) && \(/);
  assert.match(storyPage, /const hasVideo = isYouTubeId\(videoId\) && isSitePath\(storyImage\);/);
  assert.match(player, /class="gp-youtube-poster" href=\{youtubeWatchUrl\(videoId\)\}/);
  assert.match(player, /isPlainPrimaryClick\(event\)/);
  assert.match(player, /frame\.title = /);
  assert.match(player, /frame\.referrerPolicy = 'strict-origin-when-cross-origin'/);

  // The band sits between the hero and the Stories bento, and its story is not repeated there.
  const bandAt = homePage.indexOf('<FeaturedEpisode');
  assert.ok(bandAt > homePage.indexOf('gp-home-hero-actions'), 'the band follows the hero');
  assert.ok(bandAt < homePage.indexOf('gp-home-stories'), 'the band comes before the Stories bento');
  assert.match(homePage, /featuredEpisodeView\(homePage\.featuredEpisode, allStories\)/);
  assert.match(homePage, /s\.id !== featuredEpisode\?\.storyId/);

  // Video stories play in the story header, with chapter links that drive the player.
  assert.match(storyPage, /<YouTubePlayer/);
  assert.match(storyPage, /data-youtube-start=\{chapter\.start\}/);

  // Keystatic saves keep the fields, and Astro reads them.
  assert.match(keystaticConfig, /video: videoField/);
  assert.match(keystaticConfig, /featuredEpisode: fields\.object\(/);
  assert.match(astroContentConfig, /video: videoSchema/);
});

test('website page typography avoids viewport-scaled type and negative tracking', async () => {
  const problems = [];
  for (const filePath of await readAstroFiles(websitePagesDir)) {
    const source = await readFile(filePath, 'utf8');
    if (/font-size:\s*clamp\([^;]*(?:vw|vi)/.test(source)) {
      problems.push(`${filePath.replace(`${rootDir}/`, '')} uses viewport-scaled font-size`);
    }
    if (/letter-spacing:\s*-\d/.test(source)) {
      problems.push(`${filePath.replace(`${rootDir}/`, '')} uses negative letter-spacing`);
    }
  }

  assert.deepEqual(problems, []);
});

test('repo agent guidance points at the canonical website stylesheet', async () => {
  const problems = [];

  for (const filePath of repoGuidancePaths) {
    const source = await readFile(filePath, 'utf8');
    const label = filePath.replace(`${rootDir}/`, '');
    if (source.includes('packages/website/src/styles/global.css')) {
      problems.push(`${label} points at removed global.css`);
    }
    // CLAUDE.md may be the one-line import of AGENTS.md, which carries the pointer.
    const importsAgentsGuide = /^@\.?\/?AGENTS\.md$/m.test(source);
    if (!source.includes('packages/website/src/styles/gp-tokens.css') && !importsAgentsGuide) {
      problems.push(`${label} does not mention canonical gp-tokens.css`);
    }
  }

  assert.deepEqual(problems, []);
});

test('site shell keeps the graphic page background visible', async () => {
  const header = await readFile(join(websiteShellDir, 'SiteHeader.astro'), 'utf8');
  const footer = await readFile(join(websiteShellDir, 'SiteFooter.astro'), 'utf8');

  assert.match(header, /background:\s*none|rgba\(7,\s*24,\s*15,\s*0\.[0-6]/);
  assert.doesNotMatch(header, /var\(--gp-bg\)\s*92%/);
  // The footer paints no background of its own at any width, so the page
  // background shows through.
  const footerRules = [...footer.matchAll(/\.gp-site-footer\s*\{([^}]*)\}/g)];
  assert.notEqual(footerRules.length, 0);
  for (const [, declarations] of footerRules) {
    assert.doesNotMatch(declarations, /background/);
  }
  assert.doesNotMatch(footer, /background:\s*var\(--gp-green-950\)/);
});

test('illustrated background keeps small text readable (PRD-1446)', async () => {
  const [layout, tokens] = await Promise.all([
    readFile(join(rootDir, 'packages/website/src/layouts/GpLayout.astro'), 'utf8'),
    readFile(join(rootDir, 'packages/website/src/styles/gp-tokens.css'), 'utf8'),
  ]);

  // Afo's "quiet lines" pick: a 60% green-950 scrim between the line art and
  // the glows. Without it, lime labels fall to 4.48:1 and lime chips to 3.62:1.
  // The pseudo-element must exist and cover the whole layer for the scrim to paint.
  const scrimRule = /\.gp-background-parallax::after\s*\{([^}]*)\}/.exec(layout)?.[1] ?? '';
  assert.match(scrimRule, /\bcontent:\s*'';/);
  assert.match(scrimRule, /\bposition:\s*absolute;/);
  assert.match(scrimRule, /\binset:\s*0;/);
  assert.match(scrimRule, /background-color:\s*color-mix\(in srgb, var\(--gp-green-950\) 60%, transparent\);/);
  // Visitors who ask for more contrast read on the plain canvas, with each
  // text tone one step brighter.
  assert.match(layout, /@media \(prefers-contrast: more\), \(forced-colors: active\)\s*\{\s*body\.gp-root \.gp-background-parallax\s*\{\s*display:\s*none;/);
  const moreContrast = /@media \(prefers-contrast: more\)\s*\{\s*:root\s*\{([^}]*)\}/.exec(tokens)?.[1] ?? '';
  assert.match(moreContrast, /--gp-fg-muted:\s*var\(--gp-off-white\);/);
  assert.match(moreContrast, /--gp-fg-dim:\s*var\(--gp-off-white-muted\);/);
  // The focus ring stays opaque (the old 40% lime ring read at 2:1), and
  // forced-colors themes, which drop box-shadow, get an outline instead.
  assert.match(tokens, /--gp-shadow-focus:\s*0 0 0 2px var\(--gp-green-950\), 0 0 0 4px var\(--gp-ring\);/);
  assert.match(tokens, /@media \(forced-colors: active\)\s*\{\s*\.gp-root :focus-visible\s*\{\s*outline:\s*2px solid CanvasText !important;/);
});

test('footer links come from social-links.json, with Keystatic fields to edit them', async () => {
  const [footer, socialLinksSource, keystaticConfig] = await Promise.all([
    readFile(join(websiteShellDir, 'SiteFooter.astro'), 'utf8'),
    readFile(join(editorialContentDir, 'social-links.json'), 'utf8'),
    readFile(keystaticConfigPath, 'utf8'),
  ]);
  const socialLinks = JSON.parse(socialLinksSource);
  const frontmatter = footer.slice(0, footer.indexOf('<footer'));

  // Outside links live in content/social-links.json; the footer keeps none,
  // and leaves out a link whose URL an editor removed.
  assert.doesNotMatch(footer, /https?:\/\//);
  assert.match(footer, /\.filter\(\(item\) => item\.href\)/);
  const footerKeys = ['twitter', 'telegram', 'linkedin', 'youtube', 'hub', 'codeOfConduct', 'events', 'stewardCall', 'github', 'builderPortfolio'];
  for (const key of footerKeys) {
    assert.match(socialLinks[key], /^https:\/\//, `social-links.json ${key}`);
    assert.match(footer, new RegExp(`socialLinks\\.${key}\\b`), `footer reads ${key}`);
  }
  // hub.greenpill.network does not load; the footer's Hub is the Regen Coordination Hub.
  assert.equal(socialLinks.hub, 'https://hub.regencoordination.xyz');

  const schemaBlock = /socialLinks: singleton\(\{[\s\S]*?schema: \{([\s\S]*?)\n\s*\},\n\s*\}\),/.exec(keystaticConfig)?.[1] ?? '';
  for (const key of Object.keys(socialLinks)) {
    assert.match(schemaBlock, new RegExp(`\\b${key}: fields\\.`), `Keystatic socialLinks field ${key}`);
  }
  for (const key of footerKeys) {
    assert.match(schemaBlock, new RegExp(`\\b${key}: fields\\.url\\(\\{[^}]*validation: \\{ isRequired: true \\}`), `Keystatic requires ${key}`);
  }
});

test('each footer column holds at most four links, with no Farcaster and the Regen Hub under Resources', async () => {
  // Afo's rule (November 2026): at most four links per footer column. Connect
  // dropped Farcaster, and the Regen Hub moved to Resources.
  const footer = await readFile(join(websiteShellDir, 'SiteFooter.astro'), 'utf8');
  const columns = new Map(
    [...footer.matchAll(/heading: '([^']+)',\s*items: \[([\s\S]*?)\n\s*\],/g)].map(([, heading, items]) => [
      heading,
      [...items.matchAll(/label: '([^']+)'/g)].map(([, label]) => label),
    ]),
  );

  assert.deepEqual([...columns.keys()], ['Network', 'Get involved', 'Resources', 'Connect']);
  for (const [heading, labels] of columns) {
    assert.ok(labels.length <= 4, `footer ${heading} has ${labels.length} links: ${labels.join(', ')}`);
  }
  assert.deepEqual(columns.get('Connect'), ['X / Twitter', 'Telegram', 'LinkedIn', 'YouTube']);
  assert.deepEqual(columns.get('Resources'), ['Library', 'Stories', 'Podcast', 'Regen Hub']);
  assert.doesNotMatch(footer, /socialLinks\.farcaster|label: 'Farcaster'/);
});

test('the steward booking link has one source: stewardCall in social-links.json', async () => {
  const [socialLinks, garden] = await Promise.all([readJson('social-links.json'), readJson('garden.json')]);
  assert.match(socialLinks.stewardCall, /^https:\/\//);

  // Like the Telegram step, the steward call step keeps no URL of its own,
  // and the unused preview card that carried another copy is gone.
  const callSteps = garden.steps.filter((step) => step.surfaceType === 'steward-call');
  assert.equal(callSteps.length, 1);
  assert.equal(callSteps[0].cta.href, '');
  assert.equal('stewardCallPreview' in garden, false);

  // No page, component, library, content file or Keystatic default keeps a copy.
  const websiteDir = join(rootDir, 'packages/website');
  const sourceFiles = [
    ...await readFilesWithExtensions(join(websiteDir, 'src'), ['.astro', '.ts', '.json', '.md']),
    keystaticConfigPath,
  ];
  const copies = [];
  for (const filePath of sourceFiles) {
    if ((await readFile(filePath, 'utf8')).includes(socialLinks.stewardCall)) {
      copies.push(filePath.slice(websiteDir.length + 1));
    }
  }
  assert.deepEqual(copies, ['src/content/social-links.json']);
});

test('page calls to action share CtaStrip, which keeps lime on the button', async () => {
  // DESIGN.md > Calls to action (PRD-1422): the lift panel steps the green
  // scale and leaves lime to the primary button, with no lime border, tint or glow.
  const strip = await readFile(join(rootDir, 'packages/website/src/components/ui/CtaStrip.astro'), 'utf8');
  const stripStyles = strip.slice(strip.indexOf('<style>'));
  assert.doesNotMatch(stripStyles, /--gp-primary|--gp-lime|184,\s*232,\s*53|::before/);
  assert.match(stripStyles, /\.gp-cta-strip\.is-lift \{[^}]*background: var\(--gp-surface\)/);

  for (const page of ['chapters/index.astro', 'chapters/[slug].astro', 'guilds/[slug].astro']) {
    const source = await readFile(join(websitePagesDir, page), 'utf8');
    assert.match(source, /<CtaStrip\b/, `${page} uses CtaStrip`);
    assert.doesNotMatch(source, /cta-inner|cta-actions/, `${page} keeps no CTA panel of its own`);
  }
});

test('library podcast section uses RSS snapshot and in-page audio', async () => {
  const [libraryPage, podcastSnapshotSource] = await Promise.all([
    readFile(libraryPagePath, 'utf8'),
    readFile(podcastSnapshotPath, 'utf8'),
  ]);
  const podcastSnapshot = JSON.parse(podcastSnapshotSource);

  assert.equal(podcastSnapshot.sourceUrl, 'https://rss.libsyn.com/shows/400481/destinations/3304589.xml');
  // The count is whatever the feed carried when the snapshot was taken; the
  // Pages build refreshes it, so pin its shape rather than a number.
  assert.equal(Number.isInteger(podcastSnapshot.episodeCount), true);
  assert.equal(podcastSnapshot.episodeCount >= podcastSnapshot.episodes.length, true);
  // The committed fallback meets the same checks a refresh must pass.
  assert.deepEqual(snapshotProblems(podcastSnapshot), []);

  assert.match(libraryPage, /import podcastFeed/);
  assert.match(libraryPage, /podcastFeed\.episodeCount/);
  assert.match(libraryPage, /id="podcast"/);
  assert.match(libraryPage, /<audio class="gp-library-audio/);
  assert.doesNotMatch(libraryPage, /episodeResources\.map/);
  assert.doesNotMatch(libraryPage, /guideResources\.map/);
  assert.doesNotMatch(libraryPage, /gp-library-play/);
});

function podcastFeedItem(title: string, urls: { link?: string; audioUrl?: string; image?: string } = {}) {
  const slug = title.toLowerCase().replace(/\W+/g, '-');
  return [
    '<item>',
    `<title>${title}</title>`,
    `<link>${urls.link ?? `https://example.com/episodes/${slug}`}</link>`,
    `<enclosure url="${urls.audioUrl ?? `https://example.com/audio/${slug}.mp3`}" type="audio/mpeg" length="1000"/>`,
    urls.image ? `<itunes:image href="${urls.image}"/>` : '',
    '</item>',
  ].join('');
}

function podcastFeedXml(items: string[], channel: { link?: string; image?: string } = {}) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0">',
    '<channel>',
    '<title>Test feed</title>',
    `<link>${channel.link ?? 'https://example.com/'}</link>`,
    '<description>A feed for tests.</description>',
    `<itunes:image href="${channel.image ?? 'https://example.com/cover.jpg'}"/>`,
    ...items,
    '</channel>',
    '</rss>',
  ].join('\n');
}

test('podcast refresh publishes only https links and media from the feed', () => {
  const { snapshot } = parseFeed(podcastFeedXml([
    podcastFeedItem('Safe episode'),
    podcastFeedItem('Script image', { image: 'javascript:alert(1)' }),
    podcastFeedItem('Script link', { link: 'javascript:alert(document.domain)' }),
    // unwrap() decodes entities twice, so this becomes javascript: too.
    podcastFeedItem('Encoded script link', { link: '&amp;#106;avascript:alert(1)' }),
    podcastFeedItem('Hidden script link', { link: '<![CDATA[ JaVa\tScRiPt:alert(1)]]>' }),
    podcastFeedItem('Relative link', { link: '/episodes/relative' }),
    podcastFeedItem('Data audio', { audioUrl: 'data:audio/mpeg;base64,AAAA' }),
    podcastFeedItem('Plain http audio', { audioUrl: 'http://example.com/audio.mp3' }),
  ]));

  assert.deepEqual(snapshot.episodes.map((episode) => episode.title), ['Safe episode', 'Script image']);
  // A bad episode image falls back to the channel cover instead of dropping the episode.
  assert.equal(snapshot.episodes[1].image, 'https://example.com/cover.jpg');
  assert.doesNotMatch(JSON.stringify(snapshot), /javascript:|data:|http:\/\//i);

  const { snapshot: hostileChannel } = parseFeed(podcastFeedXml(
    [podcastFeedItem('Safe episode')],
    { link: 'javascript:alert(1)', image: 'javascript:alert(2)' },
  ));

  assert.equal(hostileChannel.siteUrl, '');
  assert.equal(hostileChannel.image, '');
  assert.equal(hostileChannel.episodes[0].image, '');
});

test('podcast refresh keeps the existing snapshot when the feed is short', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'podcast-snapshot-'));
  const targetPath = join(directory, 'podcast-feed-snapshot.json');
  const playable = (count: number) => Array.from({ length: count }, (_, index) => podcastFeedItem(`Episode ${index + 1}`));

  try {
    await writeFile(targetPath, '{"committed":true}\n');
    // Skipped items do not count toward the minimum.
    const shortFeed = podcastFeedXml([
      ...playable(minimumRecentEpisodes - 1),
      podcastFeedItem('Script link', { link: 'javascript:alert(1)' }),
    ]);

    await assert.rejects(writeSnapshotFromFeed(shortFeed, targetPath), /snapshot checks/);
    assert.equal(await readFile(targetPath, 'utf8'), '{"committed":true}\n');

    await writeSnapshotFromFeed(podcastFeedXml(playable(minimumRecentEpisodes)), targetPath);
    const written = JSON.parse(await readFile(targetPath, 'utf8'));
    assert.equal(written.episodes.length, minimumRecentEpisodes);
    assert.deepEqual(snapshotProblems(written), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('library lists guilds under the anchor that guild breadcrumbs link to, without the retired Knowledge Garden block', async () => {
  const [libraryPage, libraryContentSource] = await Promise.all([
    readFile(libraryPagePath, 'utf8'),
    readFile(join(editorialContentDir, 'library.json'), 'utf8'),
  ]);
  const libraryContent = JSON.parse(libraryContentSource);

  assert.match(libraryPage, /id="guilds"/);
  assert.doesNotMatch(libraryPage, /Knowledge Garden|gardenGuides|gp-library-garden/);
  // Search results and link previews describe only what the page holds.
  assert.doesNotMatch(libraryPage, /Garden onboarding/);
  assert.doesNotMatch(libraryContent.seo.description, /Garden/);
});

test('every book links to files that ship with the site and opens a detail dialog', async () => {
  const publicDir = join(rootDir, 'packages/website/public');
  const libraryPage = await readFile(libraryPagePath, 'utf8');
  const problems = [];

  for (const [slug, book] of await readCollection('books')) {
    const siteLinks = [
      ['image', book.image],
      ['ebookLink', book.ebookLink],
      ...(book.formats ?? []).map((format, index) => [`formats[${index}].link`, format.link]),
      ...(book.translations ?? []).map((translation, index) => [`translations[${index}].link`, translation.link]),
    ];
    for (const [field, link] of siteLinks) {
      if (typeof link !== 'string' || !link) {
        problems.push(`books/${slug}.json ${field} is empty`);
        continue;
      }
      if (!link.startsWith('/')) continue;
      const file = await stat(join(publicDir, decodeURI(link))).catch(() => null);
      if (!file?.isFile()) {
        problems.push(`books/${slug}.json ${field} points at missing file ${link}`);
      }
    }
    if (!book.ebookLink?.startsWith('/pdf/')) {
      problems.push(`books/${slug}.json ebookLink should be a site PDF so the cover works without JavaScript`);
    }
  }

  assert.deepEqual(problems, []);
  assert.match(libraryPage, /<BookDialog/);
  assert.match(libraryPage, /href=\{book\.data\.ebookLink\}/);
  assert.match(libraryPage, /data-book-dialog-trigger=/);
});

test('scheduled Pages builds refresh the podcast snapshot without blocking the publish', async () => {
  const workflow = await readFile(join(rootDir, '.github/workflows/github-pages.yml'), 'utf8');
  const refreshStep = workflow.match(/- name: Refresh podcast feed snapshot\n([\s\S]*?)\n\n/)?.[1] ?? '';

  // The schedule lives in the trigger workflow, which starts the Pages workflow on main.
  const trigger = await readFile(join(rootDir, '.github/workflows/pages-rebuild-trigger.yml'), 'utf8');
  assert.match(trigger, /schedule:/);
  assert.match(trigger, /gh workflow run github-pages\.yml .*--ref main/);
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(refreshStep, /continue-on-error: true/);
  assert.match(refreshStep, /run: bun --no-env-file scripts\/podcast-feed-snapshot\.ts/);
  assert.equal(
    workflow.indexOf('- name: Refresh podcast feed snapshot') < workflow.indexOf('- name: Build website'),
    true,
  );
});

test('Garden assessment counts every pick and restores answers saved in either shape', async () => {
  const { scoreAssessment, assessmentPicks } = await import('../packages/website/src/lib/garden-assessment.ts');

  // Single choices score as they did before any question took several answers.
  assert.deepEqual(
    scoreAssessment({ q1: ['build'], q2: ['build'], q3: ['story'], q4: ['story'], q5: ['local'], q6: ['learn'], q7: ['steward'] }),
    { primary: 'build', secondary: 'story', score: 2 },
  );

  // Every ticked box counts. Without the two checkbox groups these single
  // choices would tie all five paths; with them, Build leads on 3 of 7.
  assert.deepEqual(
    scoreAssessment({ q1: ['build', 'story'], q2: ['local'], q3: ['build', 'steward'], q4: ['build'], q5: ['story'], q6: ['steward'], q7: ['learn'] }),
    { primary: 'build', secondary: null, score: 3 },
  );

  // A question adds at most one point to a path: ticking every box lifts all
  // five paths equally, and a repeated pick counts once.
  assert.deepEqual(
    scoreAssessment({
      q1: ['learn', 'local', 'build', 'story', 'steward'],
      q2: ['local'],
      q3: ['story', 'story'],
      q4: ['story'],
      q5: ['learn'],
      q6: ['story'],
      q7: ['local'],
    }),
    { primary: 'story', secondary: null, score: 4 },
  );

  // Answers saved before this change held one path string per question.
  assert.deepEqual(assessmentPicks('learn', true), ['learn']);
  assert.deepEqual(assessmentPicks(['local', 'unknown', 'local', 'build'], true), ['local', 'build']);
  assert.deepEqual(assessmentPicks(['story', 'build'], false), ['story']);
  assert.deepEqual(assessmentPicks(undefined, false), []);
  assert.deepEqual(assessmentPicks({ path: 'learn' }, true), []);
});

test('Garden assessment keeps answers picked before its script restores saved ones', async () => {
  const { restoreAssessmentAnswers } = await import('../packages/website/src/lib/garden-assessment.ts');
  const questions = [
    { id: 'q1', multiple: true },
    { id: 'q2', multiple: false },
    { id: 'q3', multiple: true },
  ];

  // Nothing picked on the page yet: saved answers come back in either shape.
  assert.deepEqual(restoreAssessmentAnswers(questions, {}, { q1: ['local', 'build'], q2: 'learn' }), {
    answers: { q1: ['local', 'build'], q2: ['learn'] },
    changed: false,
  });

  // A slow load: the visitor picked q3 before the script ran, and the saved
  // payload has no q3. The pick stays, and the merged answers need saving.
  assert.deepEqual(restoreAssessmentAnswers(questions, { q3: ['story'] }, { q1: ['local'] }), {
    answers: { q1: ['local'], q3: ['story'] },
    changed: true,
  });

  // A pick already on the page wins over a saved answer to the same question.
  assert.deepEqual(restoreAssessmentAnswers(questions, { q2: ['steward'] }, { q2: ['learn'] }), {
    answers: { q2: ['steward'] },
    changed: true,
  });

  // The browser put back the same picks that were saved: nothing new to save.
  assert.deepEqual(restoreAssessmentAnswers(questions, { q1: ['build', 'local'] }, { q1: ['local', 'build'] }), {
    answers: { q1: ['build', 'local'] },
    changed: false,
  });

  // No saved payload, or one that is not an object.
  assert.deepEqual(restoreAssessmentAnswers(questions, {}, undefined), { answers: {}, changed: false });
  assert.deepEqual(restoreAssessmentAnswers(questions, { q2: ['local'] }, 'not an object'), {
    answers: { q2: ['local'] },
    changed: true,
  });
});

test('operational content snapshot generation quarantines unsafe records and rejects non-published input', () => {
  const quarantined = [];
  const snapshot = toPublicOperationalContentSnapshot({
    chapters: [
      {
        slug: 'private-node',
        name: 'Private Node',
        lat: 1,
        long: 1,
        privateEmail: 'private@example.com',
      },
      {
        slug: 'safe-chapter',
        name: 'Safe Chapter',
        summary: 'A public-safe chapter.',
      },
    ],
  }, {
    onQuarantine: (records) => quarantined.push(...records),
  });

  // Privacy still fails closed per record: unsafe records are dropped from the
  // projection instead of failing the entire snapshot (agent route + deploys).
  assert.deepEqual(snapshot.chapters.map((chapter) => chapter.slug), ['safe-chapter']);
  assert.deepEqual(quarantined, [
    { collection: 'chapters', slug: 'private-node', reason: 'private_field' },
  ]);

  assert.equal(containsPrivateOperationalContentField({ ip: '127.0.0.1' }), true);
  assert.equal(containsPrivateOperationalContentField({ media: { reviewStatus: 'approved' } }), false);
  assert.equal(containsPrivateOperationalContentField({ media: { reviewNotes: 'internal note' } }), true);
  assert.equal(containsPrivateOperationalContentField({ rawSocialMetadata: { handle: '@example' } }), true);

  assert.throws(
    () => toPublicOperationalContentSnapshot({
      chapters: [{
        slug: 'draft-chapter',
        name: 'Draft Chapter',
        publicationStatus: 'pending_review',
      }],
    }),
    /non-published/
  );

  assert.throws(
    () => assertPublicOperationalContentSnapshot({
      version: 1,
      generatedAt: '2026-05-19T00:00:00.000Z',
      themes: [],
      people: [],
      chapters: [{ slug: 'draft-chapter', publicationStatus: 'pending_review' }],
      chapterInitiatives: [],
      guilds: [],
      projects: [],
      locations: [],
      impactSourceBindings: { version: 1, generatedAt: '2026-05-19T00:00:00.000Z', chapters: [] },
    }),
    /non-published/
  );
});

test('public operational chapter media requires approved provenance', () => {
  const base = {
    version: 1,
    generatedAt: '2026-05-20T00:00:00.000Z',
    themes: [],
    people: [],
    chapterInitiatives: [],
    guilds: [],
    projects: [],
    locations: [],
    impactSourceBindings: { version: 1, generatedAt: '2026-05-20T00:00:00.000Z', chapters: [] },
  };

  assert.equal(containsUnapprovedChapterMedia({
    ...base,
    chapters: [{
      slug: 'needs-photo',
      name: 'Needs Photo',
      media: { reviewStatus: 'needs-steward-photo' },
    }],
  }), false);

  assert.throws(
    () => assertPublicOperationalContentSnapshot({
      ...base,
      chapters: [{
        slug: 'pending-photo',
        name: 'Pending Photo',
        image: 'https://example.com/photo.jpg',
        media: { image: 'https://example.com/photo.jpg', reviewStatus: 'pending' },
      }],
    }),
    /unapproved chapter media/
  );

  assert.doesNotThrow(
    () => assertPublicOperationalContentSnapshot({
      ...base,
      chapters: [{
        slug: 'approved-photo',
        name: 'Approved Photo',
        image: 'https://example.com/photo.jpg',
        media: {
          image: 'https://example.com/photo.jpg',
          imageAlt: 'People gathered at a local chapter event.',
          imageSourceUrl: 'https://example.com/event',
          imageCredit: 'Example Chapter',
          reviewStatus: 'approved',
        },
      }],
    })
  );
});

const uploadedChapterImageUrl = 'https://admin.example.org/assets/1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed';

// uploads: chapter slugs that have an uploaded image, as the agent reports them.
function projectChapters(chapters, uploads = []) {
  const quarantined = [];
  const withheld = [];
  const snapshot = toPublicOperationalContentSnapshot({ chapters }, {
    onQuarantine: (records) => quarantined.push(...records),
    onChapterImagesWithheld: (records) => withheld.push(...records),
    uploadedChapterImageUrls: new Map(uploads.map((slug) => [slug, uploadedChapterImageUrl])),
  });
  return { snapshot, quarantined, withheld };
}

test('a chapter with an unapproved sourced image stays published without the image', () => {
  const { snapshot, quarantined, withheld } = projectChapters([{
    slug: 'unreviewed-media',
    name: 'Unreviewed Media',
    image: 'https://example.com/image.jpg',
    imageAlt: 'A description typed before the review finished.',
    media: {
      image: 'https://example.com/image.jpg',
      ogImage: 'https://example.com/image.jpg',
      imageAlt: 'Sourced alt text.',
      imageCredit: 'Sourced credit',
      imageSourceUrl: 'https://example.com/source',
      reviewStatus: 'pending',
    },
    seo: { title: 'Unreviewed Media', ogImage: 'https://example.com/image.jpg' },
  }]);

  const [chapter] = snapshot.chapters;
  assert.equal(chapter.slug, 'unreviewed-media');
  assert.equal(chapter.image, '');
  assert.deepEqual(chapter.media, {});
  assert.deepEqual(chapter.seo, { title: 'Unreviewed Media' });
  assert.equal(JSON.stringify(snapshot).includes('example.com/image.jpg'), false);
  assert.deepEqual(withheld, [{ slug: 'unreviewed-media', reason: 'unapproved_media' }]);
  assert.deepEqual(quarantined, []);
});

test('an uploaded chapter image is published without a media review and keeps the chapter on the site', () => {
  const { snapshot, quarantined, withheld } = projectChapters([{
    slug: 'forming-chapter',
    name: 'Forming Chapter',
    image: '',
    imageFileId: '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed',
    imageAlt: 'Stewards planting trees at the first chapter meetup.',
    imageCredit: 'Forming Chapter stewards',
    media: { reviewStatus: 'needs-steward-photo' },
  }], ['forming-chapter']);

  const [chapter] = snapshot.chapters;
  assert.equal(chapter.slug, 'forming-chapter');
  assert.equal(chapter.image, uploadedChapterImageUrl);
  assert.deepEqual(chapter.media, {
    image: uploadedChapterImageUrl,
    ogImage: uploadedChapterImageUrl,
    imageAlt: 'Stewards planting trees at the first chapter meetup.',
    imageCredit: 'Forming Chapter stewards',
    reviewStatus: 'approved',
  });
  for (const inputOnlyField of ['uploadedImageUrl', 'imageFileId', 'imageAlt', 'imageCredit']) {
    assert.equal(Object.hasOwn(chapter, inputOnlyField), false);
  }
  assert.deepEqual(withheld, []);
  assert.deepEqual(quarantined, []);
});

test('an uploaded chapter image replaces the sourced image and never inherits its metadata', () => {
  const sourced = {
    image: '/images/chapters/sourced.jpg',
    media: {
      image: '/images/chapters/sourced.jpg',
      ogImage: '/images/chapters/sourced.jpg',
      imageAlt: 'The sourced venue photo.',
      imageCredit: 'Sourced Photographer',
      imageSourceUrl: 'https://example.com/sourced-event',
      reviewStatus: 'approved',
    },
  };

  const { snapshot } = projectChapters([
    {
      ...sourced,
      slug: 'copied-social-image',
      name: 'Copied Social Image',
      seo: { title: 'Copied', ogImage: '/images/chapters/sourced.jpg' },
    },
    {
      ...sourced,
      slug: 'own-social-image',
      name: 'Own Social Image',
      imageAlt: 'The steward photo.',
      seo: { title: 'Own', ogImage: '/images/chapters/social-card.jpg' },
    },
    {
      ...sourced,
      media: { ...sourced.media, reviewStatus: 'pending' },
      slug: 'unreviewed-social-image',
      name: 'Unreviewed Social Image',
      seo: { title: 'Unreviewed', ogImage: '/images/chapters/social-card.jpg' },
    },
  ], ['copied-social-image', 'own-social-image', 'unreviewed-social-image']);
  const bySlug = Object.fromEntries(snapshot.chapters.map((chapter) => [chapter.slug, chapter]));

  // No alt text or credit was supplied for the upload, so none is shown: the
  // sourced photo's description, credit, and source link belong to that photo.
  assert.equal(bySlug['copied-social-image'].image, uploadedChapterImageUrl);
  assert.deepEqual(bySlug['copied-social-image'].media, {
    image: uploadedChapterImageUrl,
    ogImage: uploadedChapterImageUrl,
    reviewStatus: 'approved',
  });
  assert.equal(bySlug['copied-social-image'].seo.ogImage, uploadedChapterImageUrl);

  // A separate, approved social card is an editorial choice and stays.
  assert.equal(bySlug['own-social-image'].media.imageAlt, 'The steward photo.');
  assert.equal(bySlug['own-social-image'].seo.ogImage, '/images/chapters/social-card.jpg');

  // An unreviewed sourced social card must not ride along with the upload.
  assert.equal(bySlug['unreviewed-social-image'].seo.ogImage, uploadedChapterImageUrl);
  assert.equal(JSON.stringify(snapshot).includes('Sourced Photographer'), false);
  assert.equal(JSON.stringify(snapshot).includes('sourced-event'), false);
});

test('chapter alt text and credit columns describe the approved sourced image, with the original as fallback', () => {
  const { snapshot, withheld } = projectChapters([{
    slug: 'sourced-chapter',
    name: 'Sourced Chapter',
    image: '/images/chapters/sourced.jpg',
    imageAlt: 'Corrected alt text from the steward.',
    imageCredit: '',
    media: {
      image: '/images/chapters/sourced.jpg',
      ogImage: '/images/chapters/sourced.jpg',
      imageAlt: 'Original alt text.',
      imageCredit: 'Original Photographer',
      imageSourceUrl: 'https://example.com/sourced-event',
      reviewStatus: 'approved',
    },
  }]);

  const [chapter] = snapshot.chapters;
  assert.equal(chapter.image, '/images/chapters/sourced.jpg');
  assert.equal(chapter.media.imageAlt, 'Corrected alt text from the steward.');
  assert.equal(chapter.media.imageCredit, 'Original Photographer');
  assert.equal(chapter.media.imageSourceUrl, 'https://example.com/sourced-event');
  assert.equal(Object.hasOwn(chapter, 'imageAlt'), false);
  assert.deepEqual(withheld, []);
});

test('a chapter record cannot declare its own uploaded image', () => {
  // An upload is published without a media review, so only the caller that
  // owns the upload store may say one exists.
  const selfDeclared = 'https://elsewhere.example/unreviewed.jpg';
  const { snapshot, withheld } = projectChapters([
    { slug: 'no-image', name: 'No Image', uploadedImageUrl: selfDeclared },
    {
      slug: 'unreviewed',
      name: 'Unreviewed',
      uploadedImageUrl: selfDeclared,
      image: 'https://example.com/image.jpg',
      media: { image: 'https://example.com/image.jpg', reviewStatus: 'pending' },
    },
  ]);

  assert.equal(JSON.stringify(snapshot).includes('elsewhere.example'), false);
  assert.equal(JSON.stringify(snapshot).includes('uploadedImageUrl'), false);
  assert.deepEqual(snapshot.chapters.map((chapter) => chapter.image ?? ''), ['', '']);
  assert.deepEqual(withheld, [{ slug: 'unreviewed', reason: 'unapproved_media' }]);
});

test('an upload address that is not a web URL is not published', () => {
  for (const address of ['javascript:alert(1)', '/assets/relative', 'data:image/png;base64,AAAA', '']) {
    const snapshot = toPublicOperationalContentSnapshot(
      { chapters: [{ slug: 'odd-upload', name: 'Odd Upload' }] },
      { uploadedChapterImageUrls: new Map([['odd-upload', address]]) }
    );
    assert.equal(snapshot.chapters[0].image ?? '', '', address);
    assert.deepEqual(snapshot.chapters[0].media, {}, address);
  }
});

test('the committed fallback snapshot projects to itself', async () => {
  // Every live chapter predates the alt text and credit columns. Projecting the
  // snapshot the site already ships must not change a single public record.
  const committed = JSON.parse(await readFile(snapshotPath, 'utf8'));
  const projected = toPublicOperationalContentSnapshot({
    themes: committed.themes,
    people: committed.people,
    chapters: committed.chapters,
    chapterInitiatives: committed.chapterInitiatives,
    guilds: committed.guilds,
    projects: committed.projects,
    generatedAt: committed.generatedAt,
  }, {
    onQuarantine: (records) => assert.fail(`quarantined ${JSON.stringify(records)}`),
    onChapterImagesWithheld: (records) => assert.fail(`withheld ${JSON.stringify(records)}`),
  });

  assert.ok(committed.chapters.some((chapter) => chapter.media?.imageAlt), 'the snapshot has described images');
  for (const collection of ['themes', 'people', 'chapters', 'chapterInitiatives', 'guilds', 'projects', 'locations']) {
    assert.deepEqual(projected[collection], committed[collection], collection);
  }
});

test('seed files and the agent write the same fallback snapshot for the same content', async () => {
  // content:snapshot (seed files) and content:snapshot:from-agent write the
  // same file, so for the same content they must write the same bytes,
  // whatever key order a seed file uses (PRD-1421).
  const committed = JSON.parse(await readFile(snapshotPath, 'utf8'));
  const reversed = (value) => {
    if (Array.isArray(value)) return value.map(reversed);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).reverse().map(([key, nested]) => [key, reversed(nested)]));
  };
  const folders = {
    themes: 'themes',
    people: 'people',
    chapters: 'chapters',
    chapterInitiatives: 'chapter-initiatives',
    guilds: 'guilds',
    projects: 'projects',
  };
  const seedDir = await mkdtemp(join(tmpdir(), 'operational-seed-'));
  try {
    const input = {};
    for (const [collection, folder] of Object.entries(folders)) {
      await mkdir(join(seedDir, folder));
      for (const { slug, id: _id, ...record } of committed[collection]) {
        await writeFile(join(seedDir, folder, `${slug}.json`), `${JSON.stringify(reversed(record), null, 2)}\n`);
      }
      input[collection] = await readOperationalSeedCollection(seedDir, folder);
    }
    const rebuilt = toPublicOperationalContentSnapshot({ ...input, generatedAt: committed.generatedAt });
    // Compared as lines of the written file, so key order counts.
    const actual = JSON.stringify(rebuilt, null, 2).split('\n');
    const expected = JSON.stringify(committed, null, 2).split('\n');
    const line = expected.findIndex((text, index) => actual[index] !== text);
    assert.equal(line, -1, `line ${line + 1}: expected ${expected[line]?.trim()}, got ${actual[line]?.trim()}`);
    assert.equal(actual.length, expected.length);
  } finally {
    await rm(seedDir, { recursive: true, force: true });
  }
});

test('chapter image projection is stable when a published snapshot is projected again', () => {
  const first = projectChapters([
    {
      slug: 'uploaded',
      name: 'Uploaded',
      imageAlt: 'An uploaded photo.',
      media: { reviewStatus: 'needs-steward-photo' },
    },
    {
      slug: 'withheld',
      name: 'Withheld',
      image: 'https://example.com/image.jpg',
      media: { image: 'https://example.com/image.jpg', reviewStatus: 'pending' },
    },
    {
      slug: 'sourced',
      name: 'Sourced',
      image: '/images/chapters/sourced.jpg',
      imageAlt: 'Column alt text.',
      media: { image: '/images/chapters/sourced.jpg', imageAlt: 'Original.', reviewStatus: 'approved' },
    },
  ], ['uploaded']);
  assert.equal(first.snapshot.chapters.find((chapter) => chapter.slug === 'uploaded').image, uploadedChapterImageUrl);
  const second = projectChapters(first.snapshot.chapters);

  assert.deepEqual(second.snapshot.chapters, first.snapshot.chapters);
  assert.deepEqual(second.withheld, []);
  assert.deepEqual(second.quarantined, []);
});

// What the migration does to real rows is proven against a database by
// scripts/chapter-image-fields.integration.ts. This only pins its shape.
test('chapter image migration adds alt text and credit without disturbing live chapters', async () => {
  const migration = await readFile(chapterImageAltCreditMigrationPath, 'utf8');

  // Nullable on purpose: Directus sends null for an emptied input, and its
  // required check only treats null as missing.
  assert.match(migration, /add column if not exists image_alt text,/);
  assert.match(migration, /add column if not exists image_credit text;/);
  assert.doesNotMatch(migration, /image_(alt|credit) text not null/);
  assert.match(migration, /'imageAlt', nullif\(btrim\(image_alt\), ''\)/);
  assert.match(migration, /'imageCredit', nullif\(btrim\(image_credit\), ''\)/);
  // The view still exposes the file id and the stored media for the agent.
  assert.match(migration, /'imageFileId', image_file/);
  assert.match(migration, /'media', media,/);
  // Backfill copies sourced metadata only, and is not a content edit.
  assert.match(migration, /where image_file is null/);
  assert.match(
    migration,
    /disable trigger chapters_touch_updated_at;[\s\S]*update content\.chapters[\s\S]*enable trigger chapters_touch_updated_at;/
  );
  // An accepted image becomes the chapter's one image.
  assert.match(migration, /image_file = case\s+when proposed_image <> '' then null/);
  // A withheld image has its own alert and leaves the quarantine alert free.
  assert.match(migration, /'chapter_image_withheld'/);
  assert.match(migration, /content_review_notification_image_withheld_idx[\s\S]*where kind = 'chapter_image_withheld'/);
  assert.doesNotMatch(migration, /STORAGE_TIGRIS_SECRET|DATABASE_URL/);
});

test('alert episode migration makes only open snapshot alerts unique and keeps the alert history', async () => {
  const migration = await readFile(snapshotAlertEpisodesMigrationPath, 'utf8');

  assert.match(migration, /add column if not exists resolved_at timestamptz;/);
  // A resolved row no longer blocks the alert for the record's next episode.
  assert.match(
    migration,
    /create unique index content_review_notification_quarantine_idx\s+on content\.review_notifications \(kind, record_collection, record_slug\)\s+where kind = 'record_quarantined' and resolved_at is null;/
  );
  assert.match(
    migration,
    /create unique index content_review_notification_image_withheld_idx\s+on content\.review_notifications \(record_slug\)\s+where kind = 'chapter_image_withheld' and resolved_at is null;/
  );
  // The earlier migrations create these names only when they are missing, so
  // applying one of them after this keeps the open-only definition.
  const reviewNotificationsMigration = await readFile(
    join(rootDir, 'packages/agent/migrations/026_content_review_notifications.sql'),
    'utf8'
  );
  const imageMigration = await readFile(chapterImageAltCreditMigrationPath, 'utf8');
  assert.match(reviewNotificationsMigration, /create unique index if not exists content_review_notification_quarantine_idx/);
  assert.match(imageMigration, /create unique index if not exists content_review_notification_image_withheld_idx/);
  // Sent alerts stay on record: no row is removed or rewritten.
  assert.doesNotMatch(migration, /delete from|truncate|update content\.review_notifications/i);
});

test('chapter upload migration preserves legacy URLs and projects only a Directus file id', async () => {
  const migration = await readFile(chapterImageUploadsMigrationPath, 'utf8');
  assert.match(migration, /add column if not exists image_file uuid/);
  assert.match(migration, /foreign key \(image_file\) references public\.directus_files\(id\)/);
  assert.match(migration, /'imageFileId', image_file/);
  assert.match(migration, /'image', image/);
  assert.match(migration, /content\.safe_jsonb_boolean\(impact_sources, 'impactEnabled', false\)/);
  assert.doesNotMatch(migration, /\bdata\s*\|\|/);
  assert.doesNotMatch(migration, /STORAGE_TIGRIS_SECRET|DATABASE_URL/);
});

test('Directus chapter enrichment targets visible active chapters and public people only', async () => {
  const enrichment = await loadChapterEnrichment();
  const emailLike = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i;

  assert.deepEqual(
    enrichment.chapters.map((chapter) => chapter.slug).sort(),
    activeChapterEnrichmentSlugs
  );
  assert.equal(enrichment.people.length, 16);
  const chapterImageStatuses = enrichment.chapters.flatMap((chapter) => (
    chapter.image || chapter.media?.image || chapter.media?.ogImage || chapter.seo?.ogImage
      ? [`${chapter.slug}:${chapter.media?.reviewStatus}`]
      : []
  ));
  assert.equal(chapterImageStatuses.length, activeChapterEnrichmentSlugs.length);
  assert.deepEqual(
    chapterImageStatuses.sort(),
    activeChapterEnrichmentSlugs.map((slug) => `${slug}:approved`).sort()
  );
  assert.equal(emailLike.test(JSON.stringify(enrichment)), false);
  assert.equal(enrichment.people.every((person) => person.avatar === ''), true);
});

test('Directus operational enrichment targets public guilds and visible initiatives', async () => {
  const enrichment = await loadOperationalEnrichment();
  const emailLike = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i;
  const initiativeSlugs = new Set(enrichment.chapterInitiatives.map((initiative) => initiative.slug));
  const guildImageStatuses = enrichment.guilds.flatMap((guild) => (
    guild.image || guild.media?.image || guild.media?.ogImage || guild.seo?.ogImage
      ? [`${guild.slug}:${guild.media?.reviewStatus}`]
      : []
  ));

  assert.deepEqual(enrichment.guilds.map((guild) => guild.slug), ['dev-guild', 'greensci', 'writers-guild']);
  assert.deepEqual(guildImageStatuses.sort(), ['dev-guild:approved', 'writers-guild:approved']);
  for (const slug of requiredEnrichedInitiativeSlugs) {
    assert.equal(initiativeSlugs.has(slug), true);
  }
  for (const slug of inactiveInitiativeSlugs) {
    assert.equal(initiativeSlugs.has(slug), false);
  }
  assert.equal(enrichment.chapterInitiatives.some((initiative) => initiative.chapterSlug === 'uncommons'), false);
  assert.equal(emailLike.test(JSON.stringify(enrichment)), false);
});

test('Directus operational access plan separates draft editors from publishers', () => {
  const plan = buildDirectusOperationalPermissionPlan(['content.chapters', 'content.chapter_initiatives'], [
    'intake.map_node_submissions',
    'intake.map_node_private_contacts',
    'intake.map_node_reviews',
    'intake.map_node_moderation_notifications',
    'intake.map_node_moderation_access_links',
    'intake.map_node_intake_settings',
    'intake.map_node_edit_tokens',
    'intake.map_node_update_requests',
  ]);
  const editorUpdate = plan.permissions.find((permission) => (
    permission.role === 'Greenpill Steward Editor' &&
    permission.collection === 'content.chapters' &&
    permission.action === 'update'
  ));
  const publisherUpdate = plan.permissions.find((permission) => (
    permission.role === 'Greenpill Trusted Publisher' &&
    permission.collection === 'content.chapters' &&
    permission.action === 'update'
  ));
  const initiativeEditorUpdate = plan.permissions.find((permission) => (
    permission.role === 'Greenpill Steward Editor' &&
    permission.collection === 'content.chapter_initiatives' &&
    permission.action === 'update'
  ));
  const initiativePublisherUpdate = plan.permissions.find((permission) => (
    permission.role === 'Greenpill Trusted Publisher' &&
    permission.collection === 'content.chapter_initiatives' &&
    permission.action === 'update'
  ));
  const operator = plan.policies.find((policy) => policy.name === 'Greenpill Operator');
  const moderatorSubmissionRead = plan.permissions.find((permission) => (
    permission.role === 'Greenpill Steward Moderator' &&
    permission.collection === 'intake.map_node_submissions' &&
    permission.action === 'read'
  ));
  const moderatorPrivateContactRead = plan.permissions.find((permission) => (
    permission.role === 'Greenpill Steward Moderator' &&
    permission.collection === 'intake.map_node_private_contacts' &&
    permission.action === 'read'
  ));
  const moderatorModerationNotificationRead = plan.permissions.find((permission) => (
    permission.role === 'Greenpill Steward Moderator' &&
    permission.collection === 'intake.map_node_moderation_notifications' &&
    permission.action === 'read'
  ));
  const trustedPrivateContactRead = plan.permissions.find((permission) => (
    permission.role === 'Greenpill Trusted Publisher' &&
    permission.collection === 'intake.map_node_private_contacts' &&
    permission.action === 'read'
  ));
  const trustedModerationNotificationRead = plan.permissions.find((permission) => (
    permission.role === 'Greenpill Trusted Publisher' &&
    permission.collection === 'intake.map_node_moderation_notifications' &&
    permission.action === 'read'
  ));
  const moderatorAccessLinkRead = plan.permissions.find((permission) => (
    permission.role === 'Greenpill Steward Moderator' &&
    permission.collection === 'intake.map_node_moderation_access_links' &&
    permission.action === 'read'
  ));
  const trustedAccessLinkRead = plan.permissions.find((permission) => (
    permission.role === 'Greenpill Trusted Publisher' &&
    permission.collection === 'intake.map_node_moderation_access_links' &&
    permission.action === 'read'
  ));
  const moderatorUpdateRequestRead = plan.permissions.find((permission) => (
    permission.role === 'Greenpill Steward Moderator' &&
    permission.collection === 'intake.map_node_update_requests' &&
    permission.action === 'read'
  ));
  const moderatorEditTokenRead = plan.permissions.find((permission) => (
    permission.role === 'Greenpill Steward Moderator' &&
    permission.collection === 'intake.map_node_edit_tokens' &&
    permission.action === 'read'
  ));
  const trustedEditTokenRead = plan.permissions.find((permission) => (
    permission.role === 'Greenpill Trusted Publisher' &&
    permission.collection === 'intake.map_node_edit_tokens' &&
    permission.action === 'read'
  ));

  assert.equal(editorUpdate, undefined);
  assert.equal(initiativeEditorUpdate, undefined);
  assert.deepEqual(
    publisherUpdate.validation.publication_status._in,
    ['draft', 'pending_review', 'published', 'archived']
  );
  assert.equal(publisherUpdate.fields.includes('published_at'), true);
  assert.deepEqual(
    initiativePublisherUpdate.validation.publication_status._in,
    ['draft', 'pending_review', 'published', 'archived']
  );
  assert.equal(initiativePublisherUpdate.fields.includes('published_at'), true);
  assert.equal(publisherUpdate.fields.includes('reviewed_at'), true);
  assert.equal(publisherUpdate.fields.includes('reviewed_by'), true);
  assert.ok(moderatorSubmissionRead);
  assert.ok(trustedPrivateContactRead);
  assert.equal(moderatorAccessLinkRead, undefined);
  assert.equal(trustedAccessLinkRead, undefined);
  assert.equal(moderatorSubmissionRead.fields.includes('raw_note'), false);
  assert.equal(moderatorSubmissionRead.fields.includes('ip_address'), false);
  assert.equal(moderatorSubmissionRead.fields.includes('user_agent'), false);
  assert.equal(moderatorPrivateContactRead, undefined);
  assert.ok(moderatorModerationNotificationRead);
  assert.ok(trustedModerationNotificationRead);
  assert.equal(moderatorModerationNotificationRead.fields.includes('provider_error'), true);
  assert.equal(moderatorModerationNotificationRead.fields.includes('email'), false);
  assert.equal(moderatorModerationNotificationRead.fields.includes('recipient'), false);
  assert.ok(moderatorUpdateRequestRead);
  assert.equal(moderatorUpdateRequestRead.fields.includes('current_public_fields'), true);
  assert.equal(moderatorUpdateRequestRead.fields.includes('proposed_public_fields'), true);
  assert.equal(moderatorUpdateRequestRead.fields.includes('request_email'), false);
  assert.equal(moderatorUpdateRequestRead.fields.includes('requester_ip'), false);
  assert.equal(moderatorUpdateRequestRead.fields.includes('requester_user_agent'), false);
  assert.equal(moderatorUpdateRequestRead.fields.includes('rate_limit_key'), false);
  assert.equal(moderatorUpdateRequestRead.fields.includes('request_metadata'), false);
  assert.equal(moderatorEditTokenRead, undefined);
  assert.ok(trustedEditTokenRead);
  assert.equal(trustedEditTokenRead.fields.includes('token_hash'), true);
  assert.equal(trustedEditTokenRead.fields.includes('request_ip'), true);
  assert.deepEqual(trustedPrivateContactRead.fields, [
    'submission_id',
    'email',
    'contact_consent',
    'created_at',
  ]);
  assert.equal(operator.admin_access, true);
});

test('operational content migration preserves existing Directus-owned rows', async () => {
  const script = await readFile(operationalContentScriptPath, 'utf8');
  const migration = await readFile(chapterInitiativesMigrationPath, 'utf8');

  assert.match(script, /on conflict \(slug\) do nothing/);
  assert.match(script, /content\.chapter_initiatives/);
  assert.match(script, /--allow-existing/);
  assert.match(script, /content:migrate is a one-time seed/);
  assert.doesNotMatch(script, /publication_status = excluded\.publication_status/);
  assert.doesNotMatch(script, /data = excluded\.data/);
  assert.match(migration, /join content\.guilds guild on guild\.slug = project\.guild_slug/);
  assert.match(migration, /guild\.publication_status = 'published'/);
});

test('content dates read as words and never show a day that is not on the calendar', () => {
  assert.equal(formatContentDate('2026'), '2026');
  assert.equal(formatContentDate('2026-03'), 'Mar 2026');
  assert.equal(formatContentDate(' 2026-03-05 '), 'Mar 5, 2026');
  assert.equal(formatContentDate('2024-02-29'), 'Feb 29, 2024');
  assert.equal(formatContentDate('2026-02-29'), 'Feb 2026');
  assert.equal(formatContentDate('2026-02-31'), 'Feb 2026');
  assert.equal(formatContentDate('2026-04-31'), 'Apr 2026');
  assert.equal(formatContentDate('2026-03-00'), 'Mar 2026');
  assert.equal(formatContentDate('2026-13'), '2026');
  assert.equal(formatContentDate('2026-00-10'), '2026');
  assert.equal(formatContentDate('March 2026'), '');
  assert.equal(formatContentDate(undefined), '');
});
