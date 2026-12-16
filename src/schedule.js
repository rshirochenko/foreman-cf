// No cron or date libraries in the deployed Worker. Input is validated at build time.
const aliases = {
  '@hourly': '0 * * * *', '@daily': '0 0 * * *', '@midnight': '0 0 * * *',
  '@weekly': '0 0 * * 0', '@monthly': '0 0 1 * *',
  '@annually': '0 0 1 1 *', '@yearly': '0 0 1 1 *',
};

function expand(field, min, max) {
  const values = new Set();
  for (const token of field.split(',')) {
    const parsed = /^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(token);
    if (!parsed) throw Error('Invalid cron field: ' + field);
    const [, first, last, step] = parsed;
    const wildcard = first === '*';
    const start = wildcard ? min : Number(first);
    const end = wildcard ? max : Number(last ?? first);
    const stride = Number(step ?? 1);
    if ((wildcard && last) || (step && !wildcard && !last) ||
        start < min || end > max || end < start || !Number.isSafeInteger(stride) || stride < 1) {
      throw Error('Invalid cron range or step: ' + field);
    }
    for (let i = start; i <= end; i += stride) values.add(i);
  }
  return [...values];
}

export function cron(expression) {
  const raw = expression.trim();
  const fields = (Object.hasOwn(aliases, raw) ? aliases[raw] : raw).split(/\s+/);
  if (fields.length !== 5) throw Error('Expected five UTC cron fields: ' + raw);
  const [minute, hour, day, month, weekday] = fields;
  return {
    minutes: expand(minute, 0, 59), hours: expand(hour, 0, 23),
    days: expand(day, 1, 31), months: expand(month, 1, 12),
    weekdays: expand(weekday, 0, 7).map(n => n % 7),
    eitherDay: !day.startsWith('*') && !weekday.startsWith('*'),
  };
}

export function matches(c, date) {
  const day = c.days.includes(date.getUTCDate());
  const weekday = c.weekdays.includes(date.getUTCDay());
  return c.minutes.includes(date.getUTCMinutes()) &&
    c.hours.includes(date.getUTCHours()) && c.months.includes(date.getUTCMonth() + 1) &&
    (c.eitherDay ? day || weekday : day && weekday);
}

export function due(jobs, scheduledTime) {
  if (!Number.isFinite(scheduledTime)) throw Error('Invalid scheduled time');
  const minute = Math.floor(scheduledTime / 60000);
  const date = new Date(minute * 60000);
  return jobs.filter(job => matches(job.calendar, date)).map(({key, run}) => ({
    id: key + '-' + minute,
    // Carry the immutable plan into the Workflow, even across subsequent deploys.
    params: {...run, scheduledAt: date.toISOString()},
  }));
}

export async function dispatch(binding, jobs, scheduledTime) {
  const instances = due(jobs, scheduledTime);
  if (!instances.length) return 0;
  const {created, errors} = await binding.createBatch({instances});
  const failed = errors.filter(e => Number(e.code) !== 10405);
  if (failed.length) throw Error('Workflow creation failed; codes: ' + failed.map(e => e.code).join(','));
  return created.length;
}
