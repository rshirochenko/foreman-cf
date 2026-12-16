// Cloudflare host ABI: Rust/Wasm owns scheduling, orchestration and executor policy.
import {WorkflowEntrypoint} from 'cloudflare:workers';
import wasmModule from '../build/wasm/foreman_cf_bg.wasm';
import {initSync, scheduled, workflow, execute} from '../build/wasm/foreman_cf.js';
import {observeRuntime, canaryPercent, selectedForCanary, stageOrdinal} from './runtime-observer.js';

initSync({module: wasmModule});

export class FactoryRun extends WorkflowEntrypoint {
  async run(event, step) {
    const env = this.env;
    const observe = observeRuntime(env.FOREMAN_RUNTIME_EVENTS);
    const run = event.instanceId;
    const config = JSON.stringify({
      executor: env.EXECUTOR,
      runnerUrl: env.RUNNER_URL,
      runnerToken: env.RUNNER_TOKEN,
    });
    const runAi = async (model, params) => JSON.stringify(await env.AI.run(model, JSON.parse(params)));
    const post = async (kind, options) => {
      const {url, init, timeoutMs} = JSON.parse(options);
      init.signal = AbortSignal.timeout(timeoutMs);
      const response = await (kind === 'service' ? env.RUNNER.fetch(url, init) : fetch(url, init));
      if (!response.ok) throw Error('Runner HTTP ' + response.status);
      return JSON.stringify(await response.json());
    };
    const durable = (name, request) => step.do(name, {
      retries: {limit: 2, delay: '10 seconds', backoff: 'exponential'},
      timeout: '2 minutes',
    }, async () => {
      const stage = stageOrdinal(name);
      observe('stage.attempt.started', {run, stage});
      try {
        const result = await execute(request, config, runAi, post);
        observe('stage.attempt.succeeded', {run, stage});
        return result;
      } catch (error) {
        observe('stage.attempt.failed', {run, stage});
        throw error;
      }
    });
    try {
      const result = JSON.parse(await workflow(JSON.stringify(event.payload), run, durable));
      observe('run.completed', {run});
      return result;
    } catch (error) {
      observe('run.failed', {run});
      throw error;
    }
  }
}

export default {
  async scheduled(controller, env) {
    const observe = observeRuntime(env.FOREMAN_RUNTIME_EVENTS);
    const minute = Math.floor(controller.scheduledTime / 60000);
    const counts = {minute, due: 0, selected: 0, created: 0, duplicates: 0, failed: 0};
    try {
      const percent = canaryPercent(env.FOREMAN_CANARY_PERCENT);
      const started = await scheduled(controller.scheduledTime, async json => {
        const due = JSON.parse(json);
        const instances = due.filter(({id}) => selectedForCanary(id, percent));
        counts.due = due.length;
        counts.selected = instances.length;
        if (!instances.length) return JSON.stringify({created: 0, errors: []});
        const {created, errors} = await env.FACTORY_RUN.createBatch({instances});
        counts.created = created.length;
        counts.duplicates = errors.filter(({code}) => code === 10405 || code === '10405').length;
        counts.failed = errors.length - counts.duplicates;
        return JSON.stringify({created: created.length, errors: errors.map(({code}) => ({code}))});
      });
      if (started && env.FOREMAN_RUNTIME_EVENTS !== 'true') console.info('Factory runs started:', started);
      observe('tick.completed', counts);
    } catch (error) {
      observe('tick.failed', counts);
      throw error;
    }
  },
};
