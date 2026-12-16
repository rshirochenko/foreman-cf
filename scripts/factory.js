import {createHash} from 'node:crypto';
import {lstatSync, readFileSync, readdirSync} from 'node:fs';
import {join, resolve} from 'node:path';
import Ajv from 'ajv/dist/2020.js';
import {parse} from 'yaml';
import {cron} from '../src/schedule.js';

const ajv = new Ajv({strict: false, ownProperties: true});
for (const type of ['common', 'factory', 'worker', 'automation']) {
  const id = type + '.schema.json';
  const file = new URL('../vendor/warp/' + id, import.meta.url);
  ajv.addSchema(JSON.parse(readFileSync(file, 'utf8')), id);
}

function requireThat(condition, message) {
  if (!condition) throw Error(message);
}

function read(file) {
  const stat = lstatSync(file);
  requireThat(stat.isFile() && stat.size <= 131072, 'Expected regular file <= 128 KiB: ' + file);
  return readFileSync(file, 'utf8').replace(/\r\n?/g, '\n');
}

function children(dir, optional = false) {
  const stat = lstatSync(dir, {throwIfNoEntry: !optional});
  if (!stat) return [];
  requireThat(stat.isDirectory(), 'Not a real directory: ' + dir);
  return readdirSync(dir).sort().filter(name => !name.startsWith('.'));
}

function resource(file, type) {
  let source = read(file);
  let body = '';
  if (type !== 'factory') {
    const lines = source.split('\n');
    const end = lines.indexOf('---', 1);
    requireThat(lines[0] === '---' && end > 0, 'Missing YAML frontmatter: ' + file);
    source = lines.slice(1, end).join('\n') || '{}';
    body = lines.slice(end + 1).join('\n');
  }
  const config = parse(source, {uniqueKeys: true, maxAliasCount: 0});
  const validate = ajv.getSchema(type + '.schema.json');
  requireThat(validate(config), file + ': ' + ajv.errorsText(validate.errors));
  return {config, body};
}

function only(obj, keys, where) {
  for (const key of Object.keys(obj)) {
    requireThat(keys.includes(key), where + ': unsupported field ' + key);
  }
}

function resources(root, type) {
  const dir = join(root, type + 's');
  return new Map(children(dir).map(name => {
    const parts = children(join(dir, name));
    requireThat(parts.length === 1 && parts[0] === type + '.md',
      'Expected only ' + type + '.md in ' + name);
    return [name, resource(join(dir, name, parts[0]), type)];
  }));
}

function promptFor(root, prompt) {
  if (typeof prompt === 'string') return prompt;
  only(prompt, ['file'], 'prompt');
  // Only allow ordinary Markdown files directly under stages/. Never embed other local files.
  requireThat(/^stages\/[A-Za-z0-9_-]+\.md$/.test(prompt.file), 'Unsafe stage prompt path');
  children(join(root, 'stages'));
  return read(join(root, prompt.file));
}

function blueprintFor(root, blueprint, workers, foreman) {
  const stages = new Map();
  if (!blueprint) return stages;
  only(blueprint, ['worker', 'start', 'stages'], 'blueprint');
  only(blueprint.start, ['to'], 'blueprint.start');
  requireThat(blueprint.worker === foreman, 'Blueprint root must be the foreman');
  for (const [id, stage] of Object.entries(blueprint.stages)) {
    only(stage, ['displayName', 'description', 'worker', 'prompt', 'to', 'inputs', 'outputs'], id);
    requireThat(workers.has(stage.worker), 'Unknown stage worker: ' + stage.worker);
    requireThat(typeof stage.to === 'string', 'Conditional transitions unsupported: ' + id);
    requireThat(/^[A-Za-z0-9_-]{1,64}$/.test(id), 'Use a simple stage slug: ' + id);
    const instruction = [stage.inputs, promptFor(root, stage.prompt), stage.outputs]
      .filter(Boolean).join('\n\n');
    stages.set(id, {name: id, worker: stage.worker, instruction, to: stage.to});
  }
  requireThat(stages.has(blueprint.start.to), 'Invalid or conditional start.to');
  for (const name of stages.keys()) follow(stages, name);
  return stages;
}

function follow(stages, name) {
  const path = [];
  requireThat(stages.has(name), 'Unknown stage: ' + name);
  while (name !== 'end') {
    const stage = stages.get(name);
    requireThat(stage, 'Missing transition target: ' + name);
    requireThat(!path.includes(stage) && path.length < 16, 'Cycle or more than 16 stages');
    path.push(stage);
    name = stage.to;
  }
  return path;
}

function factory(dir, root) {
  const files = children(root);
  for (const item of files) {
    requireThat(['factory.yaml', 'factory.yml', 'workers', 'automations', 'stages', 'README.md'].includes(item),
      dir + ': unsupported factory resource ' + item);
  }
  const roots = files.filter(n => /^factory\.ya?ml$/.test(n));
  requireThat(roots.length === 1, 'Expected one factory.yaml or factory.yml in ' + dir);
  const {config: f} = resource(join(root, roots[0]), 'factory');
  only(f, ['schemaVersion', 'name', 'description', 'repositories', 'workerDefaults', 'blueprint'], dir);
  requireThat(f.schemaVersion === '0.2.0', 'Expected schemaVersion: "0.2.0"');
  requireThat(f.repositories.length === 0, 'Repository checkout is not implemented');
  only(f.workerDefaults, ['model'], 'workerDefaults');
  const workers = resources(root, 'worker');
  for (const [name, worker] of workers) {
    only(worker.config, ['description', 'workerRole', 'model'], name);
  }
  const leaders = [...workers].filter(([, w]) => w.config.workerRole === 'foreman');
  requireThat(leaders.length === 1, 'Expected exactly one foreman in ' + dir);
  const foreman = leaders[0][0];
  const stages = blueprintFor(root, f.blueprint, workers, foreman);
  const jobs = [];
  for (const [automation, {config: a, body: task}] of resources(root, 'automation')) {
    only(a, ['displayName', 'enabled', 'worker', 'stage', 'model', 'triggers'], automation);
    const path = a.stage ? follow(stages, a.stage) : [
      {name: 'task', worker: a.worker ?? foreman, instruction: ''},
    ];
    const calls = path.map(({name, worker, instruction}) => {
      const w = workers.get(worker);
      requireThat(w, 'Unknown worker ' + worker);
      const model = a.model ?? w.config.model ?? f.workerDefaults.model;
      return {name, worker, instruction, model, system: w.body};
    });
    const seen = new Set();
    for (const trigger of a.triggers) {
      only(trigger, ['provider', 'event', 'schedule'], automation);
      requireThat(trigger.provider === 'schedule' && trigger.event === 'cron_fired',
        'Only schedule.cron_fired is supported');
      only(trigger.schedule, ['name', 'cron'], automation);
      const schedule = trigger.schedule.name?.trim() || null;
      requireThat(!seen.has(schedule), 'Duplicate or unnamed schedule in ' + automation);
      seen.add(schedule);
      const calendar = cron(trigger.schedule.cron);
      const run = {factory: dir, automation, schedule, task, stages: calls};
      requireThat(Buffer.byteLength(JSON.stringify(run)) <= 24576, 'Plan exceeds 24 KiB');
      const identity = JSON.stringify([dir, automation, schedule]);
      const key = createHash('sha256').update(identity).digest('hex').slice(0, 24);
      if (a.enabled !== false) jobs.push({key, calendar, run});
    }
  }
  return jobs;
}

export function compile(base = process.env.FACTORIES_DIR ?? 'examples') {
  const dir = resolve(base);
  const jobs = children(dir).flatMap(name => factory(name, join(dir, name)));
  requireThat(jobs.length <= 10, 'Maximum 10 enabled schedules per deployment');
  return jobs;
}
