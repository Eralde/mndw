import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createEventSchemaDocument, eventSchema} from '@mndw/sdk-internal';
import {describe, expect, it} from 'vitest';

import {readFencedBlocks} from './markdown-blocks.js';

interface PayloadField {
  readonly type: string;
  readonly required: boolean;
}

interface JsonSchemaBranch {
  readonly properties: {
    readonly topic: {readonly const: string};
    readonly payload: {
      readonly properties?: Record<string, {readonly type?: string}>;
      readonly required?: readonly string[];
    };
  };
}

interface PageSection {
  readonly topic: string;
  readonly anchor: string;
  readonly firstLine: number;
  readonly body: string[];
}

interface FieldRow {
  readonly name: string;
  readonly type: string;
  readonly presence: string;
}

const repoRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const page = 'docs/plugin-author/reference/events.md';
const markdown = readFileSync(resolve(repoRoot, page), 'utf8');
const lines = markdown.split('\n');
const NEEDS = ['Hook', 'Router access', 'Wi-Fi system', 'Nothing'];

const schemaTopics = (): Map<string, Map<string, PayloadField>> => {
  const document = createEventSchemaDocument() as {anyOf: JsonSchemaBranch[]};
  const topics = new Map<string, Map<string, PayloadField>>();

  for (const branch of document.anyOf) {
    const payload = branch.properties.payload;
    const required = new Set(payload.required ?? []);
    const fields = new Map<string, PayloadField>();

    for (const [name, field] of Object.entries(payload.properties ?? {})) {
      fields.set(name, {type: field.type ?? '', required: required.has(name)});
    }

    topics.set(branch.properties.topic.const, fields);
  }

  return topics;
};

// A topic section starts with a heading such as "### `wan.connected` {#wan-connected}" and ends at the next heading.
const pageSections = (): PageSection[] => {
  const sections: PageSection[] = [];
  let current: {topic: string; anchor: string; firstLine: number; body: string[]} | undefined;

  lines.forEach((line, index) => {
    const heading = /^### `([^`]+)` \{#([a-z0-9-]+)\}$/.exec(line);

    if (heading !== null) {
      current = {topic: heading[1] ?? '', anchor: heading[2] ?? '', firstLine: index + 1, body: []};

      sections.push(current);

      return;
    }

    if (/^#{1,3} /.test(line)) {
      current = undefined;

      return;
    }

    current?.body.push(line);
  });

  return sections;
};

const fieldRows = (section: PageSection): FieldRow[] => {
  return section.body
    .filter((line) => line.startsWith('| `'))
    .map((line) => {
      const cells = line.split('|').map((cell) => cell.trim());

      return {name: (cells[1] ?? '').replaceAll('`', ''), type: cells[2] ?? '', presence: cells[3] ?? ''};
    });
};

const exampleBlocks = (section: PageSection): string[] => {
  const lastLine = section.firstLine + section.body.length;

  return readFencedBlocks(page, markdown)
    .filter((block) => block.lang === 'json' && block.line > section.firstLine && block.line <= lastLine + 1)
    .map((block) => block.code);
};

const schema = schemaTopics();
const sections = pageSections();

describe('the topic sections of the events reference page', () => {
  it('has one section for every topic of the event schema and none for a topic that the schema lacks', () => {
    const named = sections.map((section) => section.topic);

    expect([...named].sort()).toEqual([...schema.keys()].sort());
  });

  it('names every payload field of each topic and no field that the schema lacks', () => {
    for (const section of sections) {
      const expected = [...(schema.get(section.topic)?.keys() ?? [])].sort();
      const named = fieldRows(section).map((row) => row.name)
        .sort();

      expect(named, section.topic).toEqual(expected);
    }
  });

  it('says for each field whether it is always there, and gives its type', () => {
    for (const section of sections) {
      for (const row of fieldRows(section)) {
        const field = schema.get(section.topic)?.get(row.name);

        expect(row.presence, `${section.topic}.${row.name}`).toBe(field?.required === true ? 'always' : 'optional');
        expect(row.type, `${section.topic}.${row.name}`).toBe(field?.type);
      }
    }
  });

  it('gives each topic one JSON example that the event schema accepts', () => {
    for (const section of sections) {
      const examples = exampleBlocks(section);

      expect(examples, `${section.topic} has one example`).toHaveLength(1);

      const event = JSON.parse(examples[0] ?? '') as {topic?: string};
      const result = eventSchema.safeParse(event);

      expect(event.topic, `${section.topic} example topic`).toBe(section.topic);
      expect(result.error?.issues ?? [], `${section.topic} example`).toEqual([]);
    }
  });
});

describe('the overview and the text of the events reference page', () => {
  it('lists each topic in the overview table with its section and what it needs', () => {
    const rows = lines
      .map((line) => /^\| \[`([^`]+)`\]\(#([a-z0-9-]+)\) \| .+ \| ([^|]+) \|$/.exec(line))
      .filter((match): match is RegExpExecArray => match !== null);

    expect(rows.map((row) => row[1]).sort()).toEqual([...schema.keys()].sort());

    for (const row of rows) {
      const section = sections.find((candidate) => candidate.topic === row[1]);

      expect(row[2], `${row[1]} link`).toBe(section?.anchor);
      expect(NEEDS, `${row[1]} needs`).toContain((row[3] ?? '').trim());
    }
  });

  it('has a heading for every root of the schema', () => {
    const roots = new Set([...schema.keys()].map((topic) => topic.split('.')[0]));
    const named = new Set(
      lines
        .filter((line) => line.startsWith('## '))
        .flatMap((line) => [...line.matchAll(/`([a-z]+)`/g)].map((match) => match[1])),
    );

    expect([...roots].filter((root) => !named.has(root))).toEqual([]);
  });

  it('names no topic in running text that the schema lacks', () => {
    const roots = new Set([...schema.keys()].map((topic) => topic.split('.')[0]));
    const prose = lines.filter((line) => !line.startsWith('    ') && !line.startsWith('{'))
      .join('\n')
      .replace(/```[\s\S]*?```/g, '');
    // `wan.d` and `ifipchanged.d` are names of device hooks, not topics.
    const named = [...prose.matchAll(/`([a-z]+\.[a-z_]+)`/g)]
      .map((match) => match[1] ?? '')
      .filter((name) => roots.has(name.split('.')[0]) && !name.endsWith('.d'));

    expect(named.filter((name) => !schema.has(name))).toEqual([]);
  });
});
