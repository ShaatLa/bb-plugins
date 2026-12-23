// The wrapper tests mostly wait on the processes they start: four workers keep a four-core CI runner busy, where the default is three.
export default { test: { maxWorkers: 4 } };
