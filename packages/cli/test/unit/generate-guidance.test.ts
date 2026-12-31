import { describe, expect, it } from 'vitest';
import { cliProject } from '../fixtures/cli-project.ts';

describe('names setu generate cannot use as typed', () => {
  it.each(['schedule', 'cron', 'task', 'scheduled-job'])(
    'points %s at the scheduler',
    async (name) => {
      const project = await cliProject();
      expect(await project.run('g', name, 'nightly')).toBe(2);
      expect(project.output()).toContain('add scheduler');
      expect(project.output()).toContain('SchedulerPlugin({ jobs: [...] })');
    },
  );

  it('says nothing about schedules for another unknown name', async () => {
    const project = await cliProject();
    expect(await project.run('g', 'gadget', 'nightly')).toBe(2);
    expect(project.output()).not.toContain('SchedulerPlugin(');
  });

  it.each([
    ['health', 'health-plugin'],
    ['metrics', 'metrics-plugin'],
  ])('refuses a controller on /%s, which %s serves', async (name) => {
    const project = await cliProject('--template', 'rest');
    expect(await project.run('g', 'controller', name)).toBe(1);
    expect(project.output()).toContain(`/${name}`);
    expect(project.output()).toContain('give the plugin another path');
  });
});

describe('a job in a Workers project', () => {
  it('names the Workers queue and not the queue plugin', async () => {
    const project = await cliProject('--template', 'rest', '--runtime', 'cloudflare-workers');
    expect(await project.run('g', 'job', 'send-mail'), project.output()).toBe(0);
    const job = project.read('src/jobs/send-mail.job.ts');
    expect(job).toContain('queue.process<SendMailJobData>(SEND_MAIL_JOB, runSendMailJob);');
    expect(job).toContain('CloudflarePlugin({ env, queue:');
    for (const absent of ['QueuePlugin', 'SchedulerPlugin', 'setu add queue'])
      expect(job).not.toContain(absent);
    expect(await project.run('g', 'job', 'count', '--fields', 'total:number')).toBe(0);
    expect(project.read('src/jobs/count.job.ts')).toContain('readonly total: number;');
  });

  it('names the queue plugin on another runtime', async () => {
    const project = await cliProject('--template', 'rest');
    expect(await project.run('g', 'job', 'send-mail'), project.output()).toBe(0);
    expect(project.read('src/jobs/send-mail.job.ts')).toContain('QueuePlugin');
  });
});

describe('the visitor address', () => {
  it.each(['rest', 'class-based', 'microservice', 'full-stack'])(
    'is read from the Cloudflare header in a %s Workers project',
    async (template) => {
      const project = await cliProject('--template', template, '--runtime', 'cloudflare-workers');
      expect(project.read('setu.config.ts')).toContain(
        "ipSecurity: { trustProxy: true, ipHeader: 'CF-Connecting-IP' }",
      );
      expect(project.read('setu.config.ts')).not.toContain('TRUSTED_PROXIES');
    },
  );

  it('is not read from that header on Node', async () => {
    for (const template of ['rest', 'full-stack'])
      expect((await cliProject('--template', template)).read('setu.config.ts')).not.toContain(
        'CF-Connecting-IP',
      );
  });
});
