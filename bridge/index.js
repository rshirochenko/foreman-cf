// Cloudflare host ABI: Rust/Wasm owns scheduling, orchestration and executor policy.
import {WorkflowEntrypoint} from 'cloudflare:workers';
import wasmModule from '../build/wasm/foreman_cf_bg.wasm';
import {initSync, scheduled, workflow, execute} from '../build/wasm/foreman_cf.js';

initSync({module: wasmModule});

export class FactoryRun extends WorkflowEntrypoint {
  async run(event, step) {
    const env = this.env;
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
    }, () => execute(request, config, runAi, post));
    return JSON.parse(await workflow(JSON.stringify(event.payload), event.instanceId, durable));
  }
}

export default {
  async scheduled(controller, env) {
    const started = await scheduled(controller.scheduledTime, async json => {
      const {created, errors} = await env.FACTORY_RUN.createBatch({instances: JSON.parse(json)});
      return JSON.stringify({created: created.length, errors: errors.map(({code}) => ({code}))});
    });
    if (started) console.info('Factory runs started:', started);
  },
};
