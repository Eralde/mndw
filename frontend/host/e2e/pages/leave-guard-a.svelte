<script lang="ts">
import {onMount} from 'svelte';
import {leaveGuards, remountRouter} from '../leave-guard-fixture.js';

let checkCount = $state(0);
let activeChecks = $state(0);
let answerImmediately = $state(false);
let currentAnswer: ((value: boolean) => void) | undefined;

onMount(() => {
  const scope = Symbol('page-a');
  const unregister = leaveGuards.register(
    'a',
    scope,
    {
      canLeave: ({signal}) => {
        checkCount += 1;
        window.leaveGuardCheckCount += 1;

        if (answerImmediately) {
          return Promise.resolve(true);
        }

        activeChecks += 1;

        let settled = false;
        let resolveAnswer: ((value: boolean) => void) | undefined;
        const answer = (value: boolean): void => {
          if (settled) {
            return;
          }

          settled = true;
          activeChecks -= 1;

          if (currentAnswer === answer) {
            currentAnswer = undefined;
          }

          resolveAnswer?.(value);
        };

        currentAnswer = answer;

        signal.addEventListener(
          'abort',
          () => {
            if (settled) {
              return;
            }

            settled = true;
            activeChecks -= 1;

            if (currentAnswer === answer) {
              currentAnswer = undefined;
            }
          },
          {once: true},
        );

        return new Promise<boolean>((resolve) => {
          resolveAnswer = resolve;
        });
      },
    },
  );

  return () => {
    unregister();
    leaveGuards.disposeScope(scope);
  };
});
</script>

<main>
  <h1>Page A</h1>
  <p>Checks: <span data-testid="check-count">{checkCount}</span></p>
  <p>Open checks: <span data-testid="active-checks">{activeChecks}</span></p>
  <nav aria-label="Pages">
    <a
      href="/b?node=007"
      data-testid="link-b"
    >Page B</a>
    <a
      href="/c"
      data-testid="link-c"
    >Page C</a>
    <a
      href="/a#x"
      data-testid="link-hash"
    >Same page</a>
    <a
      href="/a#saved"
      data-testid="link-own"
    >Save URL</a>
  </nav>
  <button
    type="button"
    data-testid="answer-immediately"
    onclick={() => {
      answerImmediately = true;
    }}
  >
    Allow leave immediately
  </button>
  <button
    type="button"
    data-testid="remount-router"
    onclick={() => {
      void remountRouter();
    }}
  >
    Remount router
  </button>
  <button
    type="button"
    data-testid="answer-leave"
    onclick={() => currentAnswer?.(true)}
  >
    Leave
  </button>
  <button
    type="button"
    data-testid="answer-stay"
    onclick={() => currentAnswer?.(false)}
  >
    Stay
  </button>
</main>
