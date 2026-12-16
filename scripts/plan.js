import {compile} from './factory.js';
import {due} from '../src/schedule.js';

const date = process.argv[2];
if (date && !date.endsWith('Z')) throw Error('Use an ISO timestamp in UTC, ending in Z');
const time = date ? Date.parse(date) : Date.now();
const runs = due(compile(), time);
console.log(JSON.stringify(runs.map(({id, params}) => ({
  id, at: params.scheduledAt, factory: params.factory, automation: params.automation,
  schedule: params.schedule, stages: params.stages.map(s => s.name + ':' + s.worker),
})), null, 2));
