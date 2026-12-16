import {WorkflowEntrypoint} from 'cloudflare:workers';
import jobs from './generated.json';
import {dispatch} from './schedule.js';
import {execute, runFactory} from './runtime.js';

export class FactoryRun extends WorkflowEntrypoint {
  async run(event, step) {
    return runFactory(event, step, request => execute(this.env, request));
  }
}

export default {
  async scheduled(controller, env) {
    const count = await dispatch(env.FACTORY_RUN, jobs, controller.scheduledTime);
    if (count) console.info('Factory runs started:', count);
  },
};
