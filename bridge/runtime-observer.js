// Do not pass requests, executor responses or arbitrary error messages here.
export function observeRuntime(enabled, write = line => console.info(line)) {
  if (enabled !== 'true') return () => {};
  return (event, values = {}) => {
    const info = {schema: 1, system: 'foreman', event};
    for (const key of ['minute', 'due', 'selected', 'created', 'duplicates', 'failed', 'stage']) {
      if (Number.isSafeInteger(values[key])) info[key] = values[key];
    }
    if (typeof values.run === 'string' && /^[0-9a-f]{24}--?\d+$/.test(values.run)) info.run = values.run;
    write(JSON.stringify(info));
  };
}

export function canaryPercent(value) {
  if (value === undefined) return 100;
  if (typeof value !== 'string' || !/^(?:100|[1-9]\d?|0)$/.test(value)) {
    throw new Error('FOREMAN_CANARY_PERCENT must be an integer string from 0 to 100');
  }
  return Number(value);
}

export function selectedForCanary(id, percent) {
  if (percent === 100) return true;
  // Rust's first 24 hexadecimal digits identify the logical job; its signed
  // minute suffix is excluded so subsequent occurrences stay in the same cohort.
  if (!/^[0-9a-f]{24}--?\d+$/.test(id)) throw new Error('Unexpected Foreman run ID');
  return parseInt(id.slice(0, 8), 16) % 100 < percent;
}

export function stageOrdinal(label) {
  return Number(/^stage-(\d+)-/.exec(label)?.[1]);
}
