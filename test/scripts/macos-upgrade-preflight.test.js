/* eslint-env jest */
/* eslint-disable jsdoc/require-jsdoc */

import {
  afterEach,
  beforeAll,
  afterAll,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { main } from '../../scripts/macos-upgrade-preflight.js';
import { FileReader } from '../../scripts/macos-upgrade/files.js';
import { formatPreflight } from '../../scripts/macos-upgrade/format.js';
import { classifyJob } from '../../scripts/macos-upgrade/jobs.js';
import { validatePlan } from '../../scripts/macos-upgrade/plan.js';
import { readEmbeddedIdentity } from '../../scripts/macos-upgrade/sea.js';
import { systemTools } from '../../scripts/macos-upgrade/tools.js';
import {
  createDeployment,
  createRecord,
  createRevision,
  DAILY,
  embeddedAssets,
  encodeSeaBlob,
  LABEL,
  wrapMachO,
} from '../helpers/macos-upgrade.js';

// The profile refuses root and other platforms. Apple's tools are injected,
// so only the platform name needs a stand-in on Linux.
const describeAsUser = process.geteuid?.() ? describe : describe.skip;
const onMac = process.platform === 'darwin';
const COMMAND = fileURLToPath(
  new URL('../../scripts/macos-upgrade-preflight.js', import.meta.url),
);
const platform = Object.getOwnPropertyDescriptor(process, 'platform');
beforeAll(() => {
  Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
});
afterAll(() => {
  if (platform) Object.defineProperty(process, 'platform', platform);
});

/** @typedef {ReturnType<typeof createDeployment>} Deployment */
/** @type {Deployment[]} */
const deployments = [];
afterEach(() => {
  for (const deployment of deployments.splice(0)) deployment.dispose();
});
/** @param {Parameters<typeof createDeployment>[0]} [options] @returns {Deployment} */
function deploy(options) {
  const deployment = createDeployment(options);
  deployments.push(deployment);
  return deployment;
}
const codes = (/** @type {Record<string, any>} */ report) =>
  report.issues.map((/** @type {Record<string, any>} */ row) => row.code);

describeAsUser('macOS upgrade preflight', () => {
  it('clears review, replacement and handoff with the exact admission command', async () => {
    const d = deploy();
    d.answerAccess(d.installed, { calendar: 'granted' });
    const before = readdirSync(d.profile.directory);
    const review = await d.check('review');
    expect(codes(review)).toEqual([]);
    expect(review).toMatchObject({
      kind: 'wharfie.macos-upgrade-preflight',
      authority: 'none',
      cleared: true,
      worker: null,
      validUntil: null,
      installed: { revisionId: d.installed.revision.revisionId },
      candidate: { artifactId: d.candidate.record.artifactId },
      changes: {
        inputs: ['source'],
        toolchain: [],
        designatedRequirement: 'changed',
        entitlements: [],
      },
      calendars: { changes: [], resets: [] },
      permissions: [
        {
          name: 'calendar',
          installed: { status: 'granted' },
          candidate: { status: 'missing' },
          changed: ['executable-bytes', 'designated-requirement'],
          recheck: true,
        },
      ],
    });
    // Read-only: no launcher, scratch or report file appeared.
    expect(readdirSync(d.profile.directory)).toEqual(before);

    const { previousPath, report: replace } = await d.replace();
    expect(codes(replace)).toEqual([]);
    expect(replace.validUntil).toBe(d.system.now - 1000 + 600_000);
    d.select(d.candidate);
    d.answerAccess(d.candidate, { calendar: 'granted' });
    const handoff = await d.check('handoff', {
      ...d.observe('ready', {
        admission: {
          timing: {
            observedAt: d.system.now,
            startingAt: 1000,
            readyAt: 9500,
            startupMs: 8500,
          },
        },
      }),
      previousPath,
    });
    expect(codes(handoff)).toEqual([]);
    expect(handoff.startup.startupMs).toBe(8500);
    expect(handoff.bindingId).toBe(replace.bindingId);
    expect(handoff.nextActions).toEqual([
      {
        message: expect.stringContaining('refuses this command if admission'),
        argv: [
          'ops',
          'admission',
          'handoff',
          '--from-revision',
          d.installed.revision.revisionId,
          '--if-version',
          '5',
          '--json',
        ],
      },
    ]);
    const text = formatPreflight(handoff);
    expect(text).toContain('handoff: cleared');
    expect(text).toContain('Worker startup: 8500 ms');
    for (const output of [text, JSON.stringify([review, replace, handoff])])
      expect(output).not.toMatch(
        new RegExp(`${d.root}|${LABEL}|private-input|cdhash of`),
      );
  });

  it('applies the same checks to a rollback', async () => {
    const d = deploy();
    const { installed, candidate } = d.plan;
    Object.assign(d.plan, { installed: candidate, candidate: installed });
    // The files still hold the older release: nothing was replaced yet.
    expect(codes(await d.check('review'))).toEqual(['executable-unexpected']);
    d.select(d.candidate);
    const review = await d.check('review');
    expect(codes(review)).toEqual([]);
    expect(review.candidate.revisionId).toBe(d.installed.revision.revisionId);
    expect(codes(await d.check('replace'))).toEqual(['observation-missing']);
  });

  it('names calendar changes and requires exactly the reviewed resets', async () => {
    const d = deploy({
      installed: { schedules: { daily: DAILY, old: DAILY, same: DAILY } },
      candidate: {
        stepId: 'renamed',
        schedules: {
          daily: { ...DAILY, cron: '0 7 * * *', input: {} },
          added: DAILY,
          same: DAILY,
        },
      },
    });
    const refused = await d.check('review');
    expect(codes(refused)).toEqual(['calendar-reset-unreviewed']);
    expect(refused.calendars).toEqual({
      changes: [
        { scheduleId: 'added', change: 'added', fields: [], reset: true },
        {
          scheduleId: 'daily',
          change: 'changed',
          fields: ['cron', 'input'],
          reset: true,
        },
        { scheduleId: 'old', change: 'removed', fields: [], reset: true },
        // A new workflow plan alone keeps the horizon.
        {
          scheduleId: 'same',
          change: 'workflow-changed',
          fields: [],
          reset: false,
        },
      ],
      resets: ['added', 'daily', 'old'],
    });
    expect(JSON.stringify(refused)).not.toMatch(/0 7 \*|private-input/);
    d.plan.acceptedResets = ['daily', 'old'];
    expect(codes(await d.check('review'))).toEqual([
      'calendar-reset-unreviewed',
    ]);
    d.plan.acceptedResets = ['old', 'daily', 'added'];
    expect((await d.check('review')).cleared).toBe(true);
    d.answerAccess(d.candidate, { calendar: 'granted' });
    const { report } = await d.handoff({ resets: ['added', 'daily', 'old'] });
    expect(codes(report)).toEqual([]);
    expect(report.nextActions[0].argv.slice(-5)).toEqual([
      '--reset-schedule',
      'added',
      'daily',
      'old',
      '--json',
    ]);
  });

  it('hands off again to a release whose own retained calendar was dropped', async () => {
    // Upgrade, roll back and upgrade again: the paused release dropped the
    // calendar, so its history still belongs to this exact candidate.
    const d = deploy({
      candidate: { schedules: { daily: DAILY, own: DAILY } },
    });
    d.plan.acceptedResets = ['own'];
    d.answerAccess(d.candidate, { calendar: 'granted' });
    const rows = [
      {
        scheduleId: 'daily',
        binding: 'transferable',
        cursorRevisionId: d.installed.revision.revisionId,
        overLimit: false,
      },
      {
        scheduleId: 'own',
        binding: 'current',
        cursorRevisionId: d.candidate.revision.revisionId,
        overLimit: false,
      },
    ];
    const { report } = await d.handoff({
      resets: ['own'],
      doctor: { schedules: rows },
      admission: { schedules: rows },
    });
    expect(codes(report)).toEqual([]);
    expect(report.nextActions[0].argv).toContain('own');
  });

  it('refuses more schedules than one local handoff can switch', async () => {
    const names = Array.from({ length: 95 }, (_, index) => `s${index}`);
    const all = Object.fromEntries(names.map((name) => [name, DAILY]));
    const { s0: _dropped, ...rest } = all;
    const d = deploy({
      installed: { schedules: rest },
      candidate: { schedules: all },
    });
    d.plan.acceptedResets = ['s0'];
    expect(codes(await d.check('review'))).toEqual(['calendar-limit']);
  });

  it('refuses a handoff when the worker and the packages disagree about calendars', async () => {
    const d = deploy();
    d.answerAccess(d.candidate, { calendar: 'granted' });
    expect(codes((await d.handoff({ resets: ['daily'] })).report)).toEqual([
      'calendar-reset-mismatch',
      'calendar-not-transferable',
    ]);
  });

  it('reports changed packaged and listed helpers', async () => {
    const d = deploy({
      installed: { assets: { gone: 'a', reader: 'a', stable: 'a' } },
      candidate: { assets: { added: 'b', reader: 'b', stable: 'a' } },
    });
    const [before, after] = ['before', 'after'].map((name) =>
      d.write(d.at('releases', name), name, 0o755),
    );
    d.plan.helpers = [
      { name: 'exporter', installed: before, candidate: after },
      { name: 'unsigned', installed: before, candidate: before },
    ];
    d.system.signatures.set(before, null);
    const report = await d.check('review');
    expect(report.cleared).toBe(true);
    expect(report.helpers).toEqual([
      { name: 'added', source: 'packaged', change: 'added' },
      { name: 'gone', source: 'packaged', change: 'removed' },
      { name: 'reader', source: 'packaged', change: 'changed' },
      {
        name: 'exporter',
        source: 'listed',
        change: 'changed',
        signature: 'changed',
      },
      {
        name: 'unsigned',
        source: 'listed',
        change: 'same',
        signature: 'same',
      },
    ]);
    expect(report.permissions[0].changed).toContain('helpers');
    chmodSync(after, 0o777);
    expect((await d.check('review')).issues).toMatchObject([
      { code: 'file-unverified', subject: 'helpers.exporter' },
    ]);
    rmSync(after);
    expect((await d.check('review')).issues).toMatchObject([
      { code: 'helper-unverified', subject: 'helpers.exporter' },
    ]);
  });

  describe('packages', () => {
    /** @type {[string, (d: Deployment) => void, string[]][]} */
    const cases = [
      [
        'a record from another build',
        (d) => {
          d.write(d.plan.candidate.record, d.installed.record);
        },
        ['artifact-mismatch'],
      ],
      [
        'bytes changed after packaging',
        (d) => appendFileSync(d.plan.candidate.executable, 'x'),
        ['artifact-mismatch'],
      ],
      [
        'an executable without an embedded identity',
        (d) => {
          d.write(d.plan.candidate.executable, 'not Mach-O', 0o700);
        },
        ['artifact-unsupported'],
      ],
      [
        'a missing executable',
        (d) => rmSync(d.plan.candidate.executable),
        ['file-unverified'],
      ],
      [
        'an executable others can replace',
        (d) => chmodSync(d.plan.candidate.executable, 0o770),
        ['file-unverified'],
      ],
      [
        'a linked executable',
        (d) => {
          const link = d.at('releases', 'link');
          symlinkSync(d.plan.candidate.executable, link);
          d.plan.candidate.executable = link;
        },
        ['file-unverified'],
      ],
      [
        'an executable in a linked directory',
        (d) => {
          symlinkSync(d.at('releases'), d.at('linked'));
          d.plan.candidate.executable = d.at('linked', 'candidate');
        },
        ['file-unverified'],
      ],
      [
        'a broken signature',
        (d) => d.system.refuse.add(d.plan.candidate.executable),
        ['signature-invalid'],
      ],
      [
        'an unreadable signature',
        (d) => d.system.signatures.set(d.plan.candidate.executable, null),
        ['signature-invalid'],
      ],
      [
        'a signature that contradicts the package record',
        (d) =>
          d.system.signatures.set(d.plan.candidate.executable, {
            adHoc: false,
          }),
        ['signature-record-mismatch'],
      ],
      [
        'the live executable used as the retained copy',
        (d) => {
          d.plan.installed.executable = d.rendered.files.binary;
        },
        ['release-copy-required'],
      ],
      [
        'the same release twice',
        (d) => {
          d.plan.candidate = d.plan.installed;
        },
        ['same-release'],
      ],
    ];
    it.each(cases)('refuses %s', async (_name, change, expected) => {
      const d = deploy();
      change(d);
      const report = await d.check('review');
      expect(codes(report)).toEqual(expected);
      expect(report.cleared).toBe(false);
      expect(report.nextActions).toEqual([]);
      for (const issue of report.issues) {
        expect(issue.message).toMatch(/\.$/);
        expect(issue.nextStep).toMatch(/\.$/);
      }
    });

    it('refuses a package outside the profile pins or its signing identity', async () => {
      const unpinned = deploy();
      unpinned.plan.profile = {
        ...unpinned.profile,
        artifactIds: [unpinned.installed.record.artifactId],
      };
      expect(codes(await unpinned.check('review'))).toEqual([
        // The deployed launcher also differs from these reviewed options.
        'profile-changed',
        'artifact-not-allowed',
      ]);
      const pinned = deploy({ profile: { identityHash: 'A'.repeat(40) } });
      pinned.system.refuse.add(`pin:${pinned.plan.candidate.executable}`);
      const report = await pinned.check('review');
      expect(report.issues).toMatchObject([
        { code: 'signature-mismatch', subject: 'candidate' },
      ]);
      expect(JSON.stringify(report)).not.toContain('A'.repeat(40));
    });

    it('refuses another application with an otherwise valid package', async () => {
      const d = deploy({ candidate: { appId: 'other' } });
      expect(codes(await d.check('review'))).toEqual(['app-mismatch']);
    });
  });

  describe('profile', () => {
    it.each(
      /** @type {[string, (d: Deployment) => void, string, string][]} */ ([
        [
          'an edited launcher',
          (d) => appendFileSync(d.rendered.files.launcher, '# edited\n'),
          'profile-changed',
          'profile.launcher',
        ],
        [
          'an edited supervisor',
          (d) => appendFileSync(d.rendered.supervisor, '# edited\n'),
          'profile-changed',
          'profile.supervisor',
        ],
        [
          'a changed worker job',
          (d) => {
            d.write(d.rendered.files.plist, {
              ...d.rendered.jobs.get(d.rendered.files.plist),
              KeepAlive: true,
            });
          },
          'profile-changed',
          'profile.worker',
        ],
        [
          'a missing monitor job',
          (d) => rmSync(d.rendered.files.monitorPlist),
          'profile-changed',
          'profile.monitor',
        ],
        [
          'a replaced store',
          (d) => {
            renameSync(d.profile.dataRoot, d.at('old-data'));
            mkdirSync(d.profile.dataRoot, { mode: 0o700 });
          },
          'profile-changed',
          'profile.launcher',
        ],
        [
          'a missing store',
          (d) => rmSync(d.profile.dataRoot, { recursive: true }),
          'profile-unverified',
          'profile',
        ],
        [
          'an extra job in the deployment',
          (d) => {
            d.write(join(d.profile.directory, 'old.plist'), {});
          },
          'job-unlisted',
          'profile',
        ],
        [
          'the wrong live executable',
          (d) => d.select(d.candidate),
          'executable-unexpected',
          'profile.executable',
        ],
        [
          'a second link to the live executable',
          (d) => linkSync(d.rendered.files.binary, d.at('second')),
          'executable-unexpected',
          'profile.executable',
        ],
      ]),
    )('refuses %s', async (_name, change, code, subject) => {
      const d = deploy();
      change(d);
      expect((await d.check('review')).issues).toMatchObject([
        { code, subject },
      ]);
    });
  });

  describe('separate jobs', () => {
    /** @param {Deployment} d @param {Record<string, any>} job @param {boolean} [loaded] @param {string} [folder] */
    function list(d, job, loaded = false, folder = 'output') {
      const plist = d.write(
        d.at(folder, `job-${d.plan.otherJobs.length}.plist`),
        { Label: 'com.example.private-name', ...job },
        0o644,
      );
      d.plan.otherJobs.push({ plist, loaded });
    }

    it('blocks a loaded calendar, a login item that returns and a direct job', async () => {
      const d = deploy();
      list(d, { StartCalendarInterval: { Hour: 6 } }, true);
      list(d, { RunAtLoad: true, Disabled: true }, false, 'LaunchAgents');
      list(
        d,
        {
          ProgramArguments: [
            '/bin/sh',
            '-c',
            `exec '${d.rendered.files.launcher}' ops start`,
          ],
        },
        true,
      );
      list(d, { ...d.rendered.jobs.get(d.rendered.files.plist), Nice: 5 });
      list(d, { StartInterval: 60 }); // Retired: unloaded, outside the login folder.
      list(d, {}, true); // Nothing starts it and it is unrelated.
      const report = await d.check('review');
      expect(
        report.issues.map((/** @type {Record<string, any>} */ row) => [
          row.code,
          row.subject,
        ]),
      ).toEqual([
        ['job-still-active', 'otherJobs[0]'],
        ['job-returns-at-login', 'otherJobs[1]'],
        ['job-still-active', 'otherJobs[2]'],
        ['job-label-reused', 'otherJobs[3]'],
      ]);
      expect(report.otherJobs[0]).toEqual({
        index: 0,
        reportedLoaded: true,
        triggers: ['StartCalendarInterval'],
        sameApplication: false,
        conflict: true,
      });
      expect(report.otherJobs.slice(4)).toMatchObject([
        { conflict: false },
        { conflict: false },
      ]);
      for (const text of [JSON.stringify(report), formatPreflight(report)])
        expect(text).not.toMatch(/private-name|launch\.sh' ops|LaunchAgents\//);
    });

    it('accepts an installed login item that holds the reviewed definition', async () => {
      const d = deploy();
      const worker = d.rendered.jobs.get(d.rendered.files.plist);
      const plist = d.write(
        d.at('LaunchAgents', 'worker.plist'),
        worker ?? {},
        0o644,
      );
      d.plan.otherJobs = [{ plist, loaded: true }];
      expect((await d.check('review')).cleared).toBe(true);
    });

    it('treats an unreadable listed job as a possible conflict', async () => {
      const d = deploy();
      d.plan.otherJobs = [
        { plist: d.at('output', 'missing.plist'), loaded: false },
        {
          plist: d.write(d.at('output', 'broken.plist'), 'not a plist', 0o644),
          loaded: false,
        },
      ];
      const report = await d.check('review');
      expect(codes(report)).toEqual(['job-unverified', 'job-unverified']);
      expect(report.otherJobs[0].conflict).toBeNull();
      expect(formatPreflight(report)).toContain('2 listed, 2 unresolved');
    });

    it('ignores empty and disabled triggers', () => {
      expect(
        classifyJob(
          { KeepAlive: false, RunAtLoad: false, WatchPaths: [] },
          { plist: '/a/LaunchAgents/x', loaded: true, owned: [], paths: [] },
        ),
      ).toEqual({ triggers: [], sameApplication: false, issue: null });
    });
  });

  describe('permissions', () => {
    /** @type {[string, (d: Deployment) => void, string, string][]} */
    const cases = [
      ['no answer', () => {}, 'missing', 'permission-unconfirmed'],
      [
        'an answer from the installed release',
        (d) => {
          d.answerAccess(
            d.candidate,
            { calendar: 'granted' },
            { artifactDigest: d.installed.digest },
          );
        },
        'unverified',
        'permission-unconfirmed',
      ],
      [
        'an answer from another job',
        (d) => {
          d.answerAccess(d.candidate, { calendar: 'granted' }, { job: '0' });
        },
        'unverified',
        'permission-unconfirmed',
      ],
      [
        'an old answer',
        (d) => {
          d.answerAccess(
            d.candidate,
            { calendar: 'granted' },
            { observedAt: d.system.now - 600_001 },
          );
        },
        'stale',
        'permission-unconfirmed',
      ],
      [
        'an answer from before an OS update',
        (d) => {
          d.answerAccess(
            d.candidate,
            { calendar: 'granted' },
            { osBuild: '98Y1' },
          );
        },
        'stale',
        'permission-unconfirmed',
      ],
      [
        'a failed check that printed an answer',
        (d) => {
          d.answerAccess(d.candidate, { calendar: 'granted' }, { exitCode: 1 });
        },
        'unverified',
        'permission-unconfirmed',
      ],
      [
        'an answer that omits the permission',
        (d) => {
          d.answerAccess(d.candidate, { other: 'granted' });
        },
        'unverified',
        'permission-unconfirmed',
      ],
      [
        'an unsupported answer',
        (d) => {
          d.answerAccess(d.candidate, { calendar: 'private-status' });
        },
        'unverified',
        'permission-unconfirmed',
      ],
      [
        'an unreadable answer',
        (d) => {
          d.write(
            join(d.profile.directory, `access.${d.candidate.digest}.json`),
            '{',
          );
        },
        'unverified',
        'permission-unconfirmed',
      ],
      [
        'an unknown answer',
        (d) => {
          d.answerAccess(d.candidate, { calendar: 'unknown' });
        },
        'unknown',
        'permission-unconfirmed',
      ],
      [
        'a denial',
        (d) => {
          d.answerAccess(d.candidate, { calendar: 'denied' });
        },
        'denied',
        'permission-denied',
      ],
      [
        'access that the installed release had',
        (d) => {
          d.answerAccess(
            d.installed,
            { calendar: 'granted' },
            { observedAt: 1000 },
          );
          d.answerAccess(d.candidate, { calendar: 'denied' });
        },
        'denied',
        'permission-lost',
      ],
    ];
    it.each(cases)(
      'blocks the handoff on %s',
      async (_name, answer, status, code) => {
        const d = deploy();
        // The same signing identity is not evidence either.
        for (const release of [d.plan.installed, d.plan.candidate])
          d.system.signatures.set(release.executable, { requirement: 'same' });
        answer(d);
        const { report, cleared } = await d.handoff();
        // Earlier steps report the unknown without blocking.
        expect(cleared.cleared).toBe(true);
        expect(cleared.permissions[0].recheck).toBe(true);
        expect(report.changes.designatedRequirement).toBe('same');
        expect(report.permissions[0].candidate.status).toBe(status);
        expect(report.issues).toMatchObject([
          { code, subject: 'permissions.calendar' },
        ]);
        expect(JSON.stringify(report)).not.toContain('private-status');
      },
    );

    it('distinguishes new, dropped and undeclared needs', async () => {
      const d = deploy();
      d.plan.installed.permissions = ['calendar'];
      d.plan.candidate.permissions = ['photos'];
      const report = await d.check('review');
      expect(report.permissions).toMatchObject([
        {
          name: 'calendar',
          candidate: { status: 'not-required' },
          changed: ['no-longer-required'],
          recheck: false,
        },
        {
          name: 'photos',
          installed: { status: 'not-required' },
          changed: expect.arrayContaining(['newly-required']),
          recheck: true,
        },
      ]);
      const none = deploy({ profile: { accessCheck: undefined } });
      expect(codes(await none.check('review'))).toEqual([
        'access-check-missing',
      ]);
      none.plan.candidate.permissions = [];
      none.plan.installed.permissions = [];
      expect(codes((await none.handoff()).report)).toEqual([]);
    });
  });

  describe('worker state', () => {
    it.each(
      /** @type {[string, Record<string, any>, string[]][]} */ ([
        [
          'an owner that still answers',
          { doctor: { ownerProbe: 'responding' } },
          ['worker-not-stopped'],
        ],
        [
          'an unreleased coordinator',
          {
            doctor: {
              recorded: {
                lifecycle: {
                  revisionId: createRevision().revisionId,
                  status: 'STOPPED',
                },
                coordinatorStatus: 'ACTIVE',
                activation: null,
              },
            },
          },
          ['worker-not-stopped'],
        ],
        [
          'outstanding work',
          {
            doctor: { work: { scanned: 3, nonterminal: 1, blocked: 1 } },
            admission: {
              quiescence: {
                quiescent: false,
                scannedRunCount: 3,
                nonterminalRunCount: 1,
              },
            },
          },
          ['work-outstanding'],
        ],
        [
          'a calendar owned by another revision',
          {
            doctor: {
              schedules: [
                {
                  scheduleId: 'daily',
                  binding: 'different',
                  cursorRevisionId: null,
                  overLimit: false,
                },
              ],
            },
            admission: {
              schedules: [{ scheduleId: 'daily', binding: 'different' }],
            },
          },
          ['calendar-not-current'],
        ],
        [
          'a missing calendar',
          { doctor: { schedules: [] }, admission: { schedules: [] } },
          ['calendar-not-current'],
        ],
        [
          'a report from another release',
          { admission: { revisionId: createRevision().revisionId + 'x' } },
          ['observation-invalid'],
        ],
        [
          'a release without doctor evidence',
          { doctor: { ownerProbe: undefined } },
          ['observation-invalid'],
        ],
        [
          'a worker that changed between captures',
          { admission: { version: 6 } },
          ['observations-disagree'],
        ],
        [
          'a managed update',
          { admission: { serviceDrain: {} } },
          ['service-managed'],
        ],
      ]),
    )('refuses replacement with %s', async (_name, changes, expected) => {
      const d = deploy();
      const report = await d.check('replace', d.observe('stopped', changes));
      expect(codes(report)).toEqual(expected);
      expect(report.issues[0].subject).toBe('installed');
    });

    it('clears replacement again after a candidate that never took over', async () => {
      const d = deploy();
      d.answerAccess(d.candidate, { calendar: 'granted' });
      const { previousPath } = await d.replace();
      d.select(d.candidate);
      // An interrupted handoff can raise the version without reopening.
      const refused = await d.check('handoff', {
        ...d.observe('ready', { version: 6 }),
        previousPath,
      });
      expect(codes(refused)).toEqual(['admission-changed']);
      expect(refused.issues[0].nextStep).toMatch(/repeat the replace step/);
      d.select(d.installed);
      const lifecycle = {
        revisionId: d.candidate.revision.revisionId,
        status: 'STOPPED',
      };
      const stopped = {
        version: 6,
        doctor: {
          recorded: {
            lifecycle,
            coordinatorStatus: 'RELEASED',
            activation: null,
          },
        },
        admission: { lifecycle },
      };
      const again = await d.check('replace', d.observe('stopped', stopped));
      expect(codes(again)).toEqual([]);
      expect(again.worker.admissionVersion).toBe(6);
      lifecycle.revisionId = createRevision({ source: 'other' }).revisionId;
      expect(
        codes(await d.check('replace', d.observe('stopped', stopped))),
      ).toEqual(['worker-not-stopped']);
    });

    it('never repeats values from output it could not verify', async () => {
      const d = deploy();
      for (const admission of [
        { version: '/private-value' },
        { version: 6, pausedRevisionId: '/private-value' },
        { timing: { startupMs: 1, note: '/private-value' } },
      ]) {
        const report = await d.check(
          'replace',
          d.observe('stopped', { admission }),
        );
        expect(report).toMatchObject({
          cleared: false,
          worker: null,
          startup: null,
        });
        expect(JSON.stringify(report)).not.toContain('private-value');
      }
    });

    it('refuses an open admission barrier', async () => {
      const d = deploy();
      const open = { state: 'OPEN', version: 5, pausedRevisionId: null };
      expect(
        codes(
          await d.check(
            'replace',
            d.observe('stopped', {
              doctor: { admission: open },
              admission: open,
            }),
          ),
        ),
      ).toEqual(['admission-not-paused']);
    });

    it('refuses stale, future and exposed captures', async () => {
      const d = deploy();
      const captured = d.observe('stopped');
      d.system.now += 599_000;
      expect((await d.check('replace', captured)).cleared).toBe(true);
      d.system.now += 1;
      expect(codes(await d.check('replace', captured))).toEqual([
        'observation-stale',
      ]);
      d.system.now -= 700_000;
      expect(codes(await d.check('replace', captured))).toEqual([
        'observation-stale',
      ]);
      d.system.now += 200_000;
      chmodSync(captured.doctorPath, 0o644);
      expect(codes(await d.check('replace', captured))).toEqual([
        'file-unverified',
      ]);
    });

    it.each(
      /** @type {[string, Record<string, any>, string[]][]} */ ([
        [
          'a starting candidate',
          { doctor: { readiness: 'UNKNOWN', serving: null } },
          ['worker-not-ready'],
        ],
        [
          'an unsupervised candidate',
          {
            doctor: {
              serving: {
                revisionId: null,
                supervision: 'unmanaged',
                activeWork: null,
              },
            },
          },
          ['supervisor-unconfirmed'],
        ],
        [
          'a busy candidate',
          {
            doctor: {
              serving: {
                revisionId: null,
                supervision: 'attached',
                activeWork: { kind: 'workflow', runId: 'run' },
              },
            },
          },
          ['worker-not-ready'],
        ],
        ['a new admission version', { version: 7 }, ['admission-changed']],
      ]),
    )('refuses handoff to %s', async (_name, changes, expected) => {
      const d = deploy();
      d.answerAccess(d.candidate, { calendar: 'granted' });
      if (changes.doctor?.serving)
        changes.doctor.serving.revisionId = d.candidate.revision.revisionId;
      const { report } = await d.handoff(changes);
      expect(report.issues).toMatchObject(
        expected.map((code) => ({ code, subject: 'candidate' })),
      );
      expect(report.nextActions).toEqual([]);
    });
  });

  describe('binding', () => {
    it.each(
      /** @type {[string, (d: Deployment) => void, string[]][]} */ ([
        [
          'an accepted reset',
          (d) => d.plan.acceptedResets.push('daily'),
          ['calendar-reset-unreviewed', 'changed-since-review'],
        ],
        [
          'a listed job',
          (d) => {
            d.write(d.plan.otherJobs[0].plist, { Label: 'edited' }, 0o644);
          },
          ['changed-since-review'],
        ],
        [
          'a helper',
          (d) => {
            d.write(d.plan.helpers[0].candidate, 'edited', 0o755);
          },
          ['changed-since-review'],
        ],
        [
          'the signature of a retained release',
          (d) =>
            d.system.signatures.set(d.plan.installed.executable, {
              requirement: 'edited',
            }),
          ['changed-since-review'],
        ],
        [
          'the macOS build',
          (d) => {
            d.system.osBuild = '99Z1000';
          },
          ['changed-since-review', 'permission-unconfirmed'],
        ],
      ]),
    )(
      'invalidates a cleared replacement after a change to %s',
      async (_name, change, expected) => {
        const d = deploy();
        const helper = d.write(d.at('releases', 'helper'), 'helper', 0o755);
        d.plan.helpers = [
          { name: 'helper', installed: helper, candidate: helper },
        ];
        d.plan.otherJobs = [
          {
            plist: d.write(
              d.at('output', 'old.plist'),
              { Label: 'old' },
              0o644,
            ),
            loaded: false,
          },
        ];
        d.answerAccess(d.candidate, { calendar: 'granted' });
        const { previousPath, report } = await d.replace();
        expect(report.cleared).toBe(true);
        d.select(d.candidate);
        const evidence = { ...d.observe('ready'), previousPath };
        expect((await d.check('handoff', evidence)).cleared).toBe(true);
        change(d);
        expect(codes(await d.check('handoff', evidence))).toEqual(expected);
      },
    );

    it('refuses an edited, blocked or unrelated earlier report', async () => {
      const d = deploy();
      d.answerAccess(d.candidate, { calendar: 'granted' });
      const { report, previousPath } = await d.replace();
      const review = await d.check('review');
      const blocked = await d.check('replace');
      d.select(d.candidate);
      const evidence = { ...d.observe('ready'), previousPath };
      for (const previous of [
        { ...report, worker: { ...report.worker, admissionVersion: 4 } },
        { ...report, bindingId: review.preflightId },
        { ...blocked, cleared: true },
        review,
        blocked,
      ]) {
        d.write(previousPath, previous);
        expect(codes(await d.check('handoff', evidence))).toEqual([
          'previous-review-invalid',
        ]);
      }
    });

    it('refuses a file that changes while the check runs', async () => {
      const d = deploy();
      d.system.onRead = () => {
        // Same bytes, new modification: the observation is no longer stable.
        utimesSync(d.rendered.files.launcher, 1, 1);
      };
      expect(codes(await d.check('review'))).toEqual(['changed-during-check']);
    });
  });

  it('rejects incomplete or misspelled plans by field, never by value', () => {
    const { plan } = deploy();
    /** @type {[Record<string, any>, RegExp][]} */
    const cases = [
      [{ otherJobs: undefined }, /plan\.otherJobs must list/],
      [{ extra: 1 }, /plan has an unsupported field/],
      [{ kind: 'private-value' }, /plan must be a wharfie/],
      [
        { otherJobs: [{ plist: '/private-value' }] },
        /plan\.otherJobs\[\]\.loaded is required/,
      ],
      [
        { otherJobs: [{ plist: '/private-value', loaded: 'no' }] },
        /must be true or false/,
      ],
      [
        { candidate: { ...plan.candidate, permissions: ['Not A Name'] } },
        /plan\.candidate\.permissions/,
      ],
      [{ acceptedResets: ['daily', 'daily'] }, /must not repeat/],
      [
        { profile: { ...plan.profile, dataroot: '/private-value' } },
        /plan\.profile has an unsupported field/,
      ],
    ];
    for (const [change, message] of cases) {
      const invalid = () => validatePlan({ ...plan, ...change });
      expect(invalid).toThrow(message);
      expect(invalid).not.toThrow(/private-value/);
    }
    const { helpers: _omitted, ...incomplete } = plan;
    expect(() => validatePlan(incomplete)).toThrow(/plan\.helpers is required/);
  });
});

describeAsUser('embedded identity', () => {
  /** @param {Buffer} bytes */
  function read(bytes) {
    const d = deploy();
    const path = d.write(d.at('output', 'sea'), bytes);
    return new FileReader().open(path, {}, readEmbeddedIdentity);
  }

  it('reads the layout written by the pinned Node without running it', () => {
    const d = deploy();
    const revision = createRevision({ source: 'real-node' });
    const assets = embeddedAssets(revision);
    const files = Object.entries(assets).map(([name, value], index) => {
      writeFileSync(d.at('output', `asset-${index}`), value);
      return [name, `asset-${index}`];
    });
    writeFileSync(d.at('output', 'index.cjs'), 'throw new Error("ran")');
    writeFileSync(
      d.at('output', 'sea.json'),
      // The options used by the packager in sea-build.js.
      JSON.stringify({
        main: 'index.cjs',
        output: 'sea.blob',
        disableExperimentalSEAWarning: true,
        useSnapshot: false,
        useCodeCache: false,
        execArgv: [],
        execArgvExtension: 'cli',
        assets: Object.fromEntries(files),
      }),
    );
    execFileSync(process.execPath, ['--experimental-sea-config', 'sea.json'], {
      cwd: d.at('output'),
      stdio: 'ignore',
    });
    const identity = read(wrapMachO(readFileSync(d.at('output', 'sea.blob'))));
    expect(identity.revision).toEqual(revision);
    expect(identity.runtime.revisionId).toBe(revision.revisionId);
    expect(identity.architecture).toBe(process.arch);
  });

  it('refuses truncated, extended, duplicated and foreign layouts', () => {
    const revision = createRevision();
    const assets = embeddedAssets(revision);
    const blob = encodeSeaBlob(assets);
    expect(read(wrapMachO(blob)).revision).toEqual(revision);
    const changed = (
      /** @type {number} */ offset,
      /** @type {number} */ value,
    ) => {
      const bytes = wrapMachO(blob);
      bytes.writeUInt32LE(value, offset);
      return bytes;
    };
    const { [Object.keys(assets)[1]]: _revision, ...missing } = assets;
    const other = embeddedAssets(createRevision({ source: 'other' }));
    for (const bytes of [
      Buffer.alloc(0),
      wrapMachO(blob).subarray(0, 100),
      wrapMachO(blob).subarray(0, -1),
      wrapMachO(Buffer.concat([blob, Buffer.alloc(1)])),
      wrapMachO(encodeSeaBlob(missing)),
      // Metadata from two different builds must not be combined.
      wrapMachO(
        encodeSeaBlob({
          ...assets,
          [Object.keys(assets)[2]]: Object.values(other)[2],
        }),
      ),
      changed(0, 0xcafebabe),
      changed(4, 7),
      changed(16, 2),
      changed(20, 0xffffffff),
      changed(32 + 4, 0),
      changed(32 + 64, 2),
      changed(32 + 120, 0),
      changed(184 + 4, 0x10),
    ])
      expect(() => read(bytes)).toThrow();
  });

  it('keeps the fixture record bound to its exact bytes', () => {
    const revision = createRevision();
    const bytes = wrapMachO(encodeSeaBlob(embeddedAssets(revision)));
    expect(createRecord(bytes, revision).size).toBe(bytes.length);
  });
});

describeAsUser('command', () => {
  /** @param {string[]} args */
  const run = (...args) =>
    spawnSync(process.execPath, [COMMAND, ...args], {
      encoding: 'utf8',
      env: { PATH: '' },
      timeout: 60_000,
    });

  it('separates usage and plan errors from a blocked step', async () => {
    // In process: starting Node for every case is slow on a loaded host.
    const output = { stdout: '', stderr: '' };
    const spies = [
      jest.spyOn(console, 'log').mockImplementation((text) => {
        output.stdout += `${text}\n`;
      }),
      jest.spyOn(console, 'error').mockImplementation((text) => {
        output.stderr += `${text}\n`;
      }),
    ];
    const invoke = async (/** @type {string[]} */ ...args) => {
      Object.assign(output, { stdout: '', stderr: '' });
      const status = await main(args);
      return { status, ...output };
    };
    try {
      const d = deploy();
      const plan = d.write(d.at('output', 'plan.json'), d.plan);
      expect(await invoke('--help')).toMatchObject({ status: 0, stderr: '' });
      for (const [args, message] of /** @type {[string[], RegExp][]} */ ([
        [[], /Choose one step/],
        [['install', '--plan', plan], /Choose one step/],
        [['review'], /--plan is required/],
        [['review', '--plan', plan, '--doctor', plan], /no captured output/],
        [['handoff', '--plan', plan], /--after is required for handoff only/],
        [['replace', '--plan', plan, '--after', plan], /for handoff only/],
        [['review', '--plan', d.at('missing')], /private 0600 JSON file/],
      ])) {
        const result = await invoke(...args);
        expect(result).toMatchObject({ status: 1, stdout: '' });
        expect(result.stderr).toMatch(message);
      }
      chmodSync(plan, 0o644);
      expect(await invoke('review', '--plan', plan)).toMatchObject({
        status: 1,
      });
      chmodSync(plan, 0o600);
      d.write(plan, { ...d.plan, helpers: undefined });
      const invalid = await invoke('review', '--plan', plan, '--json');
      expect(invalid).toMatchObject({ status: 1, stdout: '' });
      expect(invalid.stderr).toBe('plan.helpers is required.\n');
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it('names an unknown option', () => {
    const result = run('review', '--force');
    expect(result).toMatchObject({ status: 1, stdout: '' });
    expect(result.stderr).toMatch(/--force/);
  }, 60_000);

  it('blocks with exit 2 and private output when Apple tools refuse a release', () => {
    const d = deploy();
    const plan = d.write(d.at('output', 'plan.json'), d.plan);
    const before = readdirSync(d.profile.directory);
    // A path can be relative to the current directory.
    const result = run(
      'review',
      '--plan',
      relative(process.cwd(), plan),
      '--json',
    );
    expect(result).toMatchObject({ status: 2, stderr: '' });
    const report = JSON.parse(result.stdout);
    expect(report.cleared).toBe(false);
    // Elsewhere the profile cannot be verified, which also clears nothing.
    // The synthetic binary has valid metadata but no real signature.
    if (onMac)
      expect(codes(report)).toEqual(['signature-invalid', 'signature-invalid']);
    else expect(codes(report)).toContain('profile-unverified');
    expect(result.stdout).not.toContain(d.root);
    const text = run('review', '--plan', plan);
    expect(text.status).toBe(2);
    expect(text.stdout).toMatch(/^review: blocked/);
    expect(text.stdout).toContain('Blocked by signature-invalid (candidate)');
    expect(readdirSync(d.profile.directory)).toEqual(before);
  }, 60_000);

  (onMac ? it : it.skip)(
    'reads real signatures, property lists and the system build',
    () => {
      const d = deploy();
      const binary = d.at('output', 'signed');
      copyFileSync('/usr/bin/true', binary);
      chmodSync(binary, 0o700);
      const entitlements = d.write(
        d.at('output', 'entitlements.plist'),
        '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>com.apple.security.cs.allow-jit</key><true/></dict></plist>',
      );
      const sign = (/** @type {string[]} */ ...extra) =>
        execFileSync(
          '/usr/bin/codesign',
          ['--force', '--sign', '-', '-i', 'io.example.app', ...extra, binary],
          { stdio: 'ignore' },
        );
      sign('--entitlements', entitlements);
      expect(systemTools.verifySignature(binary)).toBe(true);
      expect(
        systemTools.verifySignature(
          binary,
          `identifier "io.example.app" and certificate leaf = H"${'a'.repeat(40)}"`,
        ),
      ).toBe(false);
      const signature = systemTools.readSignature(binary);
      expect(signature).toMatchObject({
        identifier: 'io.example.app',
        adHoc: true,
        entitlements: { 'com.apple.security.cs.allow-jit': true },
      });
      sign();
      const plain = systemTools.readSignature(binary);
      expect(plain?.entitlements).toEqual({});
      // An ad-hoc requirement names the code hash, so any rebuild changes it.
      expect(plain?.requirement).not.toBe(signature?.requirement);
      expect(systemTools.readSignature(entitlements)).toBeNull();
      expect(systemTools.readPropertyList(readFileSync(entitlements))).toEqual({
        'com.apple.security.cs.allow-jit': true,
      });
      for (const invalid of ['nonsense {', '[]'])
        expect(() =>
          systemTools.readPropertyList(Buffer.from(invalid)),
        ).toThrow('job-unverified');
      expect(systemTools.osBuild()).toMatch(/^[0-9A-Za-z]+$/);
    },
  );
});
