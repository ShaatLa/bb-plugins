// The wrapper tests are bound by the processes they start: four workers on a four-core CI runner, where the default is three.
export default { test: { maxWorkers: 4 } };
