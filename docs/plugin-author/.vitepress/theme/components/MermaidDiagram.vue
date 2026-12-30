<script setup lang="ts">
import {computed, onMounted, ref, watch} from 'vue';
import {useData} from 'vitepress';

import {mermaidTheme} from '../mermaid-theme';

const props = defineProps<{encodedSource: string}>();

const source = computed(() => decodeURIComponent(props.encodedSource));
const {isDark} = useData();
const svg = ref('');

// mermaid.render needs a document-unique id per call, also across diagrams on one page.
let renderCount = 0;

const render = async (): Promise<void> => {
  renderCount += 1;

  const id = `mermaid-${Math.random().toString(36).slice(2)}-${renderCount}`;

  try {
    const {default: mermaid} = await import('mermaid');

    mermaid.initialize({startOnLoad: false, securityLevel: 'strict', ...mermaidTheme(document)});

    const result = await mermaid.render(id, source.value);

    svg.value = result.svg;
  } catch (error: unknown) {
    // The source stays visible as a code block, so the page still says what the diagram shows.
    svg.value = '';
    console.error('[mndw] Failed to draw a Mermaid diagram.', error);
  }
};

onMounted(() => {
  void render();
});

watch(isDark, () => {
  void render();
});
</script>

<template>
  <div class="mermaid-diagram">
    <div v-if="svg !== ''" class="mermaid-diagram__svg" v-html="svg" />
    <pre v-else class="mermaid-diagram__source"><code>{{ source }}</code></pre>
  </div>
</template>
