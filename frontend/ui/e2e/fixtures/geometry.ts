import '@mndw/sdk/tokens.css';
import '../../src/styles/kit.css';
import {
  type MndwBarChart,
  type MndwLineChart,
  MndwTable,
  column,
  defineMndwUi,
  formatSpeed,
  getSpeedUpperLimit,
} from '../../src/index';

interface GeometryRow {
  id: string;
  name: string;
  description: string;
}

declare global {
  interface Window {
    __geometryTable: MndwTable<GeometryRow>;
    __geometryRows: GeometryRow[];
  }
}

defineMndwUi();

const table = document.querySelector<MndwTable<GeometryRow>>('#geometry-table');

if (table === null) {
  throw new Error('geometry table missing');
}

const rows = Array.from({length: 1000}, (_value, index) => ({
  id: `row-${index}`,
  name: `Package ${index}`,
  description: index % 7 === 0
    ? `Variable description ${index} `.repeat(8)
    : `Short description ${index}`,
}));

table.columns = [
  column<GeometryRow>()({id: 'name', label: 'Name', accessor: (row) => row.name}),
  column<GeometryRow>()({id: 'description', label: 'Description', accessor: (row) => row.description}),
];
table.rows = rows;
table.rowKey = 'id';
table.virtual = true;
table.estimatedRowHeight = 42;
table.overscan = 120;

const lineChart = document.querySelector<MndwLineChart>('#geometry-line-chart');
const barChart = document.querySelector<MndwBarChart>('#geometry-bar-chart');

if (lineChart === null || barChart === null) {
  throw new Error('geometry charts missing');
}

const clock = (epochMs: number): string => {
  return new Date(epochMs)
    .toISOString()
    .slice(11, 19);
};
const minute = 60_000;

// Widest realistic value labels: a localized unit and a grouped number with no-break spaces.
lineChart.valueDomain = {min: 0, max: 1e9};
lineChart.valueFormatter = (value) => {
  return value >= 1e9 ? '999,9 Мбит/с' : `${(value / 1e6).toFixed(1).replace('.', ',')} Мбит/с`;
};
lineChart.timeFormatter = clock;
lineChart.series = [{
  id: 'rx',
  color: 'accent',
  data: [{time: 0, value: 2e8}, {time: 5 * minute, value: 9e8}, {time: 10 * minute, value: 1e9}],
}];

barChart.valueDomain = {min: 0, max: 1e9};
barChart.valueFormatter = (value) => new Intl.NumberFormat('ru-RU').format(value);
barChart.timeFormatter = clock;
barChart.points = [2e8, 5e8, 9e8, 4e8, 1e9].map((value, index) => ({time: index * minute, value}));

// The docs bar-chart demo: speed labels (`0 b/s` … `20.0 Kb/s`), eleven bars and the default time labels.
const docsBarChart = document.querySelector<MndwBarChart>('#geometry-docs-bar-chart');

if (docsBarChart === null) {
  throw new Error('geometry docs bar chart missing');
}

const docsValues = [4200, 5500, 4900, 7200, 6600, 8100, 7400, 9200, 8600, 10400, 9600];

docsBarChart.valueFormatter = formatSpeed;
docsBarChart.valueDomain = {min: 0, max: getSpeedUpperLimit(Math.max(...docsValues))};
docsBarChart.points = docsValues.map((value, index) => ({time: 1_730_000_000_000 + index * minute, value}));

window.__geometryTable = table;
window.__geometryRows = rows;

await table.updateComplete;
document.documentElement.dataset.ready = 'true';
