import {writeFileSync} from 'node:fs';
import {compile} from './factory.js';

const jobs = compile();
writeFileSync(new URL('../src/generated.json', import.meta.url), JSON.stringify(jobs) + '\n');
console.log('Compiled ' + jobs.length + ' enabled schedules');
