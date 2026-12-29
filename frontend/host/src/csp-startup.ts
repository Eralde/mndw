// This must stay the first import of `main.ts`: it runs before any other host module creates a schema or loads a
// plugin, so violations from the host and its plugins are seen and no zod object schema probes `new Function`.
import {z} from 'zod';
import {installCspViolationListener} from './services/csp-violations.js';

// zod compiles object schemas with `new Function` when the browser allows it. Under the policy that probe is
// blocked and reported as a violation on every page load. zod keeps this option in one global object, so plugins
// that bundle the same version are covered too.
z.config({jitless: true});

installCspViolationListener(window);
